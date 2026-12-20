import { randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
	applyDiff,
	defineToolInputGuardrail,
	ToolGuardrailFunctionOutputFactory,
	tool,
} from "@openai/agents";
import type { UnixLocalSandboxSession } from "@openai/agents/sandbox/local";
import { WORKSPACE_CONTEXT_DIR } from "@thinkrail/shared/paths";
import { truncateHead } from "@thinkrail/shared/toolOutput";
import { z } from "zod";
import { publishArtifactFiles } from "../artifacts";
import { classifyBytes, decodeText, readFile, resolveWorktreeFile } from "../fs";
import { runBounded } from "../subprocess";
import { checkDesignPath, designShell } from "./designProtection";
import { modelKeyEnvironmentNames } from "./modelConfiguration";

export interface ToolGrant {
	protectDesignState?: boolean;
	workspaceId: string;
	cwd: string;
	signal: AbortSignal;
	assertActive: () => void;
}

const FILE_LIMIT = 262144;
const OUTPUT_LIMIT = 32768;
// SDK 0.21 registers a running process for stop() only once the initial exec yields.
const SANDBOX_EXEC_YIELD_MS = 1000;
function bashInput(sandbox: boolean) {
	const maxTimeoutMs = sandbox ? 120000 : 2 ** 31 - 1;
	const parameters = z.object({
		command: z.string().min(1).max(16000),
		timeoutMs: z
			.number()
			.int()
			.min(1)
			.max(maxTimeoutMs)
			.describe("Command timeout in milliseconds."),
	});

	// Check before SDK dispatch so invalid arguments reach the model with a safe correction.
	const guardrail = defineToolInputGuardrail({
		name: sandbox ? "sandbox-bash-input" : "bash-input",
		async run({ toolCall }) {
			let args: unknown;
			try {
				args = JSON.parse(toolCall.arguments);
			} catch {
				return ToolGuardrailFunctionOutputFactory.rejectContent(
					"Bash arguments must be valid JSON.",
				);
			}
			const parsed = parameters.safeParse(args);
			if (parsed.success) return ToolGuardrailFunctionOutputFactory.allow();
			const field = parsed.error.issues[0]?.path[0];
			return ToolGuardrailFunctionOutputFactory.rejectContent(
				field === "timeoutMs"
					? `bash.timeoutMs must be an integer from 1 to ${maxTimeoutMs} milliseconds.`
					: field === "command"
						? "bash.command must be a string of 1 to 16000 characters."
						: "Bash arguments must be an object with command and timeoutMs fields.",
			);
		},
	});
	return { parameters, guardrail };
}

const ordinaryBashInput = bashInput(false);
const sandboxBashInput = bashInput(true);

type SandboxCommand = { risk: "low" | "high"; cmd: string } | { risk: "unknown"; reason: string };

function sandboxCommand(grant: ToolGrant, command: string): SandboxCommand {
	if (command === "pwd") return { risk: "low", cmd: command };
	const match = /^rm -- ([a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)$/.exec(command);
	const relative = match?.[0] === command ? match[1] : undefined;
	if (
		relative === undefined ||
		relative.split("/").some((segment) => segment === "." || segment === "..")
	) {
		return {
			risk: "unknown",
			reason:
				"Sandbox bash accepts only bare pwd or rm -- <relative-file>. Use an unambiguous worktree path.",
		};
	}
	try {
		const path = target(grant, relative);
		if (
			!lstatSync(path).isFile() ||
			realpathSync(path) !== resolve(realpathSync(grant.cwd), relative)
		) {
			return {
				risk: "unknown",
				reason: "Sandbox rm requires one regular worktree file reached without symbolic links.",
			};
		}
	} catch (error) {
		return { risk: "unknown", reason: error instanceof Error ? error.message : String(error) };
	}
	return { risk: "high", cmd: `exec /bin/rm -- './${relative}'` };
}

async function readSandboxFile(grant: ToolGrant, session: UnixLocalSandboxSession, path: string) {
	const canonical = realpathSync(target(grant, path));
	if (canonical.trimEnd() !== canonical)
		throw new Error("Sandbox cannot read paths ending in whitespace because the SDK trims them");
	const stat = statSync(canonical);
	if (!stat.isFile()) throw new Error("Read target must be a file");
	if (stat.size > FILE_LIMIT) throw new Error("The file is larger than the read allows");
	const bytes = await session.readFile({ path: canonical, maxBytes: FILE_LIMIT + 1 });
	grant.assertActive();
	grant.signal.throwIfAborted();
	if (bytes.byteLength > FILE_LIMIT) throw new Error("The file is larger than the read allows");
	if (!classifyBytes(bytes).text) throw new Error("File is not text");
	return decodeText(bytes);
}

async function runSandboxCommand(
	grant: ToolGrant,
	session: UnixLocalSandboxSession,
	cmd: string,
	timeoutMs: number,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const result = await session.exec({
		cmd,
		workdir: realpathSync(grant.cwd),
		shell: "/bin/sh",
		login: false,
		tty: false,
		yieldTimeMs: Math.min(timeoutMs, SANDBOX_EXEC_YIELD_MS),
	});
	const timedOut = result.sessionId !== undefined;
	if (timedOut) await session.stop();
	grant.assertActive();
	signal.throwIfAborted();
	const out = truncateHead(result.stdout ?? "", { maxBytes: OUTPUT_LIMIT });
	const err = truncateHead(result.stderr ?? "", { maxBytes: OUTPUT_LIMIT });
	const ok = !timedOut && result.exitCode === 0 && !out.truncated && !err.truncated;
	return {
		ok,
		isError: !ok,
		out: out.content,
		err: err.content,
		timedOut,
		launchFailed: false,
		waitedMs: Math.round(result.wallTimeSeconds * 1000),
		...(out.truncated || err.truncated ? { outputLimitExceeded: true } : {}),
	};
}

export function toolEnvironment(
	modelKeys: ReadonlySet<string>,
): Record<string, string | undefined> {
	return Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) =>
				!modelKeys.has(name.toUpperCase()) &&
				!/(?:_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS?|AUTHORIZATION)$/i.test(name),
		),
	);
}

function target(grant: ToolGrant, path: string): string {
	grant.assertActive();
	grant.signal.throwIfAborted();
	if (isAbsolute(path)) throw new Error("Use a path relative to the assigned worktree");
	const file = resolveWorktreeFile(grant.workspaceId, path);
	if (grant.protectDesignState) checkDesignPath(file);
	return file;
}

export function applyWorkspacePatch(
	grant: ToolGrant,
	input: { path: string; diff: string; original: string | null },
): string {
	const path = target(grant, input.path);
	let previous: string | null = null;
	try {
		if (!statSync(path).isFile()) throw new Error("Patch target must be a file");
		previous = readFileSync(path, "utf8");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	if (previous !== input.original) throw new Error("Original text changed; read the file again");
	const content = applyDiff(previous ?? "", input.diff, previous === null ? "create" : "default");
	mkdirSync(dirname(path), { recursive: true });
	target(grant, input.path);
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, content, {
			mode: previous === null ? 0o644 : statSync(path).mode & 0o777,
		});
		target(grant, input.path);
		if (previous !== null && readFileSync(path, "utf8") !== previous)
			throw new Error("Original text changed; read the file again");
		if (previous === null) {
			try {
				statSync(path);
				throw new Error("Patch target appeared; read the file again");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			}
		}
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
	return `Updated ${input.path}`;
}

export function createPresentFilesTool(
	grant: ToolGrant,
	producerId: string,
	ownerSessionId: string,
) {
	return tool({
		errorFunction: null,
		name: "present_files",
		description: `Publish finished deliverables under ${WORKSPACE_CONTEXT_DIR}/ to the user's Outputs and link them in chat. For an explicitly requested destination elsewhere in the assigned worktree, link the actual file directly instead.`,
		parameters: z.object({
			filepaths: z
				.array(z.string().min(1).max(4096))
				.min(1)
				.max(50)
				.describe("Existing worktree-relative file paths, most important first."),
		}),
		execute({ filepaths }, _context, details) {
			grant.assertActive();
			grant.signal.throwIfAborted();
			details?.signal?.throwIfAborted();
			const files = publishArtifactFiles(grant.workspaceId, producerId, ownerSessionId, filepaths);
			return {
				content: [{ type: "text", text: `Published to the user's Outputs: ${files.join(", ")}.` }],
				details: { files },
			};
		},
	});
}

export function workspaceTools(grant: ToolGrant, sandbox?: () => UnixLocalSandboxSession) {
	const protectedShell = grant.protectDesignState && process.platform === "darwin";
	const approvalRequired = !!grant.protectDesignState && !protectedShell;
	const bash = sandbox ? sandboxBashInput : ordinaryBashInput;
	const modelKeys = new Set(modelKeyEnvironmentNames().map((name) => name.toUpperCase()));
	return [
		tool({
			errorFunction: null,
			name: "read",
			description:
				"Read a UTF-8 file in the assigned worktree. Read the original content before editing.",
			parameters: z.object({ path: z.string().min(1) }),
			execute({ path }) {
				if (sandbox) return readSandboxFile(grant, sandbox(), path);
				target(grant, path);
				const result = readFile(grant.workspaceId, path, { maxBytes: FILE_LIMIT });
				if (!result.meta.text) throw new Error("File is not text");
				return result.content;
			},
		}),
		tool({
			errorFunction: null,
			name: "search",
			description:
				"Search tracked and untracked worktree files with a literal text query. Git metadata and ignored files are excluded.",
			parameters: z.object({ query: z.string().min(1).max(1000) }),
			async execute({ query }, _context, details) {
				grant.assertActive();
				const result = await runBounded(
					[
						"git",
						"grep",
						"--no-index",
						"--exclude-standard",
						"-n",
						"-I",
						"-F",
						"--",
						query,
						".",
						":(exclude).git",
					],
					{
						cwd: grant.cwd,
						env: toolEnvironment(modelKeys),
						maxOutputBytes: 32768,
						timeoutMs: 10000,
						signal: details?.signal
							? AbortSignal.any([grant.signal, details.signal])
							: grant.signal,
					},
				);
				grant.assertActive();
				if (result.timedOut || result.launchFailed || result.aborted)
					throw new Error("Search did not complete");
				if (result.outputLimitExceeded)
					return `${result.out}\n[Search output truncated at 32768 bytes]`;
				if (!result.ok && (result.out || result.err))
					throw new Error(`Search failed: ${result.err || result.out}`);
				return result.out;
			},
		}),
		tool({
			errorFunction: null,
			name: "bash",
			description: sandbox
				? "In Sandbox mode, run bare pwd directly or request approval for rm -- <relative-file> to delete one regular worktree file. Other command forms are rejected. Supported commands have a maximum one-second timeout."
				: approvalRequired
					? "Requires approval. This unrestricted shell can access protected design state and installed skills. Use native tools for design operations."
					: `Run a shell command in the assigned worktree without a confirmation prompt. Host permissions and guardrails apply. Combined stdout and stderr are truncated after ${OUTPUT_LIMIT} bytes. Redirect verbose output to a file for full logs.`,
			parameters: bash.parameters,
			inputGuardrails: [bash.guardrail],
			needsApproval: sandbox
				? async (_context, args) => {
						const input = bash.parameters.safeParse(args);
						return input.success && sandboxCommand(grant, input.data.command).risk === "high";
					}
				: approvalRequired,
			async execute({ command, timeoutMs }, context, details) {
				grant.assertActive();
				const signal = details?.signal
					? AbortSignal.any([grant.signal, details.signal])
					: grant.signal;
				if (sandbox) {
					const classified = sandboxCommand(grant, command);
					if (classified.risk === "unknown") throw new Error(classified.reason);
					const callId = details?.toolCall?.callId;
					if (
						classified.risk === "high" &&
						(!callId || context?.isToolApproved({ toolName: "bash", callId }) !== true)
					) {
						throw new Error("Deleting a worktree file requires approval for this command");
					}
					return runSandboxCommand(grant, sandbox(), classified.cmd, timeoutMs, signal);
				}
				if (approvalRequired) {
					const callId = details?.toolCall?.callId;
					if (!callId || context?.isToolApproved({ toolName: "bash", callId }) !== true)
						throw new Error("Unrestricted shell access to design files requires approval.");
				}
				const result = await runBounded(
					protectedShell
						? designShell(command)
						: process.platform === "win32"
							? ["cmd.exe", "/d", "/s", "/c", command]
							: ["/bin/sh", "-c", command],
					{
						cwd: grant.cwd,
						env: toolEnvironment(modelKeys),
						maxOutputBytes: OUTPUT_LIMIT,
						onOutputLimit: "truncate",
						signal,
						timeoutMs,
					},
				);
				grant.assertActive();
				return { ...result, isError: !result.ok };
			},
		}),
		tool({
			errorFunction: null,
			name: "apply_patch",
			description:
				"Create or update one file with a V4A diff. Supply exact original file text, or null for a new file. Requires user approval.",
			parameters: z.object({
				path: z.string().min(1),
				diff: z
					.string()
					.min(1)
					.max(524288)
					.describe(
						"Headerless V4A diff, not full replacement text. For an existing file, start each section with @@ and prefix every following line with '-' (remove), '+' (add), or a space (context). Example: @@\n-before\n+after\n. For a new file, prefix every line with '+', e.g. +first line\n+second line\n. Omit file headers and numbered unified-diff headers.",
					),
				original: z
					.string()
					.max(262144)
					.nullable()
					.describe(
						"Exact entire original UTF-8 file content from read, including whitespace and trailing newlines. Use null only when creating a new file.",
					),
			}),
			needsApproval: true,
			execute(input) {
				return applyWorkspacePatch(grant, input);
			},
		}),
	];
}

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { BoundedDiagnosticBuffer } from "./redact.js";

const MAX_STDOUT_LINE_BYTES = 2 * 1024 * 1024;
const SCRATCH_RE = /^\.mcp-[0-9a-f]{32}$/;

// The field title is localized display metadata, not an approval signal.
function isAdoptionSchema(schema) {
	const title = schema?.properties?.adopt?.title;
	if (title !== undefined && typeof title !== "string") return false;
	return isDeepStrictEqual(schema, {
		type: "object",
		properties: { adopt: { type: "boolean", ...(title === undefined ? {} : { title }) } },
		required: ["adopt"],
	});
}

const EXEC_BOOTSTRAP = [
	"import os, sys",
	"os.execv(sys.executable, [",
	'  sys.executable, "-E", "-s", "-B", "-X", "utf8",',
	'  sys.argv[1], "--project", sys.argv[2],',
	'  "--supervised-pgid", str(os.getpgrp()),',
	'  "--supervised-scratch", sys.argv[3], *sys.argv[4:],',
	"])",
].join("\n");

function sleep(ms) {
	return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function isProcessGroupAlive(pgid) {
	if (!Number.isInteger(pgid) || pgid <= 1) return false;
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (err) {
		return err?.code !== "ESRCH";
	}
}

async function terminateProcessGroup(pgid, stdin, graceMs = 500, termMs = 1500, killMs = 1500) {
	try {
		stdin?.end();
	} catch {
		// Pipe may already be closed.
	}
	const waitUntilDead = async (budgetMs) => {
		const deadline = Date.now() + budgetMs;
		while (isProcessGroupAlive(pgid) && Date.now() < deadline) {
			await sleep(25);
		}
		return !isProcessGroupAlive(pgid);
	};
	if (await waitUntilDead(graceMs)) return true;
	try {
		process.kill(-pgid, "SIGTERM");
	} catch {
		/* already exited */
	}
	if (await waitUntilDead(termMs)) return true;
	try {
		process.kill(-pgid, "SIGKILL");
	} catch {
		/* already exited */
	}
	return await waitUntilDead(killMs);
}

function validateProjectDir(projectPath) {
	if (typeof projectPath !== "string" || !isAbsolute(projectPath)) {
		throw new Error("Project path must be an absolute directory path");
	}
	const resolved = resolve(projectPath);
	if (resolved === parse(resolved).root) {
		throw new Error("Project path cannot be the filesystem root");
	}
	const real = realpathSync(resolved);
	const st = statSync(real);
	if (!st.isDirectory()) {
		throw new Error("Project path must point to an existing directory");
	}
	return real;
}

function createScratchDir(projectReal) {
	const name = `.mcp-${randomBytes(16).toString("hex")}`;
	if (!SCRATCH_RE.test(name)) throw new Error("Generated invalid scratch basename");
	const fullPath = join(projectReal, name);
	mkdirSync(fullPath, { mode: 0o700 });
	const lst = lstatSync(fullPath);
	if (lst.isSymbolicLink() || !lst.isDirectory()) {
		throw new Error("Created scratch path is not a regular directory");
	}
	if (typeof process.geteuid === "function" && lst.uid !== process.geteuid()) {
		throw new Error("Scratch directory owner mismatch");
	}
	return { name, fullPath, dev: lst.dev, ino: lst.ino };
}

function removeScratchDir(scratch) {
	if (!scratch) return true;
	try {
		const lst = lstatSync(scratch.fullPath);
		if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
		if (lst.dev !== scratch.dev || lst.ino !== scratch.ino) return false;
		if (typeof process.geteuid === "function" && lst.uid !== process.geteuid()) return false;
		rmSync(scratch.fullPath, { recursive: true, force: false });
		return true;
	} catch (err) {
		return err?.code === "ENOENT";
	}
}

/**
 * Run one or more MCP tool calls inside a dedicated POSIX process group with an
 * exclusive supervisor-owned scratch directory. Always confirms the process group
 * has exited before removing the scratch directory.
 */
export async function runMcpSession(options, fn) {
	const {
		projectPath,
		pythonPath = process.env.DESIGNRAIL_MCP_PYTHON,
		serverPy = process.env.DESIGNRAIL_MCP_SERVER_PY,
		timeoutMs = 30_000,
		confirmAdoption,
		signal,
	} = options;
	if (process.platform === "win32") {
		throw new Error("Supervised POSIX process-group mode is only supported on POSIX systems");
	}
	const projectReal = validateProjectDir(projectPath);
	if (!isAbsolute(pythonPath || "") || !isAbsolute(serverPy || "")) {
		throw new Error("Set DESIGNRAIL_MCP_PYTHON and DESIGNRAIL_MCP_SERVER_PY to absolute paths");
	}
	const scratch = createScratchDir(projectReal);
	const stderrBuf = new BoundedDiagnosticBuffer();
	const pending = new Map();
	const trusted = typeof confirmAdoption === "function";
	const form = new AbortController();
	let asked = false;
	let nextId = 1;
	let child = null;
	let pgid = 0;
	let closed = false;
	let exitInfo = null;

	const rejectAll = (reason) => {
		form.abort();
		for (const { reject, timer } of pending.values()) {
			clearTimeout(timer);
			reject(reason);
		}
		pending.clear();
	};

	let abortListener = null;
	let lineReader = null;
	let timeoutTimer = null;
	let groupReaped = false;
	let scratchRemoved = false;

	try {
		child = spawn(
			pythonPath,
			[
				"-E",
				"-s",
				"-B",
				"-X",
				"utf8",
				"-c",
				EXEC_BOOTSTRAP,
				serverPy,
				projectReal,
				scratch.name,
				...(trusted ? ["--trusted-adoption"] : []),
			],
			{
				cwd: projectReal,
				env: Object.fromEntries(
					Object.entries(process.env).filter(([key]) => !key.startsWith("DESIGNRAIL_REVIEW_")),
				),
				detached: true,
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		pgid = child.pid ?? 0;
		if (!Number.isInteger(pgid) || pgid <= 1) {
			throw new Error("Failed to start supervised design-mcp process group");
		}

		child.stdin.on("error", rejectAll);
		child.stderr.on("data", (chunk) => stderrBuf.push(chunk));
		child.once("exit", (code, sig) => {
			exitInfo = { code, signal: sig };
			if (!closed) {
				const tail = stderrBuf.text().trim();
				const detail = tail ? ` | stderr: ${tail.slice(-600)}` : "";
				rejectAll(
					new Error(
						`design-mcp exited unexpectedly (code=${String(code)}, signal=${String(sig)})${detail}`,
					),
				);
			}
		});
		child.once("error", (err) => {
			rejectAll(err);
		});

		lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
		lineReader.on("line", (line) => {
			if (Buffer.byteLength(line, "utf8") > MAX_STDOUT_LINE_BYTES) {
				rejectAll(new Error("design-mcp stdout line exceeded 2 MiB limit"));
				return;
			}
			if (!line.trim()) return;
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				rejectAll(new Error("design-mcp returned malformed JSON-RPC frame"));
				return;
			}
			// Server requests use their own id space, even when an id matches an outstanding call.
			if (message?.method !== undefined) {
				if (message.id === undefined) return;
				const { id, params } = message;
				const [entry] = pending.values();
				if (
					!trusted ||
					asked ||
					pending.size !== 1 ||
					!entry?.adoption ||
					message.jsonrpc !== "2.0" ||
					message.method !== "elicitation/create" ||
					!(Number.isSafeInteger(id) || typeof id === "string") ||
					"result" in message ||
					"error" in message ||
					params?.mode !== "form" ||
					typeof params.message !== "string" ||
					!params.message.trim() ||
					!isAdoptionSchema(params.requestedSchema) ||
					Object.keys(params).length !== 3
				) {
					rejectAll(new Error("Unexpected MCP server request"));
					return;
				}
				asked = true;
				void answerForm(id, params.message).catch(rejectAll);
				return;
			}
			if (!message || typeof message !== "object") {
				rejectAll(new Error("Malformed MCP response"));
				return;
			}
			if (message.id !== undefined && pending.has(message.id)) {
				const entry = pending.get(message.id);
				if (entry.adoption) form.abort();
				pending.delete(message.id);
				clearTimeout(entry.timer);
				if (message.error) {
					entry.reject(
						new Error(`MCP error ${String(message.error.code)}: ${String(message.error.message)}`),
					);
				} else {
					entry.resolve(message.result);
				}
			}
		});

		const send = (payload) =>
			new Promise((resolveWrite, rejectWrite) => {
				if (!child?.stdin.writable) {
					rejectWrite(new Error("design-mcp stdin is closed"));
					return;
				}
				child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8", (err) => {
					if (err) rejectWrite(err);
					else resolveWrite();
				});
			});

		async function answerForm(id, message) {
			if (form.signal.aborted) return;
			const accepted = await confirmAdoption(message, form.signal);
			if (form.signal.aborted) return;
			await send({
				jsonrpc: "2.0",
				id,
				result:
					accepted === true
						? { action: "accept", content: { adopt: true } }
						: { action: "decline" },
			});
		}

		const request = (method, params, callTimeoutMs = timeoutMs) => {
			if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));
			const id = nextId++;
			return new Promise((resolveReq, rejectReq) => {
				const timer = setTimeout(() => {
					pending.delete(id);
					rejectReq(new Error(`MCP call ${method} timed out after ${callTimeoutMs}ms`));
				}, callTimeoutMs);
				timer.unref?.();
				const adoption =
					method === "tools/call" &&
					params.name === "scheme_decide" &&
					params.arguments.purpose === "adopt";
				pending.set(id, { adoption, resolve: resolveReq, reject: rejectReq, timer });
				send({ jsonrpc: "2.0", id, method, params }).catch((err) => {
					pending.delete(id);
					clearTimeout(timer);
					rejectReq(err);
				});
			});
		};

		let rejectAbort = null;
		const abortPromise = new Promise((_, reject) => {
			rejectAbort = reject;
		});
		// Avoid unhandled rejection if no abort fires.
		abortPromise.catch(() => {});
		if (signal) {
			abortListener = () => {
				const err = new Error("Operation aborted");
				rejectAll(err);
				rejectAbort(err);
			};
			if (signal.aborted) {
				abortListener();
			} else {
				signal.addEventListener("abort", abortListener, { once: true });
			}
		}
		timeoutTimer = setTimeout(() => {
			const err = new Error(`design-mcp session timed out after ${timeoutMs}ms`);
			rejectAll(err);
			rejectAbort(err);
		}, timeoutMs);
		timeoutTimer.unref?.();

		const init = await Promise.race([
			request("initialize", {
				protocolVersion: trusted ? "2025-11-25" : "2024-11-05",
				capabilities: trusted ? { elicitation: { form: {} } } : {},
				clientInfo: { name: "dsh-designrail-backend", version: "0.1.0" },
			}),
			abortPromise,
		]);
		await send({ jsonrpc: "2.0", method: "notifications/initialized" });

		const callTool = async (name, args = {}) => {
			const result = await Promise.race([
				request("tools/call", { name, arguments: args }),
				abortPromise,
			]);
			if (
				result &&
				typeof result.structuredContent === "object" &&
				result.structuredContent !== null
			) {
				return {
					structuredContent: result.structuredContent,
					isError: result.isError === true,
				};
			}
			const textItem = Array.isArray(result?.content)
				? result.content.find((item) => item?.type === "text")
				: undefined;
			if (textItem && typeof textItem.text === "string") {
				try {
					return { structuredContent: JSON.parse(textItem.text), isError: result.isError === true };
				} catch {
					return { structuredContent: { ok: false, raw_text: textItem.text }, isError: true };
				}
			}
			return { structuredContent: { ok: false, error: { code: "empty_response" } }, isError: true };
		};

		const value = await Promise.race([
			fn({
				init,
				callTool,
				listTools: () => Promise.race([request("tools/list", {}), abortPromise]),
				pgid,
				scratchName: scratch.name,
				scratchPath: scratch.fullPath,
			}),
			abortPromise,
		]);
		closed = true;
		return { value, pgid, scratchName: scratch.name };
	} finally {
		closed = true;
		form.abort();
		if (timeoutTimer) clearTimeout(timeoutTimer);
		if (signal && abortListener) signal.removeEventListener("abort", abortListener);
		lineReader?.close();
		if (pgid > 1) {
			groupReaped = await terminateProcessGroup(pgid, child?.stdin);
		} else {
			groupReaped = true;
		}
		if (groupReaped) {
			scratchRemoved = removeScratchDir(scratch);
		}
		rejectAll(new Error("design-mcp session closed"));
		if (fn && typeof options.onTeardown === "function") {
			options.onTeardown({
				pgid,
				groupReaped,
				scratchName: scratch.name,
				scratchRemoved,
				exitInfo,
				stderr: stderrBuf.text(),
			});
		}
	}
}

/** Convenience helper returning supervised MCP call output along with teardown audit info. */
export async function runMcpWithAudit(options, fn) {
	let teardown = null;
	const outcome = await runMcpSession(
		{
			...options,
			onTeardown: (info) => {
				teardown = info;
				options.onTeardown?.(info);
			},
		},
		fn,
	);
	return { ...outcome, teardown };
}

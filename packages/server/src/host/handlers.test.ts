import { afterEach, beforeEach, expect, onTestFinished, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import {
	assistantMessage,
	functionCall,
	modelResponder,
	modelResponse,
	ScriptedModel,
} from "@openai/agents/testing";
import type {
	AppConfig,
	ExtUiRequest,
	ExtUiResponse,
	Project,
	SlashCommandInfo,
	SubagentCatalogEntry,
	Template,
	TemplateInfo,
	WireModel,
	Workspace,
	WorkspaceArtifactsSnapshot,
	WorkspaceCreation,
	WorkspaceCreationRemoved,
	WorkspaceFsChangedPayload,
	WorkspacePathMatch,
	WorkspaceWatchReadyResult,
} from "@thinkrail/contracts";
import {
	BRANCH_STATUS_PROTOCOL_VERSION,
	CHAT_ATTACHMENT_UPLOAD_HEADER,
	CHAT_ATTACHMENTS_ROUTE,
	INITIAL_TERMINAL_TAB_KEY,
	TERMINAL_FONT_SIZE_PROTOCOL_VERSION,
	WORKSPACE_SETTLE_PROTOCOL_VERSION,
} from "@thinkrail/contracts";
import {
	type CreateSessionResult,
	closeWorkspaceSessions,
	configureAgentModelFactory,
	disposeAllSessions,
	getSessionState,
	readSessionRecord,
	sessionRecordPath,
	setExtUiPublisher,
} from "../agent";
import { reconcileArtifacts } from "../artifacts";
import { sessionDirFor, writeFixtureSession } from "../history/testFixtures";
import { saveProjects, saveWorkspaceCreations, saveWorkspaces } from "../persistence";
import { addComment, getReviewSnapshot } from "../reviews";
import { getConfig, resetConfigCache } from "../settings";
import { listTerminals } from "../terminal";
import { setTrashImplementationForTests } from "../trash";
import { setWatchPublisher, stopAllWatches } from "../watch";
import {
	awaitWorkspaceCreation,
	getWorkspace,
	listWorkspaceRecords,
	setWorkspaceCreationHandoff,
	setWorkspaceCreationPublisher,
	setWorkspaceReview,
} from "../workspaces";
import { serveChatAttachments } from "./attachments";
import {
	handleRequest,
	openReviewForClient,
	requestMethodDiagnostic,
	shouldRefreshOpenReview,
	workspaceCreationHandoff,
} from "./handlers";
import { seedSdkTestModel, useSdkTestModel } from "./sdkTestFixture";

const CTX = { clientKey: "test-client" };

let dataDir: string;
let repo: string;
const savedDataDir = process.env.THINKRAIL_DATA_DIR;
const savedTestAgentDir = process.env.PI_CODING_AGENT_DIR;

test("the subagent catalog exposes only trusted project definitions and accepts a per-role intent", async () => {
	const define = (directory: string, name: string) => {
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, `${name}.md`),
			`---\nname: ${name}\ndescription: Catalog fixture\n---\nPrivate role instructions.`,
		);
	};
	define(join(dataDir, "agents"), "catalog-personal");
	define(join(repo, ".designrail", "agents"), "catalog-project");
	define(join(repo, ".designrail", "agents"), "worker");
	saveWorkspaces([
		{
			id: "catalog",
			projectId: "p1",
			name: "Default",
			branch: "main",
			baseBranch: "main",
			worktreePath: repo,
		},
	]);
	const list = (params: { workspaceId?: string } = {}) =>
		handleRequest("subagent.list", params, CTX) as Promise<SubagentCatalogEntry[]>;
	const personal: SubagentCatalogEntry = {
		name: "catalog-personal",
		description: "Catalog fixture",
		source: "personal",
	};
	expect(await list()).toContainEqual(personal);
	expect(
		(await list({ workspaceId: "catalog" })).filter((entry) => entry.source === "project"),
	).toEqual([]);
	saveProjects([
		{ id: "p1", name: "repo", path: repo, slug: "repo", lastOpened: 1, resourceTrust: "granted" },
	]);
	const trusted = await list({ workspaceId: "catalog" });
	expect(trusted.filter((entry) => entry.source === "project")).toEqual([
		{ name: "catalog-project", description: "Catalog fixture", source: "project" },
	]);
	expect(trusted.find((entry) => entry.name === "worker")?.source).toBe("builtin");
	expect(JSON.stringify(trusted)).not.toContain("Private role instructions.");
	await expect(list({ workspaceId: "unknown" })).rejects.toThrow("Unknown workspace");

	expect(
		await handleRequest("subagent.setEnabled", { name: "catalog-project", enabled: false }, CTX),
	).toEqual({ ok: true });
	expect(await list({ workspaceId: "catalog" })).toEqual(trusted);
	await expect(
		handleRequest("subagent.setEnabled", { name: "worker", enabled: "false" }, CTX),
	).rejects.toThrow();
	expect(getConfig().disabledSubagents).toEqual(["catalog-project"]);
});

async function setupDefaultModel(): Promise<() => void> {
	seedSdkTestModel(dataDir, "handler");
	configureAgentModelFactory(() => new ScriptedModel([modelResponse([assistantMessage("done")])]));
	return () => configureAgentModelFactory();
}

function git(cwd: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "ignore", stderr: "ignore" });
	if (!result.success) throw new Error(`git ${args.join(" ")} failed`);
}

function gitText(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
	if (!result.success) throw new Error(`git ${args.join(" ")} failed`);
	return new TextDecoder().decode(result.stdout).trim();
}

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "trpi-handlers-test-"));
	process.env.THINKRAIL_DATA_DIR = dataDir;
	process.env.PI_CODING_AGENT_DIR = join(dataDir, "pi");
	resetConfigCache();
	repo = join(dataDir, "repo");
	mkdirSync(repo);
	git(repo, "init", "-b", "main");
	git(repo, "config", "user.email", "t@thinkrail.test");
	git(repo, "config", "user.name", "test");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "README.md"), "# repo\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-m", "init");
	writeFileSync(
		join(dataDir, "projects.json"),
		JSON.stringify([{ id: "p1", name: "repo", path: repo, slug: "repo", lastOpened: 1 }]),
	);
});

afterEach(() => {
	stopAllWatches();
	setWatchPublisher(null);
	setTrashImplementationForTests(undefined);
	resetConfigCache();
	rmSync(dataDir, { recursive: true, force: true });
	if (savedDataDir === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = savedDataDir;
	if (savedTestAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedTestAgentDir;
});

test("project.move rejects malformed placement without changing persisted order", async () => {
	saveProjects([
		{ id: "a", name: "A", path: repo, slug: "a", lastOpened: 2 },
		{ id: "b", name: "B", path: join(dataDir, "other"), slug: "b", lastOpened: 1 },
	]);
	const registry = join(dataDir, "projects.json");
	const before = readFileSync(registry, "utf8");
	for (const placement of [undefined, null, "middle", 0, {}]) {
		await expect(
			handleRequest("project.move", { id: "b", targetId: "a", placement }, CTX),
		).rejects.toThrow("Invalid project placement");
		expect(readFileSync(registry, "utf8")).toBe(before);
	}
});

test("the current workspace and SDK methods are registered, and retired engine methods are unavailable", async () => {
	for (const method of [
		"project.open",
		"project.move",
		"workspace.create",
		"session.create",
		"session.prompt",
		"session.abort",
		"session.extUiReply",
		"session.steer",
		"session.followUp",
		"session.removeQueued",
		"session.updateQueued",
		"session.compact",
		"session.respondToTool",
		"git.diffFile",
		"terminal.attach",
	])
		expect(requestMethodDiagnostic(method)).toBe(method);
	for (const method of [
		"packages.install",
		"provider.jbcentralConnect",
		"session.answerQuestion",
		"session.activityList",
	]) {
		expect(requestMethodDiagnostic(method)).toBe("unknown method");
		await expect(handleRequest(method, {}, CTX)).rejects.toThrow("Unknown method");
	}
});

test("question replies bind the saved interaction and apply identical retries once", async () => {
	seedSdkTestModel(dataDir, "handler");
	const question = "Continue with the change?";
	const model = useSdkTestModel([
		modelResponse([
			functionCall(
				"ask_user_question",
				{
					questions: [
						{
							question,
							header: "Continue",
							options: [
								{ label: "Yes", description: "Continue" },
								{ label: "No", description: "Wait" },
							],
						},
					],
				},
				{ callId: "question-call" },
			),
		]),
		modelResponse([assistantMessage("answer received")]),
	]);
	try {
		const workspace = (await handleRequest(
			"workspace.create",
			{ projectId: "p1", name: "Questions" },
			CTX,
		)) as Workspace;
		const created = (await handleRequest(
			"session.create",
			{ workspaceId: workspace.id },
			CTX,
		)) as CreateSessionResult;
		const prompt = handleRequest(
			"session.prompt",
			{ sessionId: created.sessionId, text: "Ask before continuing", messageId: "question-input" },
			CTX,
		);
		const deadline = Date.now() + 5000;
		while (
			getSessionState(created.sessionId).needsInput?.kind !== "tool-response" &&
			Date.now() < deadline
		)
			await Bun.sleep(5);
		const pending = getSessionState(created.sessionId).needsInput;
		if (pending?.kind !== "tool-response")
			throw new Error("Question did not reach its durable wait");
		const input = {
			sessionId: created.sessionId,
			toolCallId: pending.toolCallId,
			interactionId: pending.interactionId,
			runId: pending.runId,
			revision: pending.revision,
			response: {
				answers: [{ questionIndex: 0, question, kind: "option", answer: "Yes" }],
				cancelled: false,
			},
		};
		await expect(
			handleRequest("session.respondToTool", { ...input, runId: "different-run" }, CTX),
		).rejects.toThrow();
		await expect(
			handleRequest("session.respondToTool", { ...input, sessionId: "another-session" }, CTX),
		).rejects.toThrow();
		await expect(
			handleRequest("session.respondToTool", { ...input, toolCallId: "different-call" }, CTX),
		).rejects.toThrow();
		await expect(
			handleRequest("session.respondToTool", { ...input, revision: pending.revision + 1 }, CTX),
		).rejects.toThrow();
		expect(model.calls).toHaveLength(1);
		expect(await handleRequest("session.respondToTool", input, CTX)).toEqual({ ok: true });
		expect(await handleRequest("session.respondToTool", input, CTX)).toEqual({ ok: true });
		await expect(
			handleRequest(
				"session.respondToTool",
				{
					...input,
					response: {
						...input.response,
						answers: [{ ...input.response.answers[0], answer: "No" }],
					},
				},
				CTX,
			),
		).rejects.toThrow("Conflicting");
		while (
			getSessionState(created.sessionId).completion?.outcome !== "succeeded" &&
			Date.now() < deadline
		)
			await Bun.sleep(5);
		expect(getSessionState(created.sessionId).completion?.outcome).toBe("succeeded");
		await prompt;
		expect(model.calls).toHaveLength(2);
		disposeAllSessions();
		expect(await handleRequest("session.respondToTool", input, CTX)).toEqual({ ok: true });
		expect(model.calls).toHaveLength(2);
		model.assertComplete();
	} finally {
		disposeAllSessions();
		configureAgentModelFactory();
	}
});
test("approval receipts replay before client hydration after restart without repeating effects", async () => {
	seedSdkTestModel(dataDir, "handler");
	const model = useSdkTestModel([
		modelResponse([
			functionCall(
				"apply_patch",
				{ path: "receipt.txt", original: null, diff: "+once" },
				{ callId: "durable-effect" },
			),
		]),
		modelResponse([assistantMessage("done")]),
	]);
	let capture: (request: ExtUiRequest) => void = () => {};
	const approval = new Promise<ExtUiRequest>((resolveApproval) => {
		capture = resolveApproval;
	});
	setExtUiPublisher((request) => {
		if (request.kind === "confirm") capture(request);
	});
	try {
		const workspace = (await handleRequest(
			"workspace.create",
			{ projectId: "p1", name: "Receipt replay" },
			CTX,
		)) as Workspace;
		const created = (await handleRequest(
			"session.create",
			{ workspaceId: workspace.id },
			CTX,
		)) as CreateSessionResult;
		const prompt = handleRequest(
			"session.prompt",
			{ sessionId: created.sessionId, text: "Create receipt.txt once", messageId: "receipt-input" },
			CTX,
		);
		const request = await approval;
		const receipt = join(workspace.worktreePath, "receipt.txt");
		expect(existsSync(receipt)).toBe(false);
		if (
			request.kind !== "confirm" ||
			!request.runId ||
			!request.toolCallId ||
			request.revision === undefined
		)
			throw new Error("Missing approval identity");
		const response: ExtUiResponse = {
			id: request.id,
			sessionId: created.sessionId,
			runId: request.runId,
			toolCallId: request.toolCallId,
			revision: request.revision,
			value: true,
		};
		expect(await handleRequest("session.extUiReply", { response }, CTX)).toEqual({ ok: true });
		const deadline = Date.now() + 5000;
		while (getSessionState(created.sessionId).execution !== "idle") {
			if (Date.now() > deadline) throw new Error("Approved run did not settle");
			await Bun.sleep(5);
		}
		expect(getSessionState(created.sessionId).completion?.outcome).toBe("succeeded");
		await prompt;
		expect(readFileSync(receipt, "utf8").trimEnd()).toBe("once");
		writeFileSync(receipt, "edited after approval");
		disposeAllSessions();
		expect(await handleRequest("session.extUiReply", { response }, CTX)).toEqual({ ok: true });
		expect(readFileSync(receipt, "utf8")).toBe("edited after approval");
		expect(model.calls).toHaveLength(2);
		await expect(
			handleRequest("session.extUiReply", { response: { ...response, value: false } }, CTX),
		).rejects.toThrow("Conflicting");
		await closeWorkspaceSessions(workspace.id, async () => {
			await expect(handleRequest("session.extUiReply", { response }, CTX)).rejects.toThrow(
				"unavailable",
			);
		});
		const record = readSessionRecord(created.sessionId);
		if (!record) throw new Error("Missing durable receipt");
		writeFileSync(sessionRecordPath(created.sessionId), JSON.stringify({ ...record, cwd: repo }));
		await expect(handleRequest("session.extUiReply", { response }, CTX)).rejects.toThrow(
			"unavailable",
		);
		writeFileSync(sessionRecordPath(created.sessionId), JSON.stringify(record));
		saveWorkspaces([]);
		await expect(handleRequest("session.extUiReply", { response }, CTX)).rejects.toThrow(
			"Unknown workspace",
		);
		expect(readFileSync(receipt, "utf8")).toBe("edited after approval");
		model.assertComplete();
	} finally {
		setExtUiPublisher(() => {});
		disposeAllSessions();
		configureAgentModelFactory();
	}
});

test("receipt attachment classifies an unknown effect before considering a resumable checkpoint", async () => {
	seedSdkTestModel(dataDir, "handler");
	const model = useSdkTestModel([modelResponse([assistantMessage("must not run")])]);
	try {
		const workspace = (await handleRequest(
			"workspace.create",
			{ projectId: "p1", name: "Unknown effect" },
			CTX,
		)) as Workspace;
		const created = (await handleRequest(
			"session.create",
			{ workspaceId: workspace.id },
			CTX,
		)) as CreateSessionResult;
		const record = readSessionRecord(created.sessionId);
		if (!record) throw new Error("Missing session record");
		record.state.execution = "running";
		record.state.runId = "interrupted-run";
		record.decisions.receipt = {
			runId: "interrupted-run",
			revision: 10,
			toolCallId: "approved-call",
			value: true,
		};
		record.effects.unknown = {
			runId: "interrupted-run",
			name: "bash",
			arguments: { command: "printf forbidden > replay.marker", timeoutMs: 10000 },
			status: "started",
		};
		record.runCheckpoint = {
			runId: "interrupted-run",
			checkpoint: "must not be deserialized while an effect is unknown",
			granted: true,
			enabledExtensions: [],
		};
		writeFileSync(sessionRecordPath(created.sessionId), JSON.stringify(record));
		disposeAllSessions();
		expect(
			await handleRequest(
				"session.extUiReply",
				{
					response: {
						id: "receipt",
						sessionId: created.sessionId,
						runId: "interrupted-run",
						revision: 10,
						toolCallId: "approved-call",
						value: true,
					},
				},
				CTX,
			),
		).toEqual({ ok: true });
		expect(getSessionState(created.sessionId).completion?.outcome).toBe("interrupted");
		expect(readSessionRecord(created.sessionId)?.effects.unknown?.status).toBe("unknown");
		expect(model.calls).toHaveLength(0);
		expect(existsSync(join(workspace.worktreePath, "replay.marker"))).toBe(false);
	} finally {
		disposeAllSessions();
		configureAgentModelFactory();
	}
});

test("file mutation handlers invalidate watcher-ignored paths after success", async () => {
	const directory = join(repo, "node_modules", "demo");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "source.txt"), "content");
	writeFileSync(
		join(dataDir, "workspaces.json"),
		JSON.stringify([
			{
				id: "w1",
				projectId: "p1",
				name: "Default",
				worktreePath: repo,
				createdAt: 1,
			},
		]),
	);
	const frames: WorkspaceFsChangedPayload[] = [];
	setWatchPublisher((payload) => frames.push(payload));
	setTrashImplementationForTests(async (input) => {
		if (typeof input !== "string") throw new Error("expected one path");
		rmSync(input, { recursive: true });
	});

	expect(
		await handleRequest(
			"fs.copy",
			{
				sourceWorkspaceId: "w1",
				sourcePath: "node_modules/demo/source.txt",
				destinationWorkspaceId: "w1",
				destinationDirectory: "node_modules/demo",
			},
			CTX,
		),
	).toEqual({ path: "node_modules/demo/source copy.txt" });
	expect(
		await handleRequest(
			"fs.delete",
			{ workspaceId: "w1", path: "node_modules/demo/source copy.txt" },
			CTX,
		),
	).toEqual({ ok: true });
	expect(
		await handleRequest("fs.delete", { workspaceId: "w1", path: "node_modules/demo" }, CTX),
	).toEqual({ ok: true });
	expect(frames.filter((frame) => frame.paths.length > 0)).toEqual([
		{
			workspaceId: "w1",
			paths: ["node_modules/demo/source copy.txt"],
			truncated: false,
			skillChange: "unknown",
		},
		{
			workspaceId: "w1",
			paths: ["node_modules/demo/source copy.txt"],
			truncated: false,
			skillChange: "unknown",
		},
		{ workspaceId: "w1", paths: ["node_modules/demo"], truncated: false, skillChange: "unknown" },
	]);
	expect(existsSync(directory)).toBe(false);
});

test("fs.reveal checks the requested workspace, path containment, and existence before launch", async () => {
	const other = join(dataDir, "other");
	mkdirSync(other);
	writeFileSync(join(other, "图 纸.md"), "other workspace");
	saveWorkspaces([
		{ id: "wa", projectId: "p1", name: "a", branch: "a", baseBranch: "main", worktreePath: repo },
		{ id: "wb", projectId: "p1", name: "b", branch: "b", baseBranch: "main", worktreePath: other },
	]);
	await expect(
		handleRequest("fs.reveal", { workspaceId: "missing", path: "README.md" }, CTX),
	).rejects.toThrow(/Unknown workspace/);
	await expect(
		handleRequest("fs.reveal", { workspaceId: "wa", path: "../other/图 纸.md" }, CTX),
	).rejects.toThrow(/escapes the worktree/);
	await expect(
		handleRequest("fs.reveal", { workspaceId: "wa", path: "图 纸.md" }, CTX),
	).rejects.toThrow(/Not found/);
	await expect(
		handleRequest("fs.reveal", { workspaceId: "wa", path: ".git/HEAD" }, CTX),
	).rejects.toThrow(/not readable/);
});

test.skipIf(process.platform === "win32")(
	"fs.reveal rejects links that point outside the worktree",
	async () => {
		const other = join(dataDir, "outside.md");
		writeFileSync(other, "outside this worktree");
		symlinkSync(other, join(repo, "shortcut.md"));
		saveWorkspaces([
			{ id: "wa", projectId: "p1", name: "a", branch: "a", baseBranch: "main", worktreePath: repo },
		]);
		await expect(
			handleRequest("fs.reveal", { workspaceId: "wa", path: "shortcut.md" }, CTX),
		).rejects.toThrow(/escapes the worktree/);
	},
);

test("fs.openExternally launches only a regular file in the named worktree", async () => {
	const other = join(dataDir, "other");
	mkdirSync(other);
	mkdirSync(join(other, "folder"));
	const path = "图 纸, report.bin";
	const file = join(other, path);
	writeFileSync(file, new Uint8Array([0, 1, 2]));
	writeFileSync(join(repo, path), "same name in the other workspace");
	saveWorkspaces([
		{ id: "wa", projectId: "p1", name: "a", branch: "a", baseBranch: "main", worktreePath: repo },
		{ id: "wb", projectId: "p1", name: "b", branch: "b", baseBranch: "main", worktreePath: other },
	]);

	const spawn = spyOn(Bun, "spawn").mockReturnValue({ unref: () => {} } as ReturnType<
		typeof Bun.spawn
	>);
	onTestFinished(() => spawn.mockRestore());
	for (const [workspaceId, target, error] of [
		["missing", path, /Unknown workspace/],
		["wa", `../other/${path}`, /escapes the worktree/],
		["wa", ".git/HEAD", /not readable/],
		["wb", "missing.bin", /Not found/],
		["wb", "folder", /Not a regular file/],
	] as const) {
		await expect(
			handleRequest("fs.openExternally", { workspaceId, path: target }, CTX),
		).rejects.toThrow(error);
	}
	expect(spawn).not.toHaveBeenCalled();

	expect(await handleRequest("fs.openExternally", { workspaceId: "wb", path }, CTX)).toEqual({
		ok: true,
	});
	const realPath = realpathSync(file);
	const argv =
		process.platform === "win32"
			? ["explorer", `"${win32.normalize(realPath)}"`]
			: [process.platform === "darwin" ? "open" : "xdg-open", realPath];
	expect(spawn).toHaveBeenCalledTimes(1);
	expect(spawn.mock.calls[0]?.[0]).toEqual(argv);
	expect(spawn.mock.calls[0]?.[1]).toMatchObject({
		windowsHide: false,
		windowsVerbatimArguments: process.platform === "win32",
	});
});

test.skipIf(process.platform === "win32")(
	"fs.openExternally refuses links outside the worktree, into Git metadata, or with no target",
	async () => {
		const outside = join(dataDir, "outside.bin");
		writeFileSync(outside, "outside");
		symlinkSync(outside, join(repo, "outside-link.bin"));
		symlinkSync(join(repo, ".git", "HEAD"), join(repo, "metadata-link.bin"));
		symlinkSync(join(repo, "missing.bin"), join(repo, "dangling-link.bin"));
		saveWorkspaces([
			{ id: "wa", projectId: "p1", name: "a", branch: "a", baseBranch: "main", worktreePath: repo },
		]);

		const spawn = spyOn(Bun, "spawn").mockReturnValue({ unref: () => {} } as ReturnType<
			typeof Bun.spawn
		>);
		onTestFinished(() => spawn.mockRestore());
		for (const [path, error] of [
			["outside-link.bin", /escapes the worktree/],
			["metadata-link.bin", /not readable/],
			["dangling-link.bin", /Not a regular file/],
		] as const) {
			await expect(
				handleRequest("fs.openExternally", { workspaceId: "wa", path }, CTX),
			).rejects.toThrow(error);
		}
		expect(spawn).not.toHaveBeenCalled();
	},
);

test("clone handlers resolve the destination and return an opened local project", async () => {
	const input = {
		operationId: "clone-handler",
		url: pathToFileURL(repo).href,
		parentPath: dataDir,
		name: "cloned",
	};
	const destination = (await handleRequest("project.cloneDestination", input, CTX)) as {
		path: string;
	};
	const project = (await handleRequest("project.clone", input, CTX)) as Project;
	expect(project.path).toBe(destination.path);
	expect(gitText(project.path, "rev-parse", "HEAD")).toBe(gitText(repo, "rev-parse", "HEAD"));
	expect(
		await handleRequest("project.cancelClone", { operationId: input.operationId }, CTX),
	).toEqual({ ok: true });
});

test("open-review cache reuse is opt-in so older clients remain fresh", () => {
	expect(shouldRefreshOpenReview(undefined)).toBe(true);
	expect(shouldRefreshOpenReview(false)).toBe(true);
	expect(shouldRefreshOpenReview(true)).toBe(false);
});

test("a client older than the settled protocol never hears about a merged or closed review", () => {
	const merged = { kind: "pull-request", number: 9, state: "merged" } as const;
	const open = { kind: "pull-request", number: 10, state: "open" } as const;
	const stateless = { kind: "pull-request", number: 11 } as const;
	expect(openReviewForClient(merged, WORKSPACE_SETTLE_PROTOCOL_VERSION - 1)).toBeNull();
	expect(openReviewForClient(open, WORKSPACE_SETTLE_PROTOCOL_VERSION - 1)).toBe(open);
	expect(openReviewForClient(stateless, WORKSPACE_SETTLE_PROTOCOL_VERSION - 1)).toBe(stateless);
	expect(openReviewForClient(merged, WORKSPACE_SETTLE_PROTOCOL_VERSION)).toBe(merged);
	expect(openReviewForClient(merged, undefined)).toBe(merged);
	expect(openReviewForClient(null, WORKSPACE_SETTLE_PROTOCOL_VERSION - 1)).toBeNull();
});

test("starting a PR mutation reactivates a parked workspace before any network await", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "PR work" },
		CTX,
	)) as Workspace;
	await handleRequest("workspace.settle", { id: workspace.id }, CTX);

	await expect(
		handleRequest("pr.open", { workspaceId: workspace.id, sessionId: "missing" }, CTX),
	).rejects.toThrow("no 'origin' remote");
	const rows = (await handleRequest("workspace.list", { projectId: "p1" }, CTX)) as Workspace[];
	const after = rows.find((row) => row.id === workspace.id);
	expect(after?.settledOverride).toBeUndefined();
	expect(after?.lastActiveAt ?? 0).toBeGreaterThanOrEqual(workspace.lastActiveAt ?? 0);
});

test("branch status reports a review-free branch, and workspace.push publishes it", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "Ship segment" },
		CTX,
	)) as Workspace;
	writeFileSync(join(workspace.worktreePath, "ship.txt"), "ship\n");
	git(workspace.worktreePath, "add", "-A");
	git(workspace.worktreePath, "commit", "-m", "ship");
	writeFileSync(join(workspace.worktreePath, "dirty.txt"), "dirty\n");

	const local = await handleRequest("workspace.branchStatus", { workspaceId: workspace.id }, CTX);
	expect(local).toEqual({
		hasOrigin: false,
		provider: null,
		published: false,
		pushesElsewhere: false,
		aheadOfBase: 1,
		onBase: false,
		review: null,
	});

	const remote = join(dataDir, "origin.git");
	mkdirSync(remote);
	git(remote, "init", "--bare");
	git(repo, "remote", "add", "origin", remote);
	expect(
		await handleRequest(
			"workspace.push",
			{ workspaceId: workspace.id, branch: workspace.branch },
			CTX,
		),
	).toEqual({
		dirtyFiles: 1,
	});
	const published = await handleRequest(
		"workspace.branchStatus",
		{ workspaceId: workspace.id },
		CTX,
	);
	expect(published).toMatchObject({
		hasOrigin: true,
		provider: null,
		published: true,
		ahead: 0,
		behind: 0,
		aheadOfBase: 1,
		review: null,
	});
});

test("branch status measures the branch a managed workspace's terminal switched to", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "Switched" },
		CTX,
	)) as Workspace;
	const remote = join(dataDir, "switched.git");
	mkdirSync(remote);
	git(remote, "init", "--bare");
	git(repo, "remote", "add", "origin", remote);
	await handleRequest(
		"workspace.push",
		{ workspaceId: workspace.id, branch: workspace.branch },
		CTX,
	);
	git(workspace.worktreePath, "switch", "-c", "feature/terminal");

	const rows = (await handleRequest(
		"workspace.list",
		{ projectId: "p1", includeDiffStats: false },
		CTX,
	)) as Workspace[];
	expect(rows.find((row) => row.id === workspace.id)).toMatchObject({
		branch: "feature/terminal",
	});
	expect(
		await handleRequest("workspace.branchStatus", { workspaceId: workspace.id }, CTX),
	).toMatchObject({ published: false, review: null });
});

test("a workspace on its base branch gets no review lookup and drops a stored foreign review", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "On base" },
		CTX,
	)) as Workspace;
	git(repo, "remote", "add", "origin", "https://github.com/fake-owner/fake-repo.git");
	const bin = join(dataDir, "bin");
	const ghCalls = join(dataDir, "gh-calls");
	mkdirSync(bin);
	writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(ghCalls)}\necho "[]"\n`);
	chmodSync(join(bin, "gh"), 0o755);
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
	onTestFinished(() => {
		process.env.PATH = savedPath;
	});
	git(repo, "switch", "-c", "elsewhere");
	git(workspace.worktreePath, "switch", "main");
	await handleRequest("workspace.list", { projectId: "p1", includeDiffStats: false }, CTX);
	setWorkspaceReview(
		workspace.id,
		{ kind: "pull-request", number: 501, state: "merged", url: "https://example.test/501" },
		"main",
	);

	expect(
		await handleRequest(
			"workspace.branchStatus",
			{ workspaceId: workspace.id, skipFetch: true },
			CTX,
		),
	).toMatchObject({ onBase: true, review: null });
	expect(getWorkspace(workspace.id)).toMatchObject({ branch: "main" });
	expect(getWorkspace(workspace.id).review).toBeUndefined();

	setWorkspaceReview(workspace.id, { kind: "pull-request", number: 501, state: "open" }, "main");
	expect(
		await handleRequest(
			"workspace.openReview",
			{ workspaceId: workspace.id, allowCached: true },
			CTX,
		),
	).toBeNull();
	expect(getWorkspace(workspace.id).review).toBeUndefined();
	expect(existsSync(ghCalls)).toBe(false);
});

test("a CI poll re-reads the review without fetching origin; a focus read still fetches", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "Poll" },
		CTX,
	)) as Workspace;
	const remote = join(dataDir, "poll.git");
	mkdirSync(remote);
	git(remote, "init", "--bare");
	git(repo, "remote", "add", "origin", remote);
	await handleRequest(
		"workspace.push",
		{ workspaceId: workspace.id, branch: workspace.branch },
		CTX,
	);
	const other = join(dataDir, "poll-other");
	git(dataDir, "clone", "--branch", workspace.branch, remote, other);
	git(other, "config", "user.email", "t@thinkrail.test");
	git(other, "config", "user.name", "test");
	writeFileSync(join(other, "teammate.txt"), "teammate\n");
	git(other, "add", "-A");
	git(other, "commit", "-m", "teammate");
	git(other, "push", "origin", workspace.branch);

	expect(
		await handleRequest(
			"workspace.branchStatus",
			{ workspaceId: workspace.id, skipFetch: true },
			CTX,
		),
	).toMatchObject({ published: true, behind: 0 });
	expect(
		await handleRequest("workspace.branchStatus", { workspaceId: workspace.id }, CTX),
	).toMatchObject({ published: true, behind: 1 });
});

test("a split origin measures the branch against where it is pushed, not where it is fetched", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "Split origin" },
		CTX,
	)) as Workspace;
	writeFileSync(join(workspace.worktreePath, "ship.txt"), "ship\n");
	git(workspace.worktreePath, "add", "-A");
	git(workspace.worktreePath, "commit", "-m", "ship");
	const fetchRepo = join(dataDir, "fetch.git");
	const pushRepo = join(dataDir, "push.git");
	for (const bare of [fetchRepo, pushRepo]) {
		mkdirSync(bare);
		git(bare, "init", "--bare");
	}
	git(repo, "remote", "add", "origin", fetchRepo);
	git(repo, "remote", "set-url", "--push", "origin", pushRepo);
	git(repo, "push", fetchRepo, "main");
	await handleRequest(
		"workspace.push",
		{ workspaceId: workspace.id, branch: workspace.branch },
		CTX,
	);

	const other = join(dataDir, "other");
	git(dataDir, "clone", fetchRepo, other);
	git(other, "config", "user.email", "t@thinkrail.test");
	git(other, "config", "user.name", "test");
	git(other, "switch", "-c", workspace.branch);
	writeFileSync(join(other, "unrelated.txt"), "unrelated\n");
	git(other, "add", "-A");
	git(other, "commit", "-m", "unrelated on the fetch side");
	git(other, "push", "origin", workspace.branch);
	git(workspace.worktreePath, "fetch", "origin");
	git(other, "push", "origin", "--delete", workspace.branch);

	expect(
		await handleRequest("workspace.branchStatus", { workspaceId: workspace.id }, CTX),
	).toMatchObject({ published: true, pushesElsewhere: true, ahead: 0, behind: 0 });

	const pushed = join(dataDir, "pushed");
	git(dataDir, "clone", "--branch", workspace.branch, pushRepo, pushed);
	git(pushed, "config", "user.email", "t@thinkrail.test");
	git(pushed, "config", "user.name", "test");
	writeFileSync(join(pushed, "later.txt"), "later\n");
	git(pushed, "add", "-A");
	git(pushed, "commit", "-m", "later on the push side");
	git(pushed, "push", "origin", workspace.branch);

	git(workspace.worktreePath, "fetch", "--prune", "origin");

	expect(
		await handleRequest(
			"workspace.branchStatus",
			{ workspaceId: workspace.id, allowCached: true },
			CTX,
		),
	).toMatchObject({ published: true, ahead: 0, behind: 1 });
});

test("a split origin whose push repository can't be read reports publication as unknown", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "Unreachable push" },
		CTX,
	)) as Workspace;
	const fetchRepo = join(dataDir, "fetch-only.git");
	mkdirSync(fetchRepo);
	git(fetchRepo, "init", "--bare");
	git(repo, "remote", "add", "origin", fetchRepo);
	git(workspace.worktreePath, "push", fetchRepo, `HEAD:refs/heads/${workspace.branch}`);
	git(workspace.worktreePath, "fetch", "origin");
	git(repo, "remote", "set-url", "--push", "origin", join(dataDir, "missing.git"));

	const status = await handleRequest("workspace.branchStatus", { workspaceId: workspace.id }, CTX);
	expect(status).toMatchObject({ hasOrigin: true, pushesElsewhere: true, published: null });
	expect(status).not.toHaveProperty("ahead");
});

test("a pre-v87 client's source-less PR preview keeps the session's plan body", async () => {
	const workspace = (await handleRequest(
		"workspace.create",
		{ projectId: "p1", name: "Legacy preview" },
		CTX,
	)) as Workspace;
	writeFileSync(join(workspace.worktreePath, "ship.txt"), "ship\n");
	git(workspace.worktreePath, "add", "-A");
	git(workspace.worktreePath, "commit", "-m", "ship it");
	const params = { workspaceId: workspace.id, sessionId: "legacy-session" };

	const legacy = (await handleRequest("pr.preview", params, {
		...CTX,
		protocolVersion: BRANCH_STATUS_PROTOCOL_VERSION - 1,
	})) as { body: string };
	expect(legacy.body).toContain("## Committed outside the plan");
	const current = (await handleRequest("pr.preview", params, CTX)) as {
		body: string;
		source: string;
	};
	expect(current).toMatchObject({ source: "commits", body: "- ship it" });
});

test("request diagnostics expose only registered method names", async () => {
	expect(requestMethodDiagnostic("workspace.list")).toBe("workspace.list");
	expect(requestMethodDiagnostic("host.update")).toBe("host.update");
	expect(requestMethodDiagnostic("secret prompt value")).toBe("unknown method");
	expect(requestMethodDiagnostic("toString")).toBe("unknown method");
	await expect(handleRequest("toString", undefined, CTX)).rejects.toThrow("Unknown method");
});

test("host.update invokes only the context-injected parameterless operation", async () => {
	let runs = 0;
	expect(
		await handleRequest(
			"host.update",
			{ command: "private-command", version: "99.0.0" },
			{ clientKey: "test-client", runHostUpdate: () => runs++ },
		),
	).toEqual({ ok: true });
	expect(runs).toBe(1);
	await expect(handleRequest("host.update", {}, CTX)).rejects.toThrow(
		"Host update is unavailable.",
	);
});

test("template reads resolve a project's current checkout and reject ambiguous locations", async () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const templateRoot = dataDir;

	try {
		const globalDir = join(templateRoot, "prompts");
		const projectDir = join(repo, ".designrail", "prompts");
		mkdirSync(globalDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(globalDir, "kickoff.md"), "global body");
		writeFileSync(join(projectDir, "kickoff.md"), "project body");

		const listed = (await handleRequest("template.list", { projectId: "p1" }, CTX)) as {
			templates: TemplateInfo[];
		};
		expect(listed.templates).toContainEqual(
			expect.objectContaining({ name: "kickoff", scope: "project" }),
		);

		const template = (await handleRequest(
			"template.get",
			{ projectId: "p1", name: "kickoff" },
			CTX,
		)) as Template;
		expect(template).toMatchObject({ scope: "project", content: "project body" });

		await expect(
			handleRequest("template.list", { workspaceId: "unused", projectId: "p1" }, CTX),
		).rejects.toThrow("either workspaceId or projectId");
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	}
});

test("base branch previews read committed templates and admitted skills without changing the checkout", async () => {
	const templateDir = join(repo, ".designrail", "prompts");
	const skillDir = join(repo, ".agents", "skills", "branch-reader");
	mkdirSync(templateDir, { recursive: true });
	mkdirSync(skillDir, { recursive: true });
	mkdirSync(join(dataDir, "prompts"));
	writeFileSync(join(dataDir, "prompts", "global-only.md"), "Global body");
	writeFileSync(join(templateDir, "release.md"), "Checkout template");
	git(repo, "add", "-A");
	git(repo, "commit", "-m", "checkout template");
	const checkout = gitText(repo, "rev-parse", "HEAD");
	git(repo, "switch", "-c", "release");
	writeFileSync(
		join(templateDir, "release.md"),
		"---\ndescription: Release template\n---\nRelease body",
	);
	writeFileSync(
		join(skillDir, "SKILL.md"),
		"---\nname: branch-reader\ndescription: Release skill\n---\nPrivate body",
	);
	git(repo, "add", "-A");
	git(repo, "commit", "-m", "branch resources");
	const release = gitText(repo, "rev-parse", "HEAD");
	git(repo, "switch", "main");
	git(repo, "remote", "add", "origin", join(dataDir, "not-a-remote"));
	git(repo, "update-ref", "refs/remotes/origin/release", release);
	git(repo, "update-ref", "refs/heads/origin/release", checkout);
	writeFileSync(join(templateDir, "release.md"), "Uncommitted template");

	const scope = { projectId: "p1", baseRef: "refs/remotes/origin/release" };
	const local = { ...scope, baseRef: "refs/heads/origin/release" };
	expect(await handleRequest("template.get", { ...local, name: "release" }, CTX)).toMatchObject({
		content: "Checkout template",
		filePath: `${checkout}:.designrail/prompts/release.md`,
	});
	const templates = (await handleRequest("template.list", scope, CTX)) as {
		templates: TemplateInfo[];
	};
	expect(templates.templates).toEqual([
		expect.objectContaining({ name: "global-only", scope: "global" }),
		{
			name: "release",
			description: "Release template",
			scope: "project",
			filePath: `${release}:.designrail/prompts/release.md`,
		},
	]);
	const chosen = (await handleRequest(
		"template.get",
		{ ...scope, name: "release" },
		CTX,
	)) as Template;
	expect(chosen).toMatchObject({
		filePath: `${release}:.designrail/prompts/release.md`,
		content: "---\ndescription: Release template\n---\nRelease body",
	});
	expect(
		await handleRequest("template.get", { projectId: "p1", name: "release" }, CTX),
	).toMatchObject({ content: "Uncommitted template" });
	const skills = () => handleRequest("skill.list", scope, CTX) as Promise<SlashCommandInfo[]>;
	expect((await skills()).some(({ name }) => name === "skill:branch-reader")).toBeFalse();
	saveProjects([
		{ id: "p1", name: "repo", path: repo, slug: "repo", lastOpened: 1, resourceTrust: "granted" },
	]);
	expect(await skills()).toContainEqual(
		expect.objectContaining({
			name: "skill:branch-reader",
			description: "Release skill",
			sourceInfo: expect.objectContaining({
				path: `${release}:.agents/skills/branch-reader/SKILL.md`,
				scope: "project",
			}),
		}),
	);
	expect(await handleRequest("skill.list", local, CTX)).not.toContainEqual(
		expect.objectContaining({ name: "skill:branch-reader" }),
	);
	await expect(
		handleRequest("template.list", { ...scope, baseRef: "origin/missing" }, CTX),
	).rejects.toThrow("Base branch is unavailable");
	await expect(handleRequest("skill.list", { ...scope, baseRef: "main~1" }, CTX)).rejects.toThrow(
		"Invalid base branch",
	);
	await expect(handleRequest("template.list", { baseRef: "release" }, CTX)).rejects.toThrow(
		"require projectId",
	);
	expect(gitText(repo, "rev-parse", "HEAD")).toBe(checkout);
	expect(readFileSync(join(templateDir, "release.md"), "utf8")).toBe("Uncommitted template");
});

test.skipIf(process.platform === "win32")(
	"base branch preview omits symlink and oversized resource blobs",
	async () => {
		const templateDir = join(repo, ".designrail", "prompts");
		mkdirSync(templateDir, { recursive: true });
		writeFileSync(join(repo, "not-a-template.md"), "Outside the prompt root");
		symlinkSync("../../not-a-template.md", join(templateDir, "link.md"));
		writeFileSync(join(templateDir, "oversized.md"), Buffer.alloc(1024 * 1024 + 1));
		writeFileSync(join(templateDir, "allowed.md"), "A regular prompt");
		git(repo, "add", "-A");
		git(repo, "commit", "-m", "preview file modes");
		const scope = { projectId: "p1", baseRef: "main" };
		const result = (await handleRequest("template.list", scope, CTX)) as {
			templates: TemplateInfo[];
		};
		expect(result.templates.map((template) => template.name)).toEqual(["allowed"]);
		await expect(
			handleRequest("template.get", { ...scope, name: "link", scope: "project" }, CTX),
		).rejects.toThrow("template not found");
	},
);

test("a background create hands the finished workspace a terminal and the held chat", async () => {
	const cleanup = await setupDefaultModel();
	const removed: WorkspaceCreationRemoved[] = [];
	setWorkspaceCreationPublisher((event) => {
		if (event.kind === "removed") removed.push(event.removed);
	});
	setWorkspaceCreationHandoff(workspaceCreationHandoff);
	try {
		const models = (await handleRequest("model.list", {}, CTX)) as WireModel[];
		const selected = models.find((model) => model.provider === "handler");
		if (!selected) throw new Error("handler test model was not available");
		useSdkTestModel([
			modelResponder(async () => {
				await Bun.sleep(4000);
				return [assistantMessage("done")];
			}),
		]);
		const started = Date.now();
		const creation = (await handleRequest(
			"workspace.startCreate",
			{ projectId: "p1", kickoff: { text: "Start here", model: selected } },
			CTX,
		)) as WorkspaceCreation;
		expect(creation).toMatchObject({ state: "running", kickoff: { text: "Start here" } });
		const workspace = await awaitWorkspaceCreation(creation.id);
		expect(Date.now() - started).toBeLessThan(3_000);

		expect(workspace.initialTerminalPending).toBeUndefined();
		expect(removed).toHaveLength(1);
		expect(removed[0]).toMatchObject({ id: creation.id, workspace: { id: creation.id } });
		expect(removed[0]?.sessionId).toEqual(expect.any(String));
		expect(await handleRequest("workspace.listCreations", {}, CTX)).toEqual([]);
	} finally {
		setWorkspaceCreationHandoff(null);
		setWorkspaceCreationPublisher(null);
		disposeAllSessions();
		cleanup();
	}
});

async function stageFixture(name: string, body: string): Promise<string> {
	const url = new URL(`${CHAT_ATTACHMENTS_ROUTE}${encodeURIComponent(name)}`, "http://localhost");
	const response = await serveChatAttachments(
		new Request(url, {
			method: "PUT",
			headers: { [CHAT_ATTACHMENT_UPLOAD_HEADER.name]: CHAT_ATTACHMENT_UPLOAD_HEADER.value },
			body,
		}),
		url,
	);
	expect(response.status).toBe(200);
	return ((await response.json()) as { attachmentId: string }).attachmentId;
}

test("background workspace creation imports the staged file before the first SDK prompt", async () => {
	const cleanup = await setupDefaultModel();
	const removed: WorkspaceCreationRemoved[] = [];
	setWorkspaceCreationPublisher((event) => {
		if (event.kind === "removed") removed.push(event.removed);
	});
	setWorkspaceCreationHandoff(workspaceCreationHandoff);
	try {
		const models = (await handleRequest("model.list", {}, CTX)) as WireModel[];
		const selected = models.find((model) => model.provider === "handler");
		if (!selected) throw new Error("handler test model was not available");
		const attachmentId = await stageFixture("spec-begin.txt", "workspace-owned fixture");
		const creation = (await handleRequest(
			"workspace.startCreate",
			{
				projectId: "p1",
				kickoff: { text: "Read this", attachmentIds: [attachmentId], model: selected },
			},
			CTX,
		)) as WorkspaceCreation;
		const workspace = await awaitWorkspaceCreation(creation.id);
		const handoff = removed.find((event) => event.id === creation.id);
		if (!handoff?.sessionId) throw new Error("workspace kickoff did not open a session");
		expect(handoff.kickoffError).toBeUndefined();
		const record = readSessionRecord(handoff.sessionId);
		const attachmentPath = `.designrail/context/attachments/${attachmentId}/spec-begin.txt`;
		expect(record?.workspaceId).toBe(workspace.id);
		expect(record?.messages.find((message) => message.role === "user")?.content).toBe(
			`Read this\n\nAttached files:\n- ${attachmentPath}`,
		);
		expect(readFileSync(join(workspace.worktreePath, attachmentPath), "utf8")).toBe(
			"workspace-owned fixture",
		);
		expect(existsSync(join(repo, attachmentPath))).toBe(false);
		expect(existsSync(join(dataDir, "attachment-staging", attachmentId))).toBe(false);
	} finally {
		setWorkspaceCreationHandoff(null);
		setWorkspaceCreationPublisher(null);
		disposeAllSessions();
		cleanup();
	}
});

test("ordinary dismiss releases staging and Edit & retry carries its IDs forward", async () => {
	const attachmentId = await stageFixture("restart.txt", "not yet bound");
	const record = {
		id: "failed-create",
		projectId: "p1",
		name: "Fixture",
		branch: "fixture",
		baseBranch: "main",
		state: "failed" as const,
		phase: "preparing" as const,
		startedAt: Date.now(),
		worktreePath: join(dataDir, "worktrees", "repo", "fixture"),
		managedRoot: join(dataDir, "worktrees"),
		kickoff: { text: "Retry", attachmentIds: [attachmentId] },
	};
	saveWorkspaceCreations([record]);
	const staged = join(dataDir, "attachment-staging", attachmentId);
	expect(
		await handleRequest("workspace.dismissCreation", { id: record.id, keepAttachments: true }, CTX),
	).toEqual({ kickoff: record.kickoff });
	expect(existsSync(staged)).toBe(true);
	saveWorkspaceCreations([record]);
	expect(await handleRequest("workspace.dismissCreation", { id: record.id }, CTX)).toEqual({
		kickoff: { text: "Retry" },
	});
	expect(existsSync(staged)).toBe(false);
});

test("model.default and new session creation share the AppConfig default resolution", async () => {
	const cleanup = await setupDefaultModel();
	try {
		const models = (await handleRequest("model.list", {}, CTX)) as WireModel[];
		const selected = models.find((model) => model.provider === "handler");
		if (!selected) throw new Error("handler test model was not available");
		await handleRequest(
			"settings.update",
			{ config: { defaultModel: selected, defaultEffort: "high" } },
			CTX,
		);
		const resolved = (await handleRequest("model.default", {}, CTX)) as {
			model: WireModel | null;
			thinkingLevel: string;
		};
		expect(resolved).toEqual({ model: selected, thinkingLevel: "off" });

		const workspace = (await handleRequest(
			"workspace.create",
			{ projectId: "p1" },
			CTX,
		)) as Workspace;
		const created = (await handleRequest(
			"session.create",
			{ workspaceId: workspace.id },
			CTX,
		)) as CreateSessionResult;
		expect(created).toMatchObject({ model: selected, thinkingLevel: "off" });
	} finally {
		disposeAllSessions();
		cleanup();
	}
});

test("settings.update merges extension settings per key and rejects a malformed value", async () => {
	await handleRequest(
		"settings.update",
		{ config: { extensionSettings: { "ask-user-question": { richPreviews: false } } } },
		CTX,
	);
	const config = (await handleRequest(
		"settings.update",
		{ config: { extensionSettings: { "ask-user-question": { other: true } } } },
		CTX,
	)) as AppConfig;
	expect(config.extensionSettings["ask-user-question"]).toEqual({
		richPreviews: false,
		other: true,
	});
	await expect(
		handleRequest(
			"settings.update",
			{ config: { extensionSettings: { "ask-user-question": { richPreviews: "no" } } } } as never,
			CTX,
		),
	).rejects.toThrow("extensionSettings must map extension names to boolean settings");
});

test("settings.update keeps the terminal size through an older client's font saves", async () => {
	const current = { ...CTX, protocolVersion: TERMINAL_FONT_SIZE_PROTOCOL_VERSION };
	const older = { ...CTX, protocolVersion: TERMINAL_FONT_SIZE_PROTOCOL_VERSION - 1 };
	await handleRequest("settings.update", { config: { terminalFontSize: 18 } }, current);
	const config = (await handleRequest(
		"settings.update",
		{ config: { codeFontSize: 16, codeLigatures: true } },
		older,
	)) as AppConfig;
	expect(config).toMatchObject({ codeFontSize: 16, terminalFontSize: 18, codeLigatures: true });
	await expect(
		handleRequest("settings.update", { config: { terminalFontSize: 30 } }, current),
	).rejects.toThrow("terminalFontSize must be a whole number from 10 to 24, or null");
	const cleared = (await handleRequest(
		"settings.update",
		{ config: { terminalFontSize: null } },
		current,
	)) as AppConfig;
	expect(cleared).toMatchObject({ codeFontSize: 16, terminalFontSize: null });
});

test("extension.list reflects disabledExtensions written through settings.update", async () => {
	expect(await handleRequest("extension.list", {}, CTX)).toEqual([
		{
			name: "visualize",
			title: "Visualize",
			description: expect.any(String),
			enabled: true,
			tools: ["visualize"],
			hasChildExtensions: false,
		},
		{
			name: "ask-user-question",
			title: "Ask user question",
			description: expect.any(String),
			enabled: true,
			tools: ["ask_user_question"],
			hasChildExtensions: false,
			settings: [{ key: "richPreviews", default: true }],
		},
		{
			name: "web-access",
			title: "Web access",
			description: expect.any(String),
			enabled: true,
			tools: ["web_search", "web_fetch"],
			hasChildExtensions: true,
		},
	]);
	await handleRequest(
		"settings.update",
		{ config: { disabledExtensions: ["visualize", "web-access", "retired"] } },
		CTX,
	);
	expect(await handleRequest("extension.list", {}, CTX)).toMatchObject([
		{ name: "visualize", enabled: false },
		{ name: "ask-user-question", enabled: true },
		{ name: "web-access", enabled: false },
	]);
	await handleRequest("settings.update", { config: { disabledExtensions: [] } }, CTX);
	expect(await handleRequest("extension.list", {}, CTX)).toMatchObject([
		{ name: "visualize", enabled: true },
		{ name: "ask-user-question", enabled: true },
		{ name: "web-access", enabled: true },
	]);
});

test("workspace.rename locks the display name without changing Git or the worktree path", async () => {
	const created = (await handleRequest("workspace.create", { projectId: "p1" }, CTX)) as Workspace;

	const renamed = (await handleRequest(
		"workspace.rename",
		{ id: created.id, name: "Manual Workspace Name" },
		CTX,
	)) as Workspace;

	expect(renamed).toMatchObject({
		id: created.id,
		name: "Manual Workspace Name",
		branch: created.branch,
		renamed: true,
		worktreePath: created.worktreePath,
	});
	expect(gitText(created.worktreePath, "symbolic-ref", "--short", "HEAD")).toBe(created.branch);
	const listed = (await handleRequest("workspace.list", { projectId: "p1" }, CTX)) as Workspace[];
	expect(listed.find((workspace) => workspace.id === created.id)).toMatchObject(renamed);
});

test("session.rename persists a bounded title into a closed application transcript", async () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(dataDir, "rename-agent");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const rows = (await handleRequest("workspace.list", { projectId: "p1" }, CTX)) as Workspace[];
		const workspace = rows[0];
		if (!workspace) throw new Error("expected a workspace");
		const fixture = writeFixtureSession(sessionDirFor(dataDir), {
			cwd: workspace.worktreePath,
			workspaceId: workspace.id,
			name: "Before rename",
			messages: [{ role: "user", text: "hello", timestamp: Date.now() }],
		});

		expect(
			await handleRequest(
				"session.rename",
				{ workspaceId: workspace.id, sessionId: fixture.id, title: "  After\r\nrename  " },
				CTX,
			),
		).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(fixture.path, "utf8")).title).toBe("After rename");
		await expect(
			handleRequest(
				"session.rename",
				{ workspaceId: workspace.id, sessionId: fixture.id, title: " \n " },
				CTX,
			),
		).rejects.toThrow("Invalid session title");
		await expect(
			handleRequest(
				"session.rename",
				{ workspaceId: workspace.id, sessionId: fixture.id, title: "x".repeat(81) },
				CTX,
			),
		).rejects.toThrow("Invalid session title");
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	}
});

test("workspace.watchReady waits for startup once, then reports an already-ready watcher", async () => {
	const rows = (await handleRequest("workspace.list", { projectId: "p1" }, CTX)) as Workspace[];
	const workspace = rows[0];
	if (!workspace) throw new Error("expected a workspace");

	const first = (await handleRequest(
		"workspace.watchReady",
		{ workspaceId: workspace.id },
		CTX,
	)) as WorkspaceWatchReadyResult;
	expect(first).toEqual({ startupNudge: true });
	const second = (await handleRequest(
		"workspace.watchReady",
		{ workspaceId: workspace.id },
		CTX,
	)) as WorkspaceWatchReadyResult;
	expect(second).toEqual({ startupNudge: false });
});

test("a review send that names its chat lands every file's drafts there as one package", async () => {
	const cleanup = await setupDefaultModel();
	try {
		const rows = (await handleRequest("workspace.list", { projectId: "p1" }, CTX)) as Workspace[];
		const workspace = rows[0];
		if (!workspace) throw new Error("expected a workspace");
		writeFileSync(join(repo, "NOTES.md"), "notes\n");
		const chat = (await handleRequest(
			"session.create",
			{ workspaceId: workspace.id },
			CTX,
		)) as CreateSessionResult;
		const draft = (path: string) =>
			addComment({
				workspaceId: workspace.id,
				kind: "inline",
				anchor: {
					path,
					side: "worktree",
					contentHash: "",
					selectors: [{ kind: "lineRange", startLine: 1, endLine: 1 }],
				},
				body: `about ${path}`,
			});
		const ids = [(await draft("README.md")).id, (await draft("NOTES.md")).id];

		await expect(
			handleRequest(
				"review.sendBatch",
				{ workspaceId: workspace.id, sessionId: "missing-review-chat" },
				CTX,
			),
		).rejects.toThrow("selected chat is unavailable");
		expect(
			(await getReviewSnapshot(workspace.id)).comments
				.filter((comment) => ids.includes(comment.id))
				.map((comment) => comment.status),
		).toEqual(["draft", "draft"]);

		const sent = (await handleRequest(
			"review.sendBatch",
			{ workspaceId: workspace.id, sessionId: chat.sessionId },
			CTX,
		)) as { sessions: { sessionId: string }[] };

		expect(sent.sessions.map((session) => session.sessionId)).toEqual([chat.sessionId]);
		const comments = (await getReviewSnapshot(workspace.id)).comments.filter((comment) =>
			ids.includes(comment.id),
		);
		expect(comments.map((comment) => [comment.status, comment.sessionId])).toEqual([
			["sent", chat.sessionId],
			["sent", chat.sessionId],
		]);
	} finally {
		disposeAllSessions();
		cleanup();
	}
});

test("a path resolved into a Default it had to ensure gets the Default's first terminal", async () => {
	const match = (await handleRequest(
		"workspace.resolvePath",
		{ path: join(repo, "README.md") },
		CTX,
	)) as WorkspacePathMatch;
	expect(match).toMatchObject({ projectId: "p1", relativePath: "README.md" });
	expect(getWorkspace(match.workspaceId)).toMatchObject({ kind: "default" });
	expect(getWorkspace(match.workspaceId).initialTerminalPending).toBeUndefined();
	expect(listTerminals(match.workspaceId)).toEqual([
		{ tabKey: INITIAL_TERMINAL_TAB_KEY, title: "Terminal 1" },
	]);
});

test("malformed workspace path requests cannot ensure a Default or provision a terminal", async () => {
	for (const path of [
		null,
		7,
		{},
		"relative.txt",
		`${repo}/../escape.txt`,
		`${repo}/.GIT/config`,
	]) {
		expect(await handleRequest("workspace.resolvePath", { path }, CTX)).toBeNull();
	}
	expect(listWorkspaceRecords("p1")).toEqual([]);
});

test("workspace mutation handlers reject the Default before any side effect", async () => {
	const rows = (await handleRequest("workspace.list", { projectId: "p1" }, CTX)) as Workspace[];
	const def = rows[0];
	if (def?.kind !== "default")
		throw new Error("expected the ensured Default workspace pinned first");

	await expect(handleRequest("workspace.remove", { id: def.id }, CTX)).rejects.toThrow(
		"The Default workspace cannot be removed",
	);
	await expect(
		handleRequest("workspace.rename", { id: def.id, name: "Not Default" }, CTX),
	).rejects.toThrow("The Default workspace cannot be renamed");

	const after = (await handleRequest("workspace.list", { projectId: "p1" }, CTX)) as Workspace[];
	expect(after.filter((w) => w.kind === "default")).toHaveLength(1);
	expect(after[0]?.id).toBe(def.id);
});

test("user file mutations keep the artifact index honest", async () => {
	const context = join(repo, ".designrail", "context");
	mkdirSync(join(context, "mockups"), { recursive: true });
	writeFileSync(join(context, "a.md"), "a");
	writeFileSync(join(context, "b.md"), "b");
	writeFileSync(join(context, "c.md"), "c");
	writeFileSync(
		join(dataDir, "workspaces.json"),
		JSON.stringify([{ id: "wa", projectId: "p1", name: "a", worktreePath: repo, createdAt: 1 }]),
	);
	setTrashImplementationForTests(async (input) => {
		if (typeof input !== "string") throw new Error("expected one path");
		reconcileArtifacts("wa");
		rmSync(input, { recursive: true });
	});
	const list = async () =>
		(
			(await handleRequest(
				"artifacts.list",
				{ workspaceId: "wa" },
				CTX,
			)) as WorkspaceArtifactsSnapshot
		).artifacts
			.map((artifact) => `${artifact.state} ${artifact.path}`)
			.sort();
	expect(await list()).toEqual([
		"live .designrail/context/a.md",
		"live .designrail/context/b.md",
		"live .designrail/context/c.md",
	]);

	await handleRequest("fs.delete", { workspaceId: "wa", path: ".designrail/context/a.md" }, CTX);
	expect(
		await handleRequest(
			"fs.rename",
			{ workspaceId: "wa", path: ".designrail/context/b.md", name: "renamed.md" },
			CTX,
		),
	).toEqual({ path: ".designrail/context/renamed.md" });
	expect(
		await handleRequest(
			"fs.move",
			{
				sourceWorkspaceId: "wa",
				sourcePath: ".designrail/context/c.md",
				destinationWorkspaceId: "wa",
				destinationDirectory: ".",
			},
			CTX,
		),
	).toEqual({ path: "c.md" });
	expect(await list()).toEqual(["live .designrail/context/renamed.md"]);

	rmSync(join(context, "renamed.md"));
	expect(await list()).toEqual(["deleted .designrail/context/renamed.md"]);
	await handleRequest(
		"artifacts.restore",
		{ workspaceId: "wa", path: ".designrail/context/renamed.md" },
		CTX,
	);
	expect(readFileSync(join(context, "renamed.md"), "utf8")).toBe("b");
	rmSync(join(context, "renamed.md"));
	await list();
	await handleRequest(
		"artifacts.discard",
		{ workspaceId: "wa", path: ".designrail/context/renamed.md" },
		CTX,
	);
	expect(await list()).toEqual([]);
});

test("a paste into the artifacts folder seeds it first when it does not exist yet", async () => {
	writeFileSync(join(repo, "notes.md"), "notes\n");
	writeFileSync(join(repo, "todo.md"), "todo\n");
	writeFileSync(
		join(dataDir, "workspaces.json"),
		JSON.stringify([{ id: "wa", projectId: "p1", name: "a", worktreePath: repo, createdAt: 1 }]),
	);
	expect(existsSync(join(repo, ".designrail"))).toBe(false);
	expect(
		await handleRequest(
			"fs.copy",
			{
				sourceWorkspaceId: "wa",
				sourcePath: "notes.md",
				destinationWorkspaceId: "wa",
				destinationDirectory: ".designrail/context",
			},
			CTX,
		),
	).toEqual({ path: ".designrail/context/notes.md" });
	expect(readFileSync(join(repo, ".designrail", "context", ".gitignore"), "utf8")).toBe("*\n");
	rmSync(join(repo, ".designrail"), { recursive: true });
	expect(
		await handleRequest(
			"fs.move",
			{
				sourceWorkspaceId: "wa",
				sourcePath: "todo.md",
				destinationWorkspaceId: "wa",
				destinationDirectory: ".designrail/context",
			},
			CTX,
		),
	).toEqual({ path: ".designrail/context/todo.md" });
	expect(readFileSync(join(repo, ".designrail", "context", ".gitignore"), "utf8")).toBe("*\n");
	expect(gitText(repo, "status", "--porcelain", "--untracked-files=all")).not.toContain(
		".designrail",
	);
});

test("malformed artifact and move requests fail before any filesystem mutation", async () => {
	writeFileSync(join(repo, "safe.md"), "safe");
	writeFileSync(
		join(dataDir, "workspaces.json"),
		JSON.stringify([{ id: "w", projectId: "p1", name: "W", worktreePath: repo }]),
	);
	for (const [method, params] of [
		["fs.rename", { workspaceId: "w", path: "safe.md", name: 123 }],
		[
			"fs.move",
			{
				sourceWorkspaceId: "w",
				sourcePath: "safe.md",
				destinationWorkspaceId: [],
				destinationDirectory: ".",
			},
		],
		["artifacts.list", { workspaceId: null }],
		["artifacts.restore", { workspaceId: "w", path: {} }],
		["artifacts.discard", { workspaceId: "w", path: [] }],
	] as const)
		await expect(handleRequest(method, params, CTX)).rejects.toThrow();
	expect(readFileSync(join(repo, "safe.md"), "utf8")).toBe("safe");
});

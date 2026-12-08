import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTrashImplementationForTests } from "../trash";
import {
	artifactsStoreRoot,
	discardArtifact,
	isArtifactPath,
	isSameFile,
	listArtifacts,
	noteArtifactPathsChanged,
	observeArtifactSessionEvent,
	publishArtifactFiles,
	reconcileArtifacts,
	removeWorkspaceArtifacts,
	resetArtifactsForTests,
	restoreArtifact,
	setArtifactsPublisher,
	setCopyLimitsForTests,
	touchesArtifacts,
	withUserRemoval,
} from "./artifacts";
import { collapseIgnoredEntries } from "./outputs";

const CONTEXT = ".designrail/context";
const savedDataDir = process.env.THINKRAIL_DATA_DIR;
let dataDir: string;
let root: string;
let trashed: string[];
let published: string[];

function write(rel: string, content: string): void {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content);
}

function git(...args: string[]): void {
	const run = Bun.spawnSync(["git", "-C", root, ...args], { stderr: "pipe" });
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
}

function workspaces(...records: object[]): void {
	writeFileSync(join(dataDir, "workspaces.json"), JSON.stringify(records));
}

beforeEach(() => {
	dataDir = realpathSync(mkdtempSync(join(tmpdir(), "trpi-artifacts-")));
	process.env.THINKRAIL_DATA_DIR = dataDir;
	root = join(dataDir, "worktree");
	mkdirSync(join(root, CONTEXT), { recursive: true });
	writeFileSync(join(root, CONTEXT, ".gitignore"), "*\n");
	writeFileSync(
		join(dataDir, "projects.json"),
		JSON.stringify([{ id: "p1", path: root, name: "Project", lastOpened: 1 }]),
	);
	workspaces({ id: "w1", projectId: "p1", name: "w1", worktreePath: root, createdAt: 1 });
	trashed = [];
	published = [];
	setTrashImplementationForTests(async (input) => {
		if (typeof input !== "string") throw new Error("expected one path");
		trashed.push(basename(input));
		rmSync(input, { recursive: true });
	});
	resetArtifactsForTests();
	setArtifactsPublisher((id) => published.push(id));
});

afterEach(() => {
	mock.restore();
	setCopyLimitsForTests(null);
	resetArtifactsForTests();
	setTrashImplementationForTests(undefined);
	rmSync(dataDir, { recursive: true, force: true });
	if (savedDataDir === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = savedDataDir;
});

test("classifies artifact paths: the scaffold and the TODO state are not artifacts", () => {
	expect(isArtifactPath(`${CONTEXT}/TASK-x.md`)).toBe(true);
	expect(isArtifactPath(`${CONTEXT}/mockups/a.html`)).toBe(true);
	expect(isArtifactPath(`${CONTEXT}/.gitignore`)).toBe(false);
	expect(isArtifactPath(`${CONTEXT}/todos/s1.json`)).toBe(false);
	expect(isArtifactPath("src/index.ts")).toBe(false);
	expect(touchesArtifacts(".designrail")).toBe(true);
	expect(touchesArtifacts(CONTEXT)).toBe(true);
	expect(touchesArtifacts("src")).toBe(false);
});

test("lists context files newest first and skips the TODO state", async () => {
	write(`${CONTEXT}/todos/s1.json`, "{}");
	write(`${CONTEXT}/old.md`, "old");
	await Bun.sleep(5);
	write(`${CONTEXT}/mockups/new.html`, "<h1>new</h1>");
	const snapshot = await listArtifacts("w1");
	expect(snapshot.dir).toBe(CONTEXT);
	expect(snapshot.artifacts.map((a) => a.path)).toEqual([
		`${CONTEXT}/mockups/new.html`,
		`${CONTEXT}/old.md`,
	]);
	expect(snapshot.artifacts[0]).toMatchObject({ state: "live", size: 12 });
	expect(snapshot.artifacts[0]?.sessionId).toBeUndefined();
	expect(published).toEqual(["w1"]);
});

test("a write tool names its writer even while other chats run", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s2", {
		type: "tool_execution_start",
		toolCallId: "call-1",
		toolName: "apply_patch",
		args: { path: `${CONTEXT}/report.md` },
	});
	write(`${CONTEXT}/report.md`, "report");
	write(`${CONTEXT}/from-bash.txt`, "bash");
	await observeArtifactSessionEvent("w1", "s2", {
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "apply_patch",
	});
	const byPath = new Map((await listArtifacts("w1")).artifacts.map((a) => [a.path, a]));
	expect(byPath.get(`${CONTEXT}/report.md`)?.sessionId).toBe("s2");
	expect(byPath.get(`${CONTEXT}/from-bash.txt`)?.sessionId).toBeUndefined();
});

test("a file made while exactly one chat runs belongs to that chat", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write(`${CONTEXT}/shot.png`, "png");
	await observeArtifactSessionEvent("w1", "s1", {
		type: "tool_execution_end",
		toolCallId: "call-2",
		toolName: "bash",
	});
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	write(`${CONTEXT}/later.md`, "by the user");
	const byPath = new Map((await listArtifacts("w1")).artifacts.map((a) => [a.path, a]));
	expect(byPath.get(`${CONTEXT}/shot.png`)?.sessionId).toBe("s1");
	expect(byPath.get(`${CONTEXT}/later.md`)?.sessionId).toBeUndefined();
});

test("a file deleted behind the user's back stays restorable with its last content", async () => {
	write(`${CONTEXT}/TASK-a.md`, "v1");
	reconcileArtifacts("w1");
	writeFileSync(join(root, CONTEXT, "TASK-a.md"), "v2");
	rmSync(join(root, CONTEXT, "TASK-a.md"));
	const [row] = (await listArtifacts("w1")).artifacts;
	expect(row).toMatchObject({ path: `${CONTEXT}/TASK-a.md`, state: "deleted" });
	restoreArtifact("w1", `${CONTEXT}/TASK-a.md`);
	expect(readFileSync(join(root, CONTEXT, "TASK-a.md"), "utf8")).toBe("v2");
	expect((await listArtifacts("w1")).artifacts[0]?.state).toBe("live");
});

test("restoring refuses a path the agent already wrote again", async () => {
	write(`${CONTEXT}/a.md`, "v1");
	reconcileArtifacts("w1");
	rmSync(join(root, CONTEXT, "a.md"));
	reconcileArtifacts("w1");
	write(`${CONTEXT}/a.md`, "fresh");
	expect(() => restoreArtifact("w1", `${CONTEXT}/a.md`)).toThrow();
	const [row] = (await listArtifacts("w1")).artifacts;
	expect(row?.state).toBe("live");
});

test("a removal the user asked for drops the row and its kept copy", async () => {
	write(`${CONTEXT}/a.md`, "a");
	reconcileArtifacts("w1");
	await withUserRemoval("w1", `${CONTEXT}/a.md`, async () => {
		rmSync(join(root, CONTEXT, "a.md"));
	});
	expect((await listArtifacts("w1")).artifacts).toEqual([]);
	expect(readdirSync(join(artifactsStoreRoot(), "w1", "kept"))).toEqual([]);
});

test("a failed user removal leaves no mark behind", async () => {
	write(`${CONTEXT}/a.md`, "a");
	reconcileArtifacts("w1");
	await expect(
		withUserRemoval("w1", `${CONTEXT}/a.md`, async () => {
			throw new Error("trash failed");
		}),
	).rejects.toThrow("trash failed");
	rmSync(join(root, CONTEXT, "a.md"));
	expect((await listArtifacts("w1")).artifacts[0]?.state).toBe("deleted");
});

test("a moved file keeps its row instead of reading as deleted", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write(`${CONTEXT}/draft.md`, "draft");
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	const before = (await listArtifacts("w1")).artifacts[0];
	mkdirSync(join(root, CONTEXT, "done"));
	renameSync(join(root, CONTEXT, "draft.md"), join(root, CONTEXT, "done", "final.md"));
	const after = (await listArtifacts("w1")).artifacts;
	expect(after).toHaveLength(1);
	expect(after[0]).toMatchObject({
		path: `${CONTEXT}/done/final.md`,
		state: "live",
		sessionId: "s1",
		firstSeenAt: before?.firstSeenAt,
	});
});

test("deleting a kept copy sends it to the trash under its own name", async () => {
	write(`${CONTEXT}/mockups/a.html`, "a");
	reconcileArtifacts("w1");
	rmSync(join(root, CONTEXT, "mockups", "a.html"));
	reconcileArtifacts("w1");
	await discardArtifact("w1", `${CONTEXT}/mockups/a.html`);
	expect(trashed).toEqual(["a.html"]);
	expect((await listArtifacts("w1")).artifacts).toEqual([]);
	await expect(discardArtifact("w1", `${CONTEXT}/mockups/a.html`)).rejects.toThrow();
});

test("the index survives a host restart", async () => {
	write(`${CONTEXT}/a.md`, "a");
	reconcileArtifacts("w1");
	rmSync(join(root, CONTEXT, "a.md"));
	reconcileArtifacts("w1");
	resetArtifactsForTests();
	const [row] = (await listArtifacts("w1")).artifacts;
	expect(row?.state).toBe("deleted");
	restoreArtifact("w1", `${CONTEXT}/a.md`);
	expect(readFileSync(join(root, CONTEXT, "a.md"), "utf8")).toBe("a");
});

test("removing the workspace removes its store", async () => {
	write(`${CONTEXT}/a.md`, "a");
	reconcileArtifacts("w1");
	expect(existsSync(join(artifactsStoreRoot(), "w1"))).toBe(true);
	removeWorkspaceArtifacts("w1");
	expect(existsSync(join(artifactsStoreRoot(), "w1"))).toBe(false);
});

test("ignored outputs of a run are folder rows without dependencies or caches", async () => {
	git("init", "-q");
	writeFileSync(join(root, ".gitignore"), "dist/\nnode_modules/\nold/\n.cache/\n");
	write("old/stale.txt", "from before");
	const hourAgo = new Date(Date.now() - 3_600_000);
	utimesSync(join(root, "old", "stale.txt"), hourAgo, hourAgo);
	utimesSync(join(root, "old"), hourAgo, hourAgo);
	await listArtifacts("w1");
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	await Bun.sleep(5);
	write("dist/a.js", "a");
	write("dist/assets/b.css", "b");
	write("node_modules/x/index.js", "x");
	write(".cache/y", "y");
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	const { outputs } = await listArtifacts("w1");
	expect(outputs).toEqual([
		{
			path: "dist",
			kind: "dir",
			files: 2,
			filesTruncated: false,
			changedAt: expect.any(Number),
			sessionId: "s1",
		},
	]);
	rmSync(join(root, "dist"), { recursive: true });
	expect((await listArtifacts("w1")).outputs).toEqual([]);
});

test("a chat without a project has no ignored section", async () => {
	workspaces({
		id: "w1",
		projectId: "p1",
		name: "w1",
		worktreePath: root,
		createdAt: 1,
		kind: "chat",
	});
	expect((await listArtifacts("w1")).outputs).toBeNull();
});

test("ignored entries collapse under a listed folder and skip dependency folders", () => {
	expect([
		...collapseIgnoredEntries([
			".husky/_/",
			".husky/_/pre-commit",
			"docs/notes.md",
			"packages/a/node_modules/",
			".designrail/context/a.md",
			"coverage/",
		]),
	]).toEqual([
		[".husky/_", "dir"],
		["coverage", "dir"],
		["docs/notes.md", "file"],
	]);
});

function linksUnsupported(): void {
	spyOn(fs, "linkSync").mockImplementation(() => {
		throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
	});
}

test("an inode is a rename only while a hard link holds it, otherwise size and time must match too", () => {
	const file = { dev: "1", ino: "7", size: 10, mtimeMs: 100 };
	expect(isSameFile({ ...file, kept: "k" }, { ...file, size: 99 })).toBe(true);
	expect(isSameFile({ ...file, kept: "k", keptCopy: true }, { ...file, size: 99 })).toBe(false);
	expect(isSameFile({ ...file, kept: "k", keptCopy: true }, file)).toBe(true);
	expect(isSameFile({ ...file }, { ...file, mtimeMs: 200 })).toBe(false);
	expect(isSameFile({ ...file, kept: "k" }, { ...file, ino: "8" })).toBe(false);
});

test("the scan skips dependency folders and delete claims inside the artifacts folder", async () => {
	write(`${CONTEXT}/app/index.html`, "<h1>app</h1>");
	write(`${CONTEXT}/app/node_modules/pkg/index.js`, "x");
	write(`${CONTEXT}/.thinkrail-delete-123/trashing.md`, "x");
	expect((await listArtifacts("w1")).artifacts.map((a) => a.path)).toEqual([
		`${CONTEXT}/app/index.html`,
	]);
});

test("an artifacts folder replaced by a link is never walked and marks nothing deleted", async () => {
	write(`${CONTEXT}/a.md`, "a");
	reconcileArtifacts("w1");
	const outside = join(dataDir, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "secret.md"), "secret");
	rmSync(join(root, CONTEXT), { recursive: true });
	symlinkSync(outside, join(root, CONTEXT));
	expect((await listArtifacts("w1")).artifacts).toEqual([
		expect.objectContaining({ path: `${CONTEXT}/a.md`, state: "live" }),
	]);
});

test("restoring a file the agent moved into the project copies it instead of sharing its inode", async () => {
	write(`${CONTEXT}/TASK-x.md`, "design");
	reconcileArtifacts("w1");
	mkdirSync(join(root, "docs"));
	renameSync(join(root, CONTEXT, "TASK-x.md"), join(root, "docs", "SPEC.md"));
	expect((await listArtifacts("w1")).artifacts[0]?.state).toBe("deleted");
	restoreArtifact("w1", `${CONTEXT}/TASK-x.md`);
	const restored = join(root, CONTEXT, "TASK-x.md");
	expect(lstatSync(restored).ino).not.toBe(lstatSync(join(root, "docs", "SPEC.md")).ino);
	writeFileSync(restored, "changed");
	expect(readFileSync(join(root, "docs", "SPEC.md"), "utf8")).toBe("design");
	rmSync(restored);
	expect((await listArtifacts("w1")).artifacts[0]?.state).toBe("deleted");
	restoreArtifact("w1", `${CONTEXT}/TASK-x.md`);
	expect(readFileSync(restored, "utf8")).toBe("changed");
});

test("a path the agent writes again while its kept copy goes to the trash keeps its new row", async () => {
	write(`${CONTEXT}/a.md`, "old");
	reconcileArtifacts("w1");
	rmSync(join(root, CONTEXT, "a.md"));
	reconcileArtifacts("w1");
	setTrashImplementationForTests(async (input) => {
		if (typeof input !== "string") throw new Error("expected one path");
		rmSync(input, { recursive: true });
		write(`${CONTEXT}/a.md`, "new");
		reconcileArtifacts("w1");
	});
	await discardArtifact("w1", `${CONTEXT}/a.md`);
	expect((await listArtifacts("w1")).artifacts).toEqual([
		expect.objectContaining({ path: `${CONTEXT}/a.md`, state: "live", size: 3 }),
	]);
});

test("with copies instead of links, a restore keeps the artifact's chat", async () => {
	linksUnsupported();
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write(`${CONTEXT}/a.md`, "a");
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	rmSync(join(root, CONTEXT, "a.md"));
	expect((await listArtifacts("w1")).artifacts[0]).toMatchObject({
		state: "deleted",
		sessionId: "s1",
	});
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_start" });
	restoreArtifact("w1", `${CONTEXT}/a.md`);
	expect((await listArtifacts("w1")).artifacts[0]).toMatchObject({
		state: "live",
		sessionId: "s1",
	});
	expect(readFileSync(join(root, CONTEXT, "a.md"), "utf8")).toBe("a");
});

test("an apply_patch path names its writer", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s2", {
		type: "tool_execution_start",
		toolCallId: "call-1",
		toolName: "apply_patch",
		args: { path: `${CONTEXT}/x.md` },
	});
	write(`${CONTEXT}/x.md`, "x");
	await observeArtifactSessionEvent("w1", "s2", {
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "apply_patch",
	});
	expect((await listArtifacts("w1")).artifacts[0]?.sessionId).toBe("s2");
});

test("a writer hint ends with its tool call, so a failed edit never names a later writer", async () => {
	await observeArtifactSessionEvent("w1", "a", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "b", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "a", {
		type: "tool_execution_start",
		toolCallId: "edit-1",
		toolName: "apply_patch",
		args: { path: `${CONTEXT}/later.md` },
	});
	await observeArtifactSessionEvent("w1", "a", {
		type: "tool_execution_end",
		toolCallId: "edit-1",
		toolName: "apply_patch",
	});
	write(`${CONTEXT}/later.md`, "from b's shell");
	await observeArtifactSessionEvent("w1", "b", {
		type: "tool_execution_end",
		toolCallId: "bash-1",
		toolName: "bash",
	});
	expect((await listArtifacts("w1")).artifacts[0]).toMatchObject({ path: `${CONTEXT}/later.md` });
	expect((await listArtifacts("w1")).artifacts[0]?.sessionId).toBeUndefined();
});

test("restoring after the whole artifacts folder was cleaned recreates its self-ignoring .gitignore", async () => {
	write(`${CONTEXT}/report.md`, "report");
	reconcileArtifacts("w1");
	rmSync(join(root, ".designrail"), { recursive: true });
	expect((await listArtifacts("w1")).artifacts[0]?.state).toBe("deleted");
	restoreArtifact("w1", `${CONTEXT}/report.md`);
	expect(readFileSync(join(root, CONTEXT, ".gitignore"), "utf8")).toBe("*\n");
	expect(readFileSync(join(root, CONTEXT, "report.md"), "utf8")).toBe("report");
});

async function recordDistOutput(): Promise<void> {
	git("init", "-q");
	writeFileSync(join(root, ".gitignore"), "dist/\n");
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write("dist/a.js", "a");
	expect((await listArtifacts("w1")).outputs).toEqual([]);
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
}

async function publishedAtLeast(count: number): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (published.length < count) {
		if (Date.now() > deadline)
			throw new Error(`expected ${count} publishes, saw ${published.length}`);
		await Bun.sleep(10);
	}
}

test("a run's ignored outputs are found when it settles, and a listing never walks them", async () => {
	await recordDistOutput();
	expect((await listArtifacts("w1")).outputs).toEqual([
		expect.objectContaining({ path: "dist", files: 1, sessionId: "s1" }),
	]);
	write("dist/b.js", "b");
	expect((await listArtifacts("w1")).outputs?.[0]?.files).toBe(1);
});

test("a user change inside a recorded output recounts it and nudges clients", async () => {
	await recordDistOutput();
	write("dist/b.js", "b");
	const before = published.length;
	noteArtifactPathsChanged("w1", ["dist/b.js"], false);
	await publishedAtLeast(before + 1);
	expect((await listArtifacts("w1")).outputs?.[0]?.files).toBe(2);
});

test("deleting a recorded output drops its row and nudges clients", async () => {
	await recordDistOutput();
	rmSync(join(root, "dist"), { recursive: true });
	const before = published.length;
	noteArtifactPathsChanged("w1", ["dist"], false);
	await publishedAtLeast(before + 1);
	expect((await listArtifacts("w1")).outputs).toEqual([]);
});

test("a change elsewhere neither recounts outputs nor nudges", async () => {
	await recordDistOutput();
	const before = published.length;
	noteArtifactPathsChanged("w1", ["src/index.ts"], false);
	await Bun.sleep(50);
	expect(published.length).toBe(before);
});

test("a kept copy that cannot be removed is left behind without failing the user's delete or the teardown", async () => {
	write(`${CONTEXT}/report.csv`, "a,b");
	reconcileArtifacts("w1");
	const realRm = fs.rmSync;
	spyOn(fs, "rmSync").mockImplementation(((path: fs.PathLike, options?: fs.RmOptions) => {
		if (String(path).startsWith(artifactsStoreRoot()))
			throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
		return realRm(path, options);
	}) as typeof fs.rmSync);
	await withUserRemoval("w1", `${CONTEXT}/report.csv`, async () => {
		realRm(join(root, CONTEXT, "report.csv"));
	});
	expect((await listArtifacts("w1")).artifacts).toEqual([]);
	expect(() => removeWorkspaceArtifacts("w1")).not.toThrow();
});

test("build folders inside the artifacts folder are not artifacts", async () => {
	write(`${CONTEXT}/app/src/main.ts`, "main");
	for (const dir of ["dist", "build", "out", ".next", "target", "coverage"])
		write(`${CONTEXT}/app/${dir}/index-abc.js`, "built");
	expect((await listArtifacts("w1")).artifacts.map((a) => a.path)).toEqual([
		`${CONTEXT}/app/src/main.ts`,
	]);
});

test("copies on another disk stop at the workspace's limit: later files are listed but not kept", async () => {
	linksUnsupported();
	setCopyLimitsForTests({ perFile: 100, perWorkspace: 10 });
	write(`${CONTEXT}/a.md`, "aaaaaa");
	reconcileArtifacts("w1");
	await Bun.sleep(5);
	write(`${CONTEXT}/b.md`, "bbbbbb");
	reconcileArtifacts("w1");
	expect((await listArtifacts("w1")).artifacts.map((a) => a.path).sort()).toEqual([
		`${CONTEXT}/a.md`,
		`${CONTEXT}/b.md`,
	]);
	rmSync(join(root, CONTEXT, "a.md"));
	rmSync(join(root, CONTEXT, "b.md"));
	expect((await listArtifacts("w1")).artifacts).toEqual([
		expect.objectContaining({ path: `${CONTEXT}/a.md`, state: "deleted" }),
	]);
});

test("a user removal through a linked folder is still the user's, and removing the link itself is not a removal", async () => {
	write(`${CONTEXT}/report.md`, "report");
	write(`${CONTEXT}/keep.md`, "keep");
	reconcileArtifacts("w1");
	symlinkSync(join(root, CONTEXT), join(root, "artifacts-alias"));
	await withUserRemoval("w1", "artifacts-alias/report.md", async () => {
		rmSync(join(root, "artifacts-alias", "report.md"));
	});
	expect((await listArtifacts("w1")).artifacts.map((a) => `${a.state} ${a.path}`)).toEqual([
		`live ${CONTEXT}/keep.md`,
	]);
	await withUserRemoval("w1", "artifacts-alias", async () => {
		rmSync(join(root, "artifacts-alias"));
	});
	expect((await listArtifacts("w1")).artifacts.map((a) => `${a.state} ${a.path}`)).toEqual([
		`live ${CONTEXT}/keep.md`,
	]);
});

test("a worktree that is gone for a while marks nothing deleted", async () => {
	write(`${CONTEXT}/a.md`, "a");
	reconcileArtifacts("w1");
	renameSync(root, `${root}-away`);
	expect((await listArtifacts("w1")).artifacts).toEqual([
		expect.objectContaining({ path: `${CONTEXT}/a.md`, state: "live" }),
	]);
	renameSync(`${root}-away`, root);
	expect((await listArtifacts("w1")).artifacts[0]?.state).toBe("live");
});

test("discarding a kept copy while its workspace is removed leaves no store behind", async () => {
	write(`${CONTEXT}/a.md`, "a");
	reconcileArtifacts("w1");
	rmSync(join(root, CONTEXT, "a.md"));
	reconcileArtifacts("w1");
	setTrashImplementationForTests(async (input) => {
		if (typeof input !== "string") throw new Error("expected one path");
		removeWorkspaceArtifacts("w1");
		rmSync(input, { recursive: true, force: true });
	});
	await discardArtifact("w1", `${CONTEXT}/a.md`);
	expect(existsSync(join(artifactsStoreRoot(), "w1"))).toBe(false);
});

test("atomic replacement keeps the latest bytes and a failed durable save retains the previous index", () => {
	const path = `${CONTEXT}/atomic.md`;
	write(path, "v1");
	listArtifacts("w1");
	const index = join(artifactsStoreRoot(), "w1", "index.json");
	const before = readFileSync(index, "utf8");
	const kept = JSON.parse(before).artifacts[0].kept;
	write(`${CONTEXT}/replacement`, "v2");
	renameSync(join(root, CONTEXT, "replacement"), join(root, path));
	const rename = fs.renameSync;
	const failure = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (to === index) throw new Error("index unavailable");
		return rename(from, to);
	});
	expect(() => listArtifacts("w1")).toThrow("index unavailable");
	expect(readFileSync(index, "utf8")).toBe(before);
	expect(readFileSync(join(artifactsStoreRoot(), "w1", "kept", kept), "utf8")).toBe("v1");
	failure.mockRestore();
	listArtifacts("w1");
	expect(lstatSync(index).mode & 0o777).toBe(0o600);
	fs.chmodSync(index, 0o640);
	rmSync(join(root, path));
	listArtifacts("w1");
	expect(lstatSync(index).mode & 0o777).toBe(0o640);
	restoreArtifact("w1", path);
	expect(readFileSync(join(root, path), "utf8")).toBe("v2");
	expect(
		readdirSync(join(artifactsStoreRoot(), "w1")).filter((name) => name.endsWith(".tmp")),
	).toEqual([]);
});

test("new deletion generations stay distinct through restore and discard at the same clock time", async () => {
	const clock = spyOn(Date, "now").mockReturnValue(100);
	const path = `${CONTEXT}/again.md`;
	write(path, "v1");
	listArtifacts("w1");
	rmSync(join(root, path));
	const first = listArtifacts("w1").artifacts[0]?.changedAt;
	restoreArtifact("w1", path);
	rmSync(join(root, path));
	const second = listArtifacts("w1").artifacts[0]?.changedAt;
	expect(second).toBeGreaterThan(first ?? 0);
	await discardArtifact("w1", path);
	resetArtifactsForTests();
	write(path, "v2");
	listArtifacts("w1");
	rmSync(join(root, path));
	expect(listArtifacts("w1").artifacts[0]?.changedAt).toBeGreaterThan(second ?? 0);
	clock.mockRestore();
});

test("malformed persisted artifact paths and reserved metadata cannot be restored", () => {
	const path = `${CONTEXT}/valid.md`;
	write(path, "safe");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	const index = join(artifactsStoreRoot(), "w1", "index.json");
	const record = JSON.parse(readFileSync(index, "utf8")).artifacts[0];
	for (const path of [
		`${CONTEXT}/../../outside.md`,
		`${CONTEXT}/.GIT/config`,
		`${CONTEXT}/x/../outside.md`,
		`${CONTEXT}/a\\b`,
		`${CONTEXT}//x`,
	]) {
		writeFileSync(
			index,
			JSON.stringify({ version: 1, artifacts: [{ ...record, path }], outputs: [] }),
		);
		resetArtifactsForTests();
		expect(listArtifacts("w1").artifacts).toEqual([]);
		expect(() => restoreArtifact("w1", path)).toThrow("No kept copy");
	}
	expect(existsSync(join(root, "outside.md"))).toBe(false);
});

test("closing a project denies access without removing kept copies", () => {
	const path = `${CONTEXT}/closed.md`;
	write(path, "kept");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	const project = { id: "p1", path: root, name: "Project", lastOpened: 1 };
	writeFileSync(join(dataDir, "projects.json"), JSON.stringify([{ ...project, closed: true }]));
	expect(() => listArtifacts("w1")).toThrow("Unknown workspace");
	expect(() => restoreArtifact("w1", path)).toThrow("Unknown workspace");
	writeFileSync(join(dataDir, "projects.json"), JSON.stringify([project]));
	restoreArtifact("w1", path);
	expect(readFileSync(join(root, path), "utf8")).toBe("kept");
});

test("discard still removes its deletion after an unrelated record commits while trash waits", async () => {
	const path = `${CONTEXT}/discard.md`;
	write(path, "discard");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	let finish = () => {};
	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});
	setTrashImplementationForTests(async (input) => {
		await waiting;
		if (typeof input !== "string") throw new Error("Expected path");
		rmSync(input);
	});
	const discarding = discardArtifact("w1", path);
	write(`${CONTEXT}/other.md`, "other");
	listArtifacts("w1");
	finish();
	await discarding;
	expect(listArtifacts("w1").artifacts.map((record) => record.path)).toEqual([
		`${CONTEXT}/other.md`,
	]);
});

test("a failed index commit after trashing a staged copy leaves the original kept bytes restorable", async () => {
	const path = `${CONTEXT}/discard.md`;
	write(path, "original");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	const index = join(artifactsStoreRoot(), "w1", "index.json");
	const before = readFileSync(index, "utf8");
	const rename = fs.renameSync;
	const failure = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (to === index) throw new Error("index unavailable");
		return rename(from, to);
	});
	await expect(discardArtifact("w1", path)).rejects.toThrow("index unavailable");
	expect(readFileSync(index, "utf8")).toBe(before);
	failure.mockRestore();
	restoreArtifact("w1", path);
	expect(readFileSync(join(root, path), "utf8")).toBe("original");
});

test("a symbolic kept parent cannot read, trash or overwrite an outside file", async () => {
	const path = `${CONTEXT}/kept.md`;
	write(path, "inside");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	const dir = join(artifactsStoreRoot(), "w1");
	const name = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")).artifacts[0].kept;
	const outside = join(dataDir, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, name), "outside");
	renameSync(join(dir, "kept"), join(dir, "kept-real"));
	symlinkSync(outside, join(dir, "kept"), "junction");
	expect(() => restoreArtifact("w1", path)).toThrow("real directories");
	await expect(discardArtifact("w1", path)).rejects.toThrow("real directories");
	expect(readFileSync(join(outside, name), "utf8")).toBe("outside");
	expect(existsSync(join(root, path))).toBe(false);
});

test("failed persistence cannot retain a finished writer hint or a settled producer", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_start" });
	const path = `${CONTEXT}/failure.md`;
	await observeArtifactSessionEvent("w1", "s1", {
		type: "tool_execution_start",
		toolName: "apply_patch",
		toolCallId: "failed",
		args: { path },
	});
	write(path, "failed-save");
	const rename = fs.renameSync;
	const failure = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (String(to).endsWith("index.json")) throw new Error("index unavailable");
		return rename(from, to);
	});
	await expect(
		observeArtifactSessionEvent("w1", "s1", {
			type: "tool_execution_end",
			toolName: "apply_patch",
			toolCallId: "failed",
		}),
	).rejects.toThrow("index unavailable");
	await expect(observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" })).rejects.toThrow(
		"index unavailable",
	);
	failure.mockRestore();
	expect(listArtifacts("w1").artifacts[0]?.sessionId).toBe("s2");
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_settled" });
});

test("a child settling does not end its parent run and all child artifacts jump to the parent", async () => {
	await observeArtifactSessionEvent("w1", "parent", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "parent", { type: "round_start", at: 1_000 });
	await observeArtifactSessionEvent("w1", "child", { type: "agent_start" }, "parent");
	await observeArtifactSessionEvent("w1", "parent", { type: "round_start", at: 2_000 });
	await observeArtifactSessionEvent(
		"w1",
		"child",
		{
			type: "tool_execution_start",
			toolName: "apply_patch",
			toolCallId: "child-write",
			args: { path: `${CONTEXT}/child.md` },
		},
		"parent",
	);
	write(`${CONTEXT}/child.md`, "child");
	await observeArtifactSessionEvent(
		"w1",
		"child",
		{ type: "tool_execution_end", toolName: "apply_patch", toolCallId: "child-write" },
		"parent",
	);
	await observeArtifactSessionEvent("w1", "child", { type: "agent_settled" }, "parent");
	write(`${CONTEXT}/parent.md`, "parent");
	const rows = await byPath();
	expect(rows.get(`${CONTEXT}/child.md`)).toMatchObject({
		sessionId: "parent",
		rounds: [{ sessionId: "parent", startedAt: 1_000 }],
	});
	expect(rows.get(`${CONTEXT}/parent.md`)).toMatchObject({
		sessionId: "parent",
		rounds: [{ sessionId: "parent", startedAt: 2_000 }],
	});
	await observeArtifactSessionEvent("w1", "parent", { type: "agent_settled" });
});

test("a producer settling while its project is closed cannot retain writer state after reopen", async () => {
	await observeArtifactSessionEvent("w1", "old", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "old", {
		type: "tool_execution_start",
		toolCallId: "old",
		toolName: "apply_patch",
		args: { path: `${CONTEXT}/later.md` },
	});
	const project = { id: "p1", path: root, name: "P", lastOpened: 1 };
	writeFileSync(join(dataDir, "projects.json"), JSON.stringify([{ ...project, closed: true }]));
	await observeArtifactSessionEvent("w1", "old", {
		type: "tool_execution_end",
		toolCallId: "old",
		toolName: "apply_patch",
	});
	await observeArtifactSessionEvent("w1", "old", { type: "agent_settled" });
	writeFileSync(join(dataDir, "projects.json"), JSON.stringify([project]));
	await observeArtifactSessionEvent("w1", "new", { type: "agent_start" });
	write(`${CONTEXT}/later.md`, "new");
	expect(listArtifacts("w1").artifacts[0]?.sessionId).toBe("new");
	await observeArtifactSessionEvent("w1", "new", { type: "agent_settled" });
});

test("a cached index replaced by a link is rejected before inheriting its mode or overwriting bytes", () => {
	write(`${CONTEXT}/a.md`, "a");
	listArtifacts("w1");
	const index = join(artifactsStoreRoot(), "w1", "index.json");
	const outside = join(dataDir, "outside-index");
	writeFileSync(outside, "outside");
	renameSync(index, `${index}.original`);
	symlinkSync(outside, index);
	write(`${CONTEXT}/b.md`, "b");
	expect(() => listArtifacts("w1")).toThrow("regular file");
	expect(lstatSync(index).isSymbolicLink()).toBe(true);
	expect(readFileSync(outside, "utf8")).toBe("outside");
});

test("discard never cleans or commits through a staging parent replaced while trash waits", async () => {
	const path = `${CONTEXT}/discard.md`;
	write(path, "inside");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	let finish = () => {};
	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});
	setTrashImplementationForTests(async () => {
		await waiting;
	});
	const discarding = discardArtifact("w1", path);
	const dir = join(artifactsStoreRoot(), "w1", "discard");
	const name = readdirSync(dir)[0];
	if (!name) throw new Error("Missing staging");
	const outside = join(dataDir, "outside");
	mkdirSync(join(outside, name), { recursive: true });
	writeFileSync(join(outside, name, "protected"), "outside");
	renameSync(dir, `${dir}-original`);
	symlinkSync(outside, dir, "junction");
	finish();
	await expect(discarding).rejects.toMatchObject({ code: "ENTRY_CHANGED" });
	expect(readFileSync(join(outside, name, "protected"), "utf8")).toBe("outside");
	expect(readFileSync(join(artifactsStoreRoot(), "w1", "index.json"), "utf8")).toContain(
		'"state":"deleted"',
	);
});

test("discard cannot delete a replacement kept directory or same-name file while trash waits", async () => {
	const path = `${CONTEXT}/discard.md`;
	write(path, "inside");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	const dir = join(artifactsStoreRoot(), "w1");
	const name = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")).artifacts[0].kept;
	let finish = () => {};
	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});
	setTrashImplementationForTests(async () => {
		await waiting;
	});
	const discarding = discardArtifact("w1", path);
	renameSync(join(dir, "kept"), join(dir, "kept-original"));
	mkdirSync(join(dir, "kept"));
	writeFileSync(join(dir, "kept", name), "replacement");
	finish();
	await expect(discarding).rejects.toMatchObject({ code: "ENTRY_CHANGED" });
	expect(readFileSync(join(dir, "kept", name), "utf8")).toBe("replacement");
	expect(readFileSync(join(dir, "kept-original", name), "utf8")).toBe("inside");
});

test("an existing unreadable or corrupt index fails closed and its deleted copy remains recoverable after repair", async () => {
	const path = `${CONTEXT}/retained.md`;
	write(path, "retained");
	listArtifacts("w1");
	rmSync(join(root, path));
	listArtifacts("w1");
	const index = join(artifactsStoreRoot(), "w1", "index.json");
	const valid = readFileSync(index, "utf8");
	const kept = JSON.parse(valid).artifacts[0].kept;
	const read = fs.readFileSync;
	const failure = spyOn(fs, "readFileSync").mockImplementation(((
		...args: Parameters<typeof fs.readFileSync>
	) => {
		if (args[0] === index) throw Object.assign(new Error("index unreadable"), { code: "EACCES" });
		return read(...args);
	}) as typeof fs.readFileSync);
	resetArtifactsForTests();
	expect(() => listArtifacts("w1")).toThrow("index unreadable");
	await expect(observeArtifactSessionEvent("w1", "s", { type: "agent_start" })).rejects.toThrow(
		"index unreadable",
	);
	failure.mockRestore();
	expect(readFileSync(index, "utf8")).toBe(valid);
	for (const corrupt of [
		"{invalid JSON",
		JSON.stringify({ version: 2, artifacts: [], outputs: [] }),
		JSON.stringify({ version: 1, artifacts: null, outputs: [] }),
	]) {
		writeFileSync(index, corrupt);
		resetArtifactsForTests();
		expect(() => listArtifacts("w1")).toThrow();
		await expect(observeArtifactSessionEvent("w1", "s", { type: "agent_start" })).rejects.toThrow();
		expect(readFileSync(index, "utf8")).toBe(corrupt);
		expect(readFileSync(join(artifactsStoreRoot(), "w1", "kept", kept), "utf8")).toBe("retained");
	}
	writeFileSync(index, valid);
	resetArtifactsForTests();
	restoreArtifact("w1", path);
	expect(readFileSync(join(root, path), "utf8")).toBe("retained");
});

async function byPath(): Promise<
	Map<string, Awaited<ReturnType<typeof listArtifacts>>["artifacts"][number]>
> {
	return new Map((await listArtifacts("w1")).artifacts.map((a) => [a.path, a]));
}

test("what a tool showed and what the user picked become results; working files stay working", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write(`${CONTEXT}/mockups/a.html`, "a");
	write(`${CONTEXT}/mockups/b.html`, "b");
	write(`${CONTEXT}/mockups/_scratch/a.png`, "png");
	await observeArtifactSessionEvent("w1", "s1", {
		type: "tool_execution_end",
		toolCallId: "ask-1",
		toolName: "ask_user_question",
		presented: [`${CONTEXT}/mockups/a.html`, `${root}/${CONTEXT}/mockups/b.html`, "src/app.ts"],
		picked: [`@${CONTEXT}/mockups/b.html`],
	});
	const rows = await byPath();
	expect(rows.get(`${CONTEXT}/mockups/a.html`)).toMatchObject({ role: "result", reason: "shown" });
	expect(rows.get(`${CONTEXT}/mockups/b.html`)).toMatchObject({ role: "result", reason: "picked" });
	expect(rows.get(`${CONTEXT}/mockups/_scratch/a.png`)).toMatchObject({
		role: "working",
		reason: "working-folder",
	});
});

test("explicit publication persists the newest bytes, order and the producer's parent round", async () => {
	const report = `${CONTEXT}/分析结果.md`;
	const data = `${CONTEXT}/data/final.csv`;
	const draft = `${CONTEXT}/draft.md`;
	await observeArtifactSessionEvent("w1", "parent", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "parent", { type: "round_start", at: 7 });
	await observeArtifactSessionEvent("w1", "child", { type: "agent_start" }, "parent");
	await observeArtifactSessionEvent("w1", "parent", { type: "round_start", at: 8 });
	await observeArtifactSessionEvent("w1", "other", { type: "agent_start" });
	write(report, "original");
	write(data, "a,b");
	write(draft, "draft");
	const requested = [join(root, data), report, data];
	expect(publishArtifactFiles("w1", "child", "parent", requested)).toEqual([data, report]);
	expect(published).toEqual(["w1"]);
	expect(publishArtifactFiles("w1", "child", "parent", requested)).toEqual([data, report]);
	expect(published).toEqual(["w1"]);
	const rows = await byPath();
	expect(rows.get(draft)).toMatchObject({ reason: "document" });
	expect(rows.get(draft)?.published).toBeUndefined();
	for (const path of [report, data])
		expect(rows.get(path)).toMatchObject({
			published: true,
			role: "result",
			reason: "published",
			sessionId: "parent",
			rounds: [{ sessionId: "parent", startedAt: 7 }],
		});

	write(`${CONTEXT}/replacement.md`, "latest revision");
	renameSync(join(root, CONTEXT, "replacement.md"), join(root, report));
	expect((await byPath()).get(report)).toMatchObject({ published: true });
	rmSync(join(root, report));
	resetArtifactsForTests();
	expect((await byPath()).get(report)).toMatchObject({ state: "deleted", published: true });
	restoreArtifact("w1", report);
	expect(readFileSync(join(root, report), "utf8")).toBe("latest revision");
	expect((await byPath()).get(report)).toMatchObject({ state: "live", published: true });
});

test("publication rejects entire batches containing paths outside the bounded artifact index", () => {
	const valid = `${CONTEXT}/valid.md`;
	write(valid, "report");
	write("deliveries/custom.md", "custom report");
	write(`${CONTEXT}/dist/generated.md`, "build output");
	write(`${CONTEXT}/todos/private.json`, "{}");
	symlinkSync(join(root, valid), join(root, CONTEXT, "linked.md"));
	symlinkSync(join(root, "deliveries"), join(root, CONTEXT, "aliased"), "junction");
	for (const invalid of [
		"../outside.md",
		"deliveries/custom.md",
		`${CONTEXT}/dist/generated.md`,
		`${CONTEXT}/todos/private.json`,
		`${CONTEXT}/linked.md`,
		`${CONTEXT}/aliased/custom.md`,
		`${CONTEXT}/missing.md`,
		`${CONTEXT}/.gitignore`,
		`${CONTEXT}/dist`,
	]) {
		expect(() => publishArtifactFiles("w1", "s1", "s1", [valid, invalid])).toThrow(
			"Nothing was published",
		);
	}
	const queued = join(root, CONTEXT, "nested");
	mkdirSync(queued);
	for (let n = 0; n < 5_000; n++) closeSync(openSync(join(root, CONTEXT, `item-${n}`), "w"));
	write(`${CONTEXT}/nested/beyond-bound.md`, "report");
	expect(() =>
		publishArtifactFiles("w1", "s1", "s1", [`${CONTEXT}/nested/beyond-bound.md`]),
	).toThrow("Nothing was published");
	expect(existsSync(join(artifactsStoreRoot(), "w1", "index.json"))).toBe(false);
	expect(published).toEqual([]);
	expect(readFileSync(join(root, "deliveries", "custom.md"), "utf8")).toBe("custom report");
	expect(existsSync(join(root, CONTEXT, "deliveries", "custom.md"))).toBe(false);
});

test("paths linked in the run's last reply become results, not those of earlier messages", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write(`${CONTEXT}/reports/r.json`, "{}");
	write(`${CONTEXT}/old.json`, "{}");
	write(`${CONTEXT}/data.csv`, "a,b");
	await observeArtifactSessionEvent("w1", "s1", {
		type: "assistant_message",
		text: "Working on `old.json` now.",
	});
	await observeArtifactSessionEvent("w1", "s1", {
		type: "assistant_message",
		text: "Done: [the report](reports/r.json) and `.designrail/context/data.csv`.",
	});
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_start" });
	write(`${CONTEXT}/helper.json`, "{}");
	await observeArtifactSessionEvent("w1", "s2", {
		type: "assistant_message",
		text: "Let me write `helper.json` first.",
	});
	await observeArtifactSessionEvent("w1", "s2", { type: "assistant_message", text: "" });
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_settled" });
	const rows = await byPath();
	expect(rows.get(`${CONTEXT}/reports/r.json`)).toMatchObject({ role: "result", reason: "linked" });
	expect(rows.get(`${CONTEXT}/data.csv`)).toMatchObject({ role: "result", reason: "linked" });
	expect(rows.get(`${CONTEXT}/old.json`)).toMatchObject({ role: "working", reason: "data" });
	expect(rows.get(`${CONTEXT}/helper.json`)).toMatchObject({ role: "working", reason: "data" });
});

test("a change waiting from before a run gets no marker of that run", async () => {
	write(`${CONTEXT}/edited-earlier.md`, "by the user");
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write(`${CONTEXT}/by-the-run.md`, "by the run");
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	const rows = await byPath();
	expect(rows.get(`${CONTEXT}/edited-earlier.md`)?.rounds).toBeUndefined();
	expect(rows.get(`${CONTEXT}/by-the-run.md`)?.rounds).toHaveLength(1);
});

test("each run that creates or changes a file leaves a marker, and markers and signals survive a restart and a move", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	write(`${CONTEXT}/plan.md`, "v1");
	await observeArtifactSessionEvent("w1", "s1", {
		type: "tool_execution_end",
		toolCallId: "show-1",
		toolName: "visualize",
		presented: [`${CONTEXT}/plan.md`],
	});
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	const first = (await byPath()).get(`${CONTEXT}/plan.md`)?.rounds;
	expect(first).toHaveLength(1);
	expect(first?.[0]?.sessionId).toBe("s1");

	await Bun.sleep(5);
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_start" });
	write(`${CONTEXT}/plan.md`, "v2 is longer");
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_settled" });
	write(`${CONTEXT}/by-user.md`, "no run");

	resetArtifactsForTests();
	mkdirSync(join(root, CONTEXT, "done"));
	renameSync(join(root, CONTEXT, "plan.md"), join(root, CONTEXT, "done", "plan.md"));
	const rows = await byPath();
	const moved = rows.get(`${CONTEXT}/done/plan.md`);
	expect(moved?.rounds?.map((run) => run.sessionId)).toEqual(["s1", "s2"]);
	expect(moved?.rounds?.[0]?.startedAt).toBeLessThan(moved?.rounds?.[1]?.startedAt ?? 0);
	expect(moved).toMatchObject({ role: "result", reason: "shown" });
	expect(rows.get(`${CONTEXT}/by-user.md`)?.rounds).toBeUndefined();
});

test("a prompt delivered inside a run starts its own round: changes and the earlier reply's links go to the right round", async () => {
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s1", { type: "round_start", at: 1_000 });
	write(`${CONTEXT}/first.csv`, "a");
	await observeArtifactSessionEvent("w1", "s1", {
		type: "assistant_message",
		text: "Made [first](first.csv).",
	});
	await observeArtifactSessionEvent("w1", "s1", { type: "round_start", at: 2_000 });
	write(`${CONTEXT}/second.csv`, "b");
	await observeArtifactSessionEvent("w1", "s1", { type: "assistant_message", text: "Done." });
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_settled" });
	const rows = await byPath();
	expect(rows.get(`${CONTEXT}/first.csv`)?.rounds).toEqual([{ sessionId: "s1", startedAt: 1_000 }]);
	expect(rows.get(`${CONTEXT}/first.csv`)).toMatchObject({ role: "result", reason: "linked" });
	expect(rows.get(`${CONTEXT}/second.csv`)?.rounds).toEqual([
		{ sessionId: "s1", startedAt: 2_000 },
	]);
	expect(rows.get(`${CONTEXT}/second.csv`)).toMatchObject({ role: "working", reason: "data" });
});

test("chats taking turns on a file record each round once, so earlier rounds keep their marker", async () => {
	await observeArtifactSessionEvent("w1", "s0", { type: "agent_start" });
	write(`${CONTEXT}/shared.md`, "v0");
	await observeArtifactSessionEvent("w1", "s0", { type: "agent_settled" });
	await observeArtifactSessionEvent("w1", "s1", { type: "agent_start" });
	await observeArtifactSessionEvent("w1", "s2", { type: "agent_start" });
	for (let turn = 0; turn < 20; turn++) {
		const sessionId = turn % 2 ? "s2" : "s1";
		await observeArtifactSessionEvent("w1", sessionId, {
			type: "tool_execution_start",
			toolCallId: `c${turn}`,
			toolName: "apply_patch",
			args: { path: `${CONTEXT}/shared.md` },
		});
		write(`${CONTEXT}/shared.md`, `v${turn + 1}${"!".repeat(turn)}`);
		await observeArtifactSessionEvent("w1", sessionId, {
			type: "tool_execution_end",
			toolCallId: `c${turn}`,
			toolName: "apply_patch",
		});
	}
	const rounds = (await byPath()).get(`${CONTEXT}/shared.md`)?.rounds;
	expect(rounds?.map((round) => round.sessionId)).toEqual(["s0", "s1", "s2"]);
});

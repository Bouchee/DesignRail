import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CHAT_ATTACHMENT_MAX_BYTES,
	CHAT_ATTACHMENT_UPLOAD_HEADER,
	CHAT_ATTACHMENTS_ROUTE,
	type ChatAttachmentResult,
} from "@thinkrail/contracts";
import { WORKSPACE_ATTACHMENTS_DIR } from "@thinkrail/shared/paths";
import { listArtifacts } from "../artifacts";
import { saveProjects, saveWorkspaceCreations, saveWorkspaces } from "../persistence";
import { createChatRecord } from "../workspaces";
import {
	bindKickoffAttachments,
	serveChatAttachments,
	validateKickoffAttachments,
} from "./attachments";

const { name: headerName, value: headerValue } = CHAT_ATTACHMENT_UPLOAD_HEADER;
const oldData = process.env.THINKRAIL_DATA_DIR;
let root: string;
let cwd: string;
let other: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "designrail-attachments-test-"));
	process.env.THINKRAIL_DATA_DIR = root;
	cwd = join(root, "worktree");
	other = join(root, "other");
	mkdirSync(cwd);
	mkdirSync(other);
	saveProjects([{ id: "project", name: "Test", slug: "test", path: cwd, lastOpened: 1 }]);
	saveWorkspaces([
		{
			id: "workspace",
			projectId: "project",
			name: "First",
			branch: "main",
			baseBranch: "main",
			worktreePath: cwd,
		},
		{
			id: "other",
			projectId: "project",
			name: "Other",
			branch: "main",
			baseBranch: "main",
			worktreePath: other,
		},
	]);
});

afterEach(() => {
	if (oldData === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = oldData;
	rmSync(root, { recursive: true, force: true });
});

function serve(name: string, workspace?: string, options: RequestInit = {}) {
	const url = new URL(`${CHAT_ATTACHMENTS_ROUTE}${encodeURIComponent(name)}`, "http://localhost");
	if (workspace !== undefined) url.searchParams.set("workspace", workspace);
	const request = new Request(url, {
		method: "PUT",
		headers: { [headerName]: headerValue },
		...options,
	});
	return serveChatAttachments(request, url);
}

async function workspaceFile(name: string, body: string, workspace = "workspace") {
	const response = await serve(name, workspace, { body });
	expect(response.status).toBe(200);
	const result = (await response.json()) as ChatAttachmentResult;
	if (!result.ok || !("path" in result)) throw new Error("Expected a workspace upload");
	return result;
}

async function stage(name: string, body: string): Promise<string> {
	const response = await serve(name, undefined, { body });
	expect(response.status).toBe(200);
	const result = (await response.json()) as ChatAttachmentResult;
	if (!result.ok || !("attachmentId" in result)) throw new Error("Expected a staged upload");
	return result.attachmentId;
}

test("browser uploads require an explicit same-origin method and guard header", async () => {
	const preflight = await serve("x.txt", "workspace", { method: "OPTIONS" });
	expect(preflight.status).toBe(405);
	expect(preflight.headers.has("Access-Control-Allow-Origin")).toBe(false);
	expect((await serve("x.txt", "workspace", { headers: {} })).status).toBe(403);
	expect((await serve("../outside.txt", "workspace", { body: "x" })).status).toBe(400);
	for (const name of ["COM¹.txt", "CON .txt"]) {
		const refused = await serve(name, "workspace", { body: "x" });
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual({ ok: false, error: "invalid-name" });
	}
	expect((await serve("x.txt", "missing", { body: "x" })).status).toBe(404);
	expect(existsSync(join(cwd, WORKSPACE_ATTACHMENTS_DIR))).toBe(false);
});

test("worktree uploads name duplicates and issue cleanup receipts scoped to an unchanged file", async () => {
	const first = await workspaceFile("图纸 甲.txt", "one");
	const second = await workspaceFile("图纸 甲.txt", "two");
	expect(first.path).toBe(`${WORKSPACE_ATTACHMENTS_DIR}/图纸 甲.txt`);
	expect(second.path).toBe(`${WORKSPACE_ATTACHMENTS_DIR}/图纸 甲-2.txt`);
	expect(readFileSync(join(cwd, first.path), "utf8")).toBe("one");
	expect(readFileSync(join(cwd, second.path), "utf8")).toBe("two");
	expect(listArtifacts("workspace").artifacts).toEqual([]);
	await serve(first.cleanupId, "other", { method: "DELETE" });
	expect(existsSync(join(cwd, first.path))).toBe(true);
	writeFileSync(join(cwd, second.path), "replaced content");
	await serve(second.cleanupId, "workspace", { method: "DELETE" });
	expect(readFileSync(join(cwd, second.path), "utf8")).toBe("replaced content");
	await serve(first.cleanupId, "workspace", { method: "DELETE" });
	expect(existsSync(join(cwd, first.path))).toBe(false);
});

test("a projectless chat accepts files in its own worktree", async () => {
	const chat = createChatRecord();
	const attached = await workspaceFile("notes.md", "chat input", chat.id);
	expect(readFileSync(join(chat.worktreePath, attached.path), "utf8")).toBe("chat input");
	expect(existsSync(join(cwd, attached.path))).toBe(false);
});

test("attachment requests leave neither excess data nor partial files behind", async () => {
	const oversized = await serve("too-large.txt", "workspace", {
		body: new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(CHAT_ATTACHMENT_MAX_BYTES + 1));
				controller.close();
			},
		}),
	});
	expect(oversized.status).toBe(413);
	const aborted = new AbortController();
	let reading: () => void = () => undefined;
	const started = new Promise<void>((resolve) => {
		reading = resolve;
	});
	let began = false;
	const pending = serve("interrupted.txt", "workspace", {
		signal: aborted.signal,
		body: new ReadableStream({
			pull(controller) {
				if (began) reading();
				else controller.enqueue(new Uint8Array([1, 2, 3]));
				began = true;
			},
		}),
	});
	await started;
	aborted.abort();
	expect((await pending).ok).toBe(false);
	expect(readdirSync(join(cwd, WORKSPACE_ATTACHMENTS_DIR))).toEqual([]);
});

test("a workspace cannot redirect its attachment directory through a symlink", async () => {
	mkdirSync(join(cwd, ".designrail", "context"), { recursive: true });
	symlinkSync(other, join(cwd, WORKSPACE_ATTACHMENTS_DIR), "junction");
	const response = await serve("no-leak.txt", "workspace", { body: "private input" });
	expect(response.ok).toBe(false);
	expect(readdirSync(other)).toEqual([]);
});

test("durable staged files bind only to their recorded creation and survive a refused bind", async () => {
	const attachmentId = await stage("fixture.txt", "staged bytes");
	validateKickoffAttachments([attachmentId]);
	const creation = {
		id: "workspace",
		projectId: "project",
		name: "Workspace",
		branch: "main",
		baseBranch: "main",
		worktreePath: cwd,
		managedRoot: root,
		state: "running" as const,
		phase: "preparing" as const,
		startedAt: Date.now(),
		kickoff: { text: "Read it", attachmentIds: [attachmentId] },
	};
	saveWorkspaceCreations([creation]);
	await serve(attachmentId, undefined, { method: "DELETE" });
	expect(() => validateKickoffAttachments([attachmentId])).toThrow("unavailable");
	await expect(bindKickoffAttachments("other", [attachmentId])).rejects.toThrow("does not belong");
	expect(readdirSync(other)).toEqual([]);
	const imported = await bindKickoffAttachments("workspace", [attachmentId]);
	const path = `${WORKSPACE_ATTACHMENTS_DIR}/${attachmentId}/fixture.txt`;
	expect(imported.paths).toEqual([path]);
	expect(readFileSync(join(cwd, path), "utf8")).toBe("staged bytes");
	imported.commit();
	expect(existsSync(join(root, "attachment-staging", attachmentId))).toBe(false);
	expect(readFileSync(join(cwd, path), "utf8")).toBe("staged bytes");
});

test("expired unclaimed staging is swept and a missing file rolls back the whole import", async () => {
	const orphan = await stage("orphan.txt", "old");
	const rootDir = join(root, "attachment-staging");
	utimesSync(join(rootDir, orphan), 0, 0);
	expect(() => validateKickoffAttachments([orphan])).toThrow("unavailable");
	const first = await stage("first.txt", "ok");
	expect(existsSync(join(rootDir, orphan))).toBe(false);
	const missing = await stage("second.txt", "missing later");
	saveWorkspaceCreations([
		{
			id: "workspace",
			projectId: "project",
			name: "Workspace",
			branch: "main",
			baseBranch: "main",
			worktreePath: cwd,
			managedRoot: root,
			state: "running",
			phase: "preparing",
			startedAt: Date.now(),
			kickoff: { text: "All or none", attachmentIds: [first, missing] },
		},
	]);
	rmSync(join(rootDir, missing), { recursive: true });
	await expect(bindKickoffAttachments("workspace", [first, missing])).rejects.toThrow("missing");
	expect(readdirSync(join(cwd, WORKSPACE_ATTACHMENTS_DIR))).toEqual([]);
	expect(existsSync(join(rootDir, first))).toBe(true);
});

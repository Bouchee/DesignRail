import { randomUUID } from "node:crypto";
import {
	constants,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmdirSync,
	unlinkSync,
	utimesSync,
} from "node:fs";
import { copyFile, link, open } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
	CHAT_ATTACHMENT_MAX_BYTES,
	CHAT_ATTACHMENT_MAX_FILES,
	CHAT_ATTACHMENT_UPLOAD_HEADER,
	CHAT_ATTACHMENT_WORKSPACE_PARAM,
	CHAT_ATTACHMENTS_ROUTE,
	type ChatAttachmentErrorCode,
	hasControlCharacter,
	isWindowsDeviceName,
} from "@thinkrail/contracts";
import { seedArtifactsDir } from "@thinkrail/shared/artifactsDir";
import { WORKSPACE_ATTACHMENTS_DIR } from "@thinkrail/shared/paths";
import { logger } from "../log";
import { dataDir, loadProjects, loadWorkspaceCreations } from "../persistence";
import { notifyWorkspacePathsChanged } from "../watch";
import { getWorkspace } from "../workspaces";
import { assertChatOpen } from "./chats";

const log = logger("host");
const STAGING_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_STAGED = 64;
const STAGING_TTL = 24 * 60 * 60_000;
const RECEIPT_TTL = 30 * 60_000;
const MAX_RECEIPTS = 1024;
const MAX_COLLISIONS = 1000;
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOSYS", "EOPNOTSUPP", "ENOTSUP", "EXDEV"]);
const ERROR_STATUS: Record<ChatAttachmentErrorCode, number> = {
	"too-large": 413,
	"unknown-workspace": 404,
	"invalid-name": 400,
	"not-a-file": 422,
	unwritable: 500,
};

class AttachmentError extends Error {
	readonly code: ChatAttachmentErrorCode;

	constructor(code: ChatAttachmentErrorCode) {
		super(code);
		this.code = code;
	}
}

interface Directory {
	path: string;
	dev: number;
	ino: number;
}

interface WrittenFile {
	dir: Directory;
	name: string;
	stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number };
}

const receipts = new Map<string, { workspaceId: string; file: WrittenFile; expires: number }>();

function errorCode(error: unknown): unknown {
	return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

function directory(path: string, create = false): Directory | undefined {
	if (create) {
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}
	}
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isDirectory() || realpathSync(path) !== path)
		throw new Error("Attachments require a real directory");
	return { path, dev: stat.dev, ino: stat.ino };
}

function assertDirectory(expected: Directory): void {
	const actual = directory(expected.path);
	if (actual?.dev !== expected.dev || actual.ino !== expected.ino)
		throw new Error("Attachment directory changed");
}

function allowedName(raw: string): string {
	if (/[\\/]/.test(raw) || hasControlCharacter(raw)) throw new AttachmentError("invalid-name");
	const name = raw
		.trim()
		.replace(/[<>:"|?*]/g, "_")
		.replace(/[ .]+$/, "");
	if (!name || /^\.git$/i.test(name) || isWindowsDeviceName(name))
		throw new AttachmentError("invalid-name");
	if (Buffer.byteLength(name) > 240) throw new AttachmentError("invalid-name");
	return name;
}

function workspaceRoot(workspaceId: string): string {
	try {
		assertChatOpen(workspaceId);
		const workspace = getWorkspace(workspaceId);
		const project = loadProjects().find(({ id }) => id === workspace.projectId);
		if (!project || project.closed || workspace.deletionPending)
			throw new AttachmentError("unknown-workspace");
		return realpathSync(workspace.worktreePath);
	} catch {
		throw new AttachmentError("unknown-workspace");
	}
}

function workspaceDirectory(root: string): Directory {
	return requiredDirectory(join(seedArtifactsDir(root), basename(WORKSPACE_ATTACHMENTS_DIR)));
}

function requiredDirectory(path: string): Directory {
	const result = directory(path, true);
	if (!result) throw new Error("Attachment directory was removed");
	return result;
}

function stageRoot(create = false): Directory | undefined {
	if (create) mkdirSync(dataDir(), { recursive: true });
	if (!lstatSync(dataDir(), { throwIfNoEntry: false })) return undefined;
	return directory(join(realpathSync(dataDir()), "attachment-staging"), create);
}

function writtenFile(dir: Directory, name: string): WrittenFile {
	assertDirectory(dir);
	const stat = lstatSync(join(dir.path, name));
	if (!stat.isFile()) throw new AttachmentError("not-a-file");
	return { dir, name, stat };
}

function filePath(file: WrittenFile): string {
	return join(file.dir.path, file.name);
}

function removeFile(file: WrittenFile, unchanged = false): void {
	assertDirectory(file.dir);
	const current = lstatSync(filePath(file), { throwIfNoEntry: false });
	const old = file.stat;
	if (
		current?.isFile() &&
		current.dev === old.dev &&
		current.ino === old.ino &&
		(!unchanged ||
			(current.size === old.size &&
				current.mtimeMs === old.mtimeMs &&
				current.ctimeMs === old.ctimeMs))
	)
		unlinkSync(filePath(file));
}

function safely(action: () => void): void {
	try {
		action();
	} catch (error) {
		log.warn("Attachment cleanup failed", error);
	}
}

async function receive(dir: Directory, name: string, request: Request): Promise<WrittenFile> {
	assertDirectory(dir);
	request.signal.throwIfAborted();
	const handle = await open(
		join(dir.path, name),
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
		0o600,
	);
	let initial: WrittenFile | undefined;
	let received = false;
	const reader = request.body?.getReader();
	const stopReading = () => void reader?.cancel().catch(() => undefined);
	request.signal.addEventListener("abort", stopReading, { once: true });
	try {
		initial = { dir, name, stat: await handle.stat() };
		let size = 0;
		while (reader) {
			request.signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > CHAT_ATTACHMENT_MAX_BYTES) throw new AttachmentError("too-large");
			await handle.writeFile(value);
		}
		request.signal.throwIfAborted();
		const result = writtenFile(dir, name);
		if (result.stat.ino !== initial.stat.ino || result.stat.dev !== initial.stat.dev)
			throw new Error("Upload destination changed");
		received = true;
		return result;
	} finally {
		request.signal.removeEventListener("abort", stopReading);
		if (!received) stopReading();
		try {
			await handle.close();
		} finally {
			const partial = initial;
			if (!received && partial) safely(() => removeFile(partial));
		}
	}
}

function reserveReceipts(): void {
	for (const [token, receipt] of receipts) {
		if (receipt.expires <= Date.now()) receipts.delete(token);
	}
	if (receipts.size >= MAX_RECEIPTS) {
		const oldest = receipts.keys().next().value;
		if (oldest) receipts.delete(oldest);
	}
}

async function writeExclusive(
	source: WrittenFile,
	dir: Directory,
	name: string,
): Promise<WrittenFile> {
	assertDirectory(source.dir);
	assertDirectory(dir);
	const destination = join(dir.path, name);
	try {
		await link(filePath(source), destination);
	} catch (error) {
		if (!LINK_UNSUPPORTED.has(String(errorCode(error)))) throw error;
		await copyFile(filePath(source), destination, constants.COPYFILE_EXCL);
	}
	return writtenFile(dir, name);
}

async function uploadWorkspace(request: Request, workspaceId: string, name: string) {
	const root = workspaceRoot(workspaceId);
	const dir = workspaceDirectory(root);
	const temp = await receive(dir, `.upload-${randomUUID()}`, request);
	const extension = extname(name);
	try {
		for (let attempt = 0; attempt < MAX_COLLISIONS; attempt++) {
			request.signal.throwIfAborted();
			if (workspaceRoot(workspaceId) !== root) throw new AttachmentError("unknown-workspace");
			const candidate =
				attempt === 0 ? name : `${basename(name, extension)}-${attempt + 1}${extension}`;
			let file: WrittenFile;
			try {
				file = await writeExclusive(temp, dir, candidate);
			} catch (error) {
				if (errorCode(error) === "EEXIST") continue;
				throw error;
			}
			try {
				request.signal.throwIfAborted();
				if (workspaceRoot(workspaceId) !== root) throw new AttachmentError("unknown-workspace");
			} catch (error) {
				safely(() => removeFile(file));
				throw error;
			}
			removeFile(temp);
			const path = `${WORKSPACE_ATTACHMENTS_DIR}/${candidate}`;
			const cleanupId = randomUUID();
			reserveReceipts();
			receipts.set(cleanupId, {
				workspaceId,
				file: writtenFile(dir, candidate),
				expires: Date.now() + RECEIPT_TTL,
			});
			notifyWorkspacePathsChanged(workspaceId, [path]);
			return { ok: true as const, path, cleanupId };
		}
		throw new Error("No free attachment name");
	} finally {
		safely(() => removeFile(temp));
	}
}

function stagedOwners(): Map<string, string> {
	return new Map(
		loadWorkspaceCreations().flatMap(({ id, kickoff }) =>
			Array.isArray(kickoff?.attachmentIds)
				? kickoff.attachmentIds.map((attachment) => [attachment, id] as const)
				: [],
		),
	);
}

function stagedFile(dir: Directory): WrittenFile | undefined {
	assertDirectory(dir);
	const entries = readdirSync(dir.path);
	const name = entries.length === 1 ? entries[0] : undefined;
	return name && allowedName(name) === name ? writtenFile(dir, name) : undefined;
}

function discardStage(dir: Directory): void {
	const file = stagedFile(dir);
	if (file) removeFile(file);
	assertDirectory(dir);
	rmdirSync(dir.path);
}

function stageDirectory(root: Directory, token: string): Directory | undefined {
	if (!STAGING_ID.test(token)) throw new AttachmentError("invalid-name");
	assertDirectory(root);
	return directory(join(root.path, token));
}

function isExpired(dir: Directory): boolean {
	return lstatSync(dir.path).mtimeMs + STAGING_TTL <= Date.now();
}

async function uploadStage(request: Request, name: string) {
	const root = stageRoot(true);
	if (!root) throw new Error("Attachment staging unavailable");
	const owners = stagedOwners();
	const entries = readdirSync(root.path).filter((token) => STAGING_ID.test(token));
	let live = entries.length;
	for (const token of entries) {
		if (owners.has(token)) continue;
		const dir = stageDirectory(root, token);
		if (dir && isExpired(dir)) {
			discardStage(dir);
			live--;
		}
	}
	if (live >= MAX_STAGED) throw new Error("Attachment staging is full");
	const attachmentId = randomUUID();
	const dir = requiredDirectory(join(root.path, attachmentId));
	try {
		await receive(dir, name, request);
		return { ok: true as const, attachmentId };
	} catch (error) {
		safely(() => discardStage(dir));
		throw error;
	}
}

export function validateKickoffAttachments(ids: unknown): asserts ids is string[] {
	if (
		!Array.isArray(ids) ||
		ids.length > CHAT_ATTACHMENT_MAX_FILES ||
		new Set(ids).size !== ids.length ||
		ids.some((id) => typeof id !== "string" || !STAGING_ID.test(id))
	)
		throw new Error("Invalid kickoff attachment IDs");
	const root = stageRoot();
	const owners = stagedOwners();
	for (const id of ids) {
		const dir = root && stageDirectory(root, id);
		if (owners.has(id) || !dir || isExpired(dir) || !stagedFile(dir))
			throw new Error("A kickoff attachment is unavailable");
	}
}

export function settleStagedAttachments(ids: readonly string[], keep = false): void {
	const root = stageRoot();
	if (!root) return;
	const owners = stagedOwners();
	for (const id of ids) {
		if (owners.has(id)) continue;
		safely(() => {
			const dir = stageDirectory(root, id);
			if (!dir) return;
			if (keep) {
				const now = new Date();
				utimesSync(dir.path, now, now);
			} else discardStage(dir);
		});
	}
}

export async function bindKickoffAttachments(workspaceId: string, ids: readonly string[]) {
	const owners = stagedOwners();
	if (ids.some((id) => !STAGING_ID.test(id) || owners.get(id) !== workspaceId))
		throw new Error("A kickoff attachment does not belong to this creation");
	const root = stageRoot();
	const staged: Directory[] = [];
	const created: Directory[] = [];
	const imported: WrittenFile[] = [];
	const paths: string[] = [];
	const worktree = workspaceRoot(workspaceId);
	const parent = workspaceDirectory(worktree);
	const rollback = () => {
		for (const file of imported) safely(() => removeFile(file, true));
		for (const dir of created)
			safely(() => {
				assertDirectory(dir);
				rmdirSync(dir.path);
			});
	};
	try {
		for (const id of ids) {
			const stage = root && stageDirectory(root, id);
			const from = stage && stagedFile(stage);
			assertDirectory(parent);
			let target = directory(join(parent.path, id));
			if (!target) {
				if (!from) throw new Error("A kickoff attachment is missing");
				target = requiredDirectory(join(parent.path, id));
				created.push(target);
			}
			let file = stagedFile(target);
			if (from) {
				if (stage) staged.push(stage);
				if (!file) {
					file = await writeExclusive(from, target, from.name);
					imported.push(file);
				} else if (file.name !== from.name) {
					throw new Error("The attachment destination already exists");
				}
			}
			if (!file) throw new Error("A kickoff attachment is missing");
			paths.push(`${WORKSPACE_ATTACHMENTS_DIR}/${id}/${file.name}`);
		}
		if (workspaceRoot(workspaceId) !== worktree) throw new AttachmentError("unknown-workspace");
	} catch (error) {
		rollback();
		throw error;
	}
	return {
		paths,
		rollback,
		commit() {
			for (const dir of staged) safely(() => discardStage(dir));
			safely(() => notifyWorkspacePathsChanged(workspaceId, paths));
		},
	};
}

function releaseUpload(cleanupId: string, workspaceId: string): void {
	const receipt = receipts.get(cleanupId);
	if (!receipt || receipt.workspaceId !== workspaceId) return;
	const root = workspaceRoot(workspaceId);
	if (
		receipt.expires > Date.now() &&
		receipt.file.dir.path === join(root, WORKSPACE_ATTACHMENTS_DIR)
	) {
		removeFile(receipt.file, true);
		notifyWorkspacePathsChanged(workspaceId, [`${WORKSPACE_ATTACHMENTS_DIR}/${receipt.file.name}`]);
	}
	receipts.delete(cleanupId);
}

export async function serveChatAttachments(request: Request, url: URL): Promise<Response> {
	if (request.method !== "PUT" && request.method !== "DELETE")
		return new Response(null, { status: 405, headers: { Allow: "PUT, DELETE" } });
	if (
		request.headers.get(CHAT_ATTACHMENT_UPLOAD_HEADER.name) !== CHAT_ATTACHMENT_UPLOAD_HEADER.value
	)
		return new Response(null, { status: 403 });
	const workspaceId = url.searchParams.get(CHAT_ATTACHMENT_WORKSPACE_PARAM);
	try {
		let value: string;
		try {
			value = decodeURIComponent(url.pathname.slice(CHAT_ATTACHMENTS_ROUTE.length));
		} catch {
			throw new AttachmentError("invalid-name");
		}
		if (request.method === "DELETE") {
			if (!STAGING_ID.test(value)) throw new AttachmentError("invalid-name");
			if (workspaceId === null) settleStagedAttachments([value]);
			else releaseUpload(value, workspaceId);
			return Response.json({ ok: true });
		}
		if (Number(request.headers.get("Content-Length")) > CHAT_ATTACHMENT_MAX_BYTES)
			throw new AttachmentError("too-large");
		const name = allowedName(value);
		return Response.json(
			workspaceId === null
				? await uploadStage(request, name)
				: await uploadWorkspace(request, workspaceId, name),
		);
	} catch (error) {
		if (!(error instanceof AttachmentError) && !request.signal.aborted)
			log.warn("Attachment request failed", error);
		const code = error instanceof AttachmentError ? error.code : "unwritable";
		return Response.json({ ok: false, error: code }, { status: ERROR_STATUS[code] });
	}
}

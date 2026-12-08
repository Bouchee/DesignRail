import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import {
	isWindowsDeviceName,
	NATIVE_OPEN_FILE_LIMITS,
	type Project,
	type Workspace,
	type WorkspacePathMatch,
} from "@thinkrail/contracts";
import { loadWorkspaces } from "../persistence";
import { listProjects } from "../projects";
import { listWorkspaces } from "./workspaces";

interface Candidate {
	project: Project;
	workspace: Workspace | null;
	root: string;
}

async function realThroughAncestors(path: string): Promise<string | null> {
	const rest: string[] = [];
	for (let current = path; ; ) {
		try {
			return join(await realpath(current), ...rest);
		} catch {
			const parent = dirname(current);
			if (parent === current) return null;
			rest.unshift(basename(current));
			current = parent;
		}
	}
}

function swapCase(name: string): string {
	return [...name]
		.map((char) => (char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase()))
		.join("");
}

async function caseInsensitiveAt(realRoot: string): Promise<boolean> {
	for (let dir = realRoot; dirname(dir) !== dir; dir = dirname(dir)) {
		const swapped = swapCase(basename(dir));
		if (swapped === basename(dir)) continue;
		const [own, twin] = await Promise.all([
			stat(dir).catch(() => null),
			stat(join(dirname(dir), swapped)).catch(() => null),
		]);
		return own !== null && twin !== null && own.dev === twin.dev && own.ino === twin.ino;
	}
	return false;
}

function remainder(realRoot: string, target: string, foldCase: boolean): string | null {
	const head = target.slice(0, realRoot.length);
	const same = foldCase ? head.toLowerCase() === realRoot.toLowerCase() : head === realRoot;
	if (!same) return null;
	if (realRoot.endsWith(sep)) return target.slice(realRoot.length);
	if (target.length === realRoot.length) return "";
	return target[realRoot.length] === sep ? target.slice(realRoot.length + 1) : null;
}

type FoldsCase = (realRoot: string) => Promise<boolean>;

async function within(
	realRoot: string,
	target: string,
	foldsCase: FoldsCase,
): Promise<string | null> {
	const exact = remainder(realRoot, target, false);
	if (exact !== null) return exact;
	const folded = remainder(realRoot, target, true);
	return folded !== null && (await foldsCase(realRoot)) ? folded : null;
}

function candidates(): Candidate[] {
	const records = loadWorkspaces();
	return listProjects().flatMap((project) => {
		if (project.kind === "chats") return [];
		const own = records.filter(
			(workspace) =>
				workspace.projectId === project.id &&
				workspace.kind !== "chat" &&
				workspace.deletionPending !== true,
		);
		const unensured =
			project.kind !== "chats" && !own.some((workspace) => workspace.kind === "default");
		return [
			...own.map((workspace) => ({ project, workspace, root: workspace.worktreePath })),
			...(unensured ? [{ project, workspace: null, root: project.path }] : []),
		];
	});
}

async function ensuredDefault(project: Project): Promise<Workspace | null> {
	const rows = await listWorkspaces(project.id, { includeDiffStats: false });
	return rows.find((workspace) => workspace.kind === "default") ?? null;
}

interface WorkspacePathOwner extends Candidate {
	relativePath: string;
}

function validPath(path: string): boolean {
	return (
		typeof path === "string" &&
		path.length <= NATIVE_OPEN_FILE_LIMITS.fileLength &&
		!/\p{Cc}/u.test(path) &&
		isAbsolute(path) &&
		(process.platform !== "win32" ||
			!path
				.slice(win32.parse(path).root.length)
				.split(/[/\\]/)
				.some((part) => isWindowsDeviceName(part.split(":")[0] ?? ""))) &&
		!path.split(/[/\\]/).some((part) => part === ".." || part.toLowerCase() === ".git") &&
		!/^[/\\]{2}[?.][/\\]|^[/\\]\?\?[/\\]/.test(path)
	);
}

function networkShare(path: string): string | null {
	const root = win32.parse(path).root.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
	return root.startsWith("\\\\") ? root : null;
}

function isCurrent(owner: Candidate, current = candidates()): boolean {
	return current.some(
		(candidate) =>
			candidate.project.id === owner.project.id &&
			candidate.workspace?.id === owner.workspace?.id &&
			candidate.root === owner.root,
	);
}

export async function matchWorkspacePaths(
	paths: readonly string[],
): Promise<(WorkspacePathOwner | null)[]> {
	if (!paths.some(validPath)) return paths.map(() => null);
	const listed = candidates();
	const realRoots = new Map<string, Promise<string | null>>();
	for (const { root } of listed) {
		if (!realRoots.has(root))
			realRoots.set(
				root,
				realpath(root).catch(() => null),
			);
	}
	const folding = new Map<string, Promise<boolean>>();
	const foldsCase: FoldsCase = (realRoot) => {
		let folds = folding.get(realRoot);
		if (!folds) {
			folds = caseInsensitiveAt(realRoot);
			folding.set(realRoot, folds);
		}
		return folds;
	};
	const owners = await Promise.all(
		paths.map(async (path) => {
			if (!validPath(path)) return null;
			if (process.platform === "win32" && /^[/\\]{2}/.test(path)) {
				const share = networkShare(path);
				if (
					share === null ||
					!(
						await Promise.all(
							[...realRoots].map(
								async ([root, physical]) =>
									networkShare(root) === share || networkShare((await physical) ?? "") === share,
							),
						)
					).some(Boolean)
				)
					return null;
			}
			const target = await realThroughAncestors(resolve(path));
			if (target === null) return null;
			const matches = await Promise.all(
				listed.map(async (candidate) => {
					const real = (await realRoots.get(candidate.root)) ?? null;
					if (real === null) return null;
					const rest = await within(real, target, foldsCase);
					return rest === null ? null : { ...candidate, real, rest };
				}),
			);
			let best: (typeof matches)[number] = null;
			for (const match of matches) {
				if (match && (!best || match.real.length > best.real.length)) best = match;
			}
			if (!best || best.rest === "") return null;
			const segments = best.rest.split(sep);
			if (segments.some((segment) => segment.toLowerCase() === ".git")) return null;
			return {
				project: best.project,
				workspace: best.workspace,
				root: best.root,
				relativePath: segments.join("/"),
			};
		}),
	);
	const current = candidates();
	return owners.map((owner) => (owner && isCurrent(owner, current) ? owner : null));
}

export async function resolveWorkspacePath(path: string): Promise<WorkspacePathMatch | null> {
	const [owner] = await matchWorkspacePaths([path]);
	if (!owner) return null;
	const workspace = owner.workspace ?? (await ensuredDefault(owner.project));
	if (!workspace || !isCurrent({ ...owner, workspace, root: workspace.worktreePath })) return null;
	return {
		workspaceId: workspace.id,
		projectId: owner.project.id,
		relativePath: owner.relativePath,
	};
}

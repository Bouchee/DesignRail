import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasControlCharacter, isWindowsDeviceName } from "@thinkrail/contracts";
import {
	gitAsync,
	gitAsyncBytes,
	isSafeRef,
	nonInteractiveGitEnv,
	remoteTrackingRef,
} from "../git";

const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 256;
const FULL_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const REGULAR_BLOB = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +(\d+)$/;

interface PreviewRoot {
	path: string;
	includes: (relative: string) => boolean;
}

function safeSegment(segment: string): boolean {
	return (
		segment.length > 0 &&
		!segment.startsWith(".") &&
		!/[\\<>:"|?*]|[ .]$/.test(segment) &&
		!hasControlCharacter(segment) &&
		!isWindowsDeviceName(segment)
	);
}

export async function withRefResourcePreview<T>(
	repo: string,
	baseRef: string,
	roots: readonly PreviewRoot[],
	read: (directory: string, commit: string) => T | Promise<T>,
): Promise<T> {
	if (!isSafeRef(baseRef)) throw new Error("Invalid base branch");
	const options = {
		env: { ...nonInteractiveGitEnv(), GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
		signal: AbortSignal.timeout(10_000),
	};
	const remotes = await gitAsync(repo, ["remote"], { ...options, maxOutputBytes: MAX_LIST_BYTES });
	if (!remotes.ok) throw new Error("Could not list Git remotes for the base branch preview");
	const ref =
		baseRef === "HEAD" || /^refs\/(?:heads|remotes)\//.test(baseRef)
			? baseRef
			: (remoteTrackingRef(baseRef, remotes.out.split("\n")) ?? `refs/heads/${baseRef}`);
	const resolved = await gitAsync(
		repo,
		["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
		{ ...options, maxOutputBytes: 256 },
	);
	if (!resolved.ok || !FULL_OID.test(resolved.out)) throw new Error("Base branch is unavailable");
	const commit = resolved.out;
	const directory = await mkdtemp(join(tmpdir(), "designrail-ref-preview-"));
	try {
		if (roots.length > 0) {
			const listing = await gitAsync(
				repo,
				[
					"--literal-pathspecs",
					"ls-tree",
					"-r",
					"-l",
					"-z",
					"--full-tree",
					commit,
					"--",
					...roots.map((root) => root.path),
				],
				{ ...options, raw: true, maxOutputBytes: MAX_LIST_BYTES },
			);
			if (!listing.ok) throw new Error("Could not list base branch resources");
			let bytes = 0;
			let files = 0;
			for (const row of listing.out.split("\0")) {
				const tab = row.indexOf("\t");
				if (tab < 0) continue;
				const match = REGULAR_BLOB.exec(row.slice(0, tab));
				if (!match?.[1]) continue;
				const path = row.slice(tab + 1);
				const root = roots.find((candidate) => path.startsWith(`${candidate.path}/`));
				if (!root) continue;
				const relative = path.slice(root.path.length + 1);
				if (!relative.split("/").every(safeSegment) || !root.includes(relative)) continue;
				const size = Number(match[2]);
				if (size > MAX_FILE_BYTES) continue;
				bytes += size;
				files += 1;
				if (bytes > MAX_PREVIEW_BYTES || files > MAX_FILES)
					throw new Error("Too many base branch resources to preview");
				const blob = await gitAsyncBytes(repo, ["cat-file", "blob", "--", match[1]], {
					...options,
					maxOutputBytes: size,
				});
				if (!blob.ok || blob.out.byteLength !== size)
					throw new Error("Could not read base branch resources");
				const output = join(directory, path);
				await mkdir(dirname(output), { recursive: true });
				await writeFile(output, blob.out, { flag: "wx" });
			}
		}
		return await read(await realpath(directory), commit);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

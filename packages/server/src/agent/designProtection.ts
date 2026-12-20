import { realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { dataDir } from "../persistence";

const privateNames = [
	".requirements",
	".design-tasks",
	".generation",
	".selection",
	".designrail/skills",
];
const scratch = [".workflow-input-", ".mcp-"];
const installed = ["skills", "design-mcp"];

// Resolve existing ancestors too, including aliases to a directory where a new file will be created.
function canonical(path: string): string {
	try {
		return realpathSync.native(path);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		const parent = dirname(path);
		if (parent === path) throw error;
		return join(canonical(parent), path.slice(parent.length));
	}
}

export function checkDesignPath(path: string) {
	const roots = installed.map((name) => canonical(join(dataDir(), name)).toLowerCase());
	for (const candidate of [resolve(path), canonical(resolve(path))]) {
		const lower = candidate.toLowerCase();
		const normalized = lower.split(sep).join("/");
		if (
			roots.some((root) => lower === root || lower.startsWith(root + sep)) ||
			privateNames.some((name) => `${normalized}/`.includes(`/${name}/`)) ||
			scratch.some((prefix) => normalized.includes(`/${prefix}`))
		)
			throw new Error("Use the native design tools for protected workflow files.");
	}
}

// Match filesystem paths, never command text. The kernel enforces this in descendant processes.
function pathPattern(name: string) {
	return name.replaceAll(".", "[.]").replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
}

export function designShell(command: string) {
	const roots = installed.map((name) => canonical(join(dataDir(), name)));
	const names = privateNames.map(pathPattern).join("|");
	const profile = `(version 1)
(allow default)
(deny file-read* file-write*
 (regex #"/(${names})(/|$)")
 (regex #"/(${scratch.map(pathPattern).join("|")})")
 ${roots.map((_, i) => `(subpath (param "ROOT${i}"))`).join(" ")})
(deny file-write-unlink (literal (param "APP")) (regex #"/${pathPattern(".designrail")}$"))`;
	return [
		"/usr/bin/sandbox-exec",
		...roots.flatMap((root, i) => ["-D", `ROOT${i}=${root}`]),
		"-D",
		`APP=${canonical(dataDir())}`,
		"-p",
		profile,
		"/bin/sh",
		"-c",
		command,
	];
}

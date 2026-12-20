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
const scratch = ".workflow-input-";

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
	const skills = canonical(join(dataDir(), "skills")).toLowerCase();
	for (const candidate of [resolve(path), canonical(resolve(path))]) {
		const lower = candidate.toLowerCase();
		const normalized = lower.split(sep).join("/");
		if (
			lower === skills ||
			lower.startsWith(skills + sep) ||
			privateNames.some((name) => `${normalized}/`.includes(`/${name}/`)) ||
			normalized.includes(`/${scratch}`)
		)
			throw new Error("Use the native design tools for protected workflow files.");
	}
}

// Match filesystem paths, never command text. The kernel enforces this in descendant processes.
function pathPattern(name: string) {
	return name.replaceAll(".", "[.]").replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
}

export function designShell(command: string) {
	const skills = canonical(join(dataDir(), "skills"));
	const names = privateNames.map(pathPattern).join("|");
	const profile = `(version 1)
(allow default)
(deny file-read* file-write*
 (regex #"/(${names})(/|$)")
 (regex #"/${pathPattern(scratch)}")
 (subpath (param "SKILLS")))
(deny file-write-unlink (literal (param "APP")) (regex #"/${pathPattern(".designrail")}$"))`;
	return [
		"/usr/bin/sandbox-exec",
		"-D",
		`SKILLS=${skills}`,
		"-D",
		`APP=${dirname(skills)}`,
		"-p",
		profile,
		"/bin/sh",
		"-c",
		command,
	];
}

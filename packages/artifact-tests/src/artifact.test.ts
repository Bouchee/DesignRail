import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { binaryArtifactName } from "@thinkrail/cli/artifact";
import { removeTree } from "@thinkrail/shared/removeTree";
import { binaryArtifactPath } from "./artifact";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) removeTree(root);
});

function packageDir(...files: string[]): string {
	const root = mkdtempSync(join(tmpdir(), "designrail-artifact-test-"));
	roots.push(root);
	for (const file of files) {
		const path = join(root, file);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "");
	}
	return root;
}

test("resolves an explicit CLI binary relative to the caller", () => {
	const root = packageDir("custom-binary");
	const explicit = relative(process.cwd(), join(root, "custom-binary"));
	expect(binaryArtifactPath(explicit)).toBe(join(root, "custom-binary"));
});

test("the default CLI binary path stays rooted at this repository", () => {
	const repo = resolve(import.meta.dir, "..", "..", "..");
	const result = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`import { binaryArtifactPath } from ${JSON.stringify(join(import.meta.dir, "artifact.ts"))}; console.log(binaryArtifactPath());`,
		],
		{ cwd: tmpdir(), stdout: "pipe" },
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString().trim()).toBe(
		join(repo, "apps", "cli", "dist", binaryArtifactName()),
	);
});

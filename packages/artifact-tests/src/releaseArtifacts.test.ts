import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const actionPath = resolve(import.meta.dir, "../../../.github/actions/build-binary/action.yml");
const action = Bun.YAML.parse(readFileSync(actionPath, "utf8")) as {
	outputs: Record<string, { description: string; value: string }>;
	runs: { steps: { id?: string; name?: string; run?: string; env?: Record<string, string> }[] };
};
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stampIdentity(channel: string) {
	const script = action.runs.steps.find(
		(step) => step.name === "Stamp shared release identity",
	)?.run;
	if (!script) throw new Error("release identity stamp script is missing");
	const root = mkdtempSync(join(tmpdir(), "designrail-release-stamp-"));
	roots.push(root);
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	mkdirSync(join(root, "packages/shared/src"), { recursive: true });
	writeFileSync(join(bin, "git"), "#!/bin/sh\necho abc1234\n", { mode: 0o755 });
	const result = Bun.spawnSync(["bash", "-c", script], {
		cwd: root,
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			VERSION: "1.2.3",
			CHANNEL: channel,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const versionPath = join(root, "packages/shared/src/version.ts");
	return {
		result,
		stamped: existsSync(versionPath) ? readFileSync(versionPath, "utf8") : undefined,
	};
}

test("release stamping contains only version, channel and commit", () => {
	const { result, stamped } = stampIdentity("stable");
	expect(result.exitCode).toBe(0);
	expect(stamped).toBe(
		[
			'export const version = "1.2.3";',
			'export const channel = "stable";',
			'export const commit = "abc1234";',
			"",
		].join("\n"),
	);
});

test.each(["dev", "unknown", ""])("release stamping refuses unsupported channel %j", (channel) => {
	const { result, stamped } = stampIdentity(channel);
	expect(result.exitCode).not.toBe(0);
	expect(stamped).toBeUndefined();
});

test("release builds contain no upstream telemetry keys or upload configuration", () => {
	expect(readFileSync(actionPath, "utf8").toLowerCase()).not.toContain("posthog");
	expect(readFileSync(actionPath, "utf8")).not.toContain("SOURCEMAPS_RELEASE");
});

test("release exports the verified CLI artifact", () => {
	expect(action.outputs).toEqual({
		"artifact-name": {
			description: "CLI artifact filename",
			value: `\${{ steps.resolve-cli.outputs.name }}`,
		},
		"artifact-path": {
			description: "CLI artifact path",
			value: `\${{ steps.resolve-cli.outputs.path }}`,
		},
	});
	expect(action.runs.steps.at(-1)?.run).toBe(
		`bun run smoke:binary "\${{ steps.resolve-cli.outputs.path }}"`,
	);
});

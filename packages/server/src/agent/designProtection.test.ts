import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunContext } from "@openai/agents";
import { saveWorkspaces } from "../persistence";
import { applyWorkspacePatch, type ToolGrant, workspaceTools } from "./sdkTools";

const original = process.env.THINKRAIL_DATA_DIR;
let cwd: string;
let grant: ToolGrant;
const reserved = [
	".requirements",
	".design-tasks",
	".generation",
	".selection",
	".workflow-input-a",
	".mcp-fixture",
	"nested/.mcp-cache",
	"app/design-mcp",
	".designrail/skills",
	"app/skills",
];
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "design protection-"));
	process.env.THINKRAIL_DATA_DIR = join(cwd, "app");
	saveWorkspaces([
		{
			id: "workspace",
			projectId: "project",
			name: "Test",
			branch: "test",
			baseBranch: "main",
			worktreePath: cwd,
		},
	]);
	grant = {
		workspaceId: "workspace",
		cwd,
		signal: new AbortController().signal,
		assertActive() {},
		protectDesignState: true,
	};
});
afterEach(() => {
	if (original === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = original;
	rmSync(cwd, { recursive: true, force: true });
});
test("approved patch checks absent paths, existing files and symlinked parents", () => {
	expect(() =>
		applyWorkspacePatch(grant, { path: ".mcp.json", diff: "+ok", original: null }),
	).not.toThrow();
	for (const dir of reserved) {
		const path = `${dir}/state`;
		expect(() => applyWorkspacePatch(grant, { path, diff: "+bad", original: null })).toThrow(
			"native design",
		);
		expect(existsSync(join(cwd, dir))).toBe(false);
		mkdirSync(join(cwd, dir), { recursive: true });
		writeFileSync(join(cwd, path), "saved");
		expect(() =>
			applyWorkspacePatch(grant, { path, diff: "@@\n-saved\n+bad", original: "saved" }),
		).toThrow("native design");
	}
	symlinkSync(join(cwd, ".design-tasks"), join(cwd, "alias"), "dir");
	expect(() =>
		applyWorkspacePatch(grant, { path: "alias/new/state", diff: "+bad", original: null }),
	).toThrow("native design");
	expect(applyWorkspacePatch(grant, { path: "notes/file", diff: "+ok", original: null })).toBe(
		"Updated notes/file",
	);
});

test.skipIf(process.platform !== "darwin")(
	"ordinary Bash enforces design paths in child processes before and after saves",
	async () => {
		const bash = workspaceTools(grant).find((t) => t.name === "bash");
		if (!bash) throw new Error("missing bash");
		const run = (command: string) =>
			bash.invoke(new RunContext(), JSON.stringify({ command, timeoutMs: 5000 }));
		expect(await run("echo ordinary > note")).toMatchObject({ ok: true });
		for (const dir of reserved) {
			expect(await run(`mkdir -p ${dir}`)).toMatchObject({ ok: false });
			expect(existsSync(join(cwd, dir))).toBe(false);
			mkdirSync(join(cwd, dir), { recursive: true });
			writeFileSync(join(cwd, dir, "state"), "saved");
			expect(await run(`sh -c 'echo bad > ${dir}/state'`)).toMatchObject({ ok: false });
			expect(await run(`cat ${dir}/state`)).toMatchObject({ ok: false });
			expect(await run(`mv ${dir} moved`)).toMatchObject({ ok: false });
			expect(readFileSync(join(cwd, dir, "state"), "utf8")).toBe("saved");
		}
		symlinkSync(join(cwd, ".design-tasks"), join(cwd, "alias"), "dir");
		expect(await run("echo bad > alias/state")).toMatchObject({ ok: false });
		expect(readFileSync(join(cwd, "note"), "utf8")).toBe("ordinary\n");
	},
);

test("MCP scratch files reject reads and sandbox deletion before execution", async () => {
	mkdirSync(join(cwd, ".mcp-cache"));
	writeFileSync(join(cwd, ".mcp-cache/state"), "saved");
	symlinkSync(join(cwd, ".mcp-cache"), join(cwd, "linked"), "dir");
	const read = workspaceTools(grant).find((tool) => tool.name === "read");
	const bash = workspaceTools(grant, () => {
		throw new Error("unexpected execution");
	}).find((tool) => tool.name === "bash");
	if (!read || !bash) throw new Error("missing workspace tools");
	for (const path of [".mcp-cache/state", "linked/state"]) {
		await expect(read.invoke(new RunContext(), JSON.stringify({ path }))).rejects.toThrow(
			"native design",
		);
		await expect(
			bash.invoke(new RunContext(), JSON.stringify({ command: `rm -- ${path}`, timeoutMs: 1000 })),
		).rejects.toThrow("native design");
	}
});

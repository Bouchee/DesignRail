import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { proposeDirections } from "../lib/directions.js";
import { runMcpSession } from "../lib/supervisor.js";
import { inspectProjectReadOnly } from "../lib/workflow.js";

function project(t) {
	const projectPath = mkdtempSync(join(tmpdir(), "directions-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	return {
		projectPath,
		signal: new AbortController().signal,
		inScope: () => true,
		prompt: "比较两种传动方案",
		title: "传动",
		directions: [
			{ title: "直驱", mechanism: "直接传动" },
			{ title: "带轮", mechanism: "带传动" },
		],
		confirmPreview: async () => true,
		chooseDirection: async () => 2,
	};
}
async function recover(projectPath) {
	return (
		await runMcpSession({ projectPath }, ({ callTool }) =>
			inspectProjectReadOnly(callTool, { projectPath }),
		)
	).value;
}

test("declining the preview leaves no project files even with forged approval fields", async (t) => {
	const input = project(t);
	const result = await proposeDirections({
		...input,
		explicitApproval: true,
		selectIndex: 1,
		confirmPreview: async () => false,
		chooseDirection: async () => assert.fail(),
	});
	assert.equal(result.code, "preview_declined");
	assert.deepEqual(readdirSync(input.projectPath), []);
});

test("declining the frozen decision keeps only the already approved preview", async (t) => {
	const input = project(t);
	const result = await proposeDirections({ ...input, chooseDirection: async () => null });
	assert.equal(result.code, "preview_only");
	const snapshot = await recover(input.projectPath);
	assert.equal(snapshot.tasks.tasks[0].version, result.version);
	assert.equal(snapshot.tasks.tasks[0].workflows.generation, null);
	assert.ok(!readdirSync(input.projectPath).includes(".generation"));
});

test("only the chosen frozen direction is staged and survives a fresh read-only session", async (t) => {
	const input = project(t);
	const result = await proposeDirections({
		...input,
		chooseDirection: async (card) => {
			assert.match(card.summary, /带传动/);
			assert.ok(!readdirSync(input.projectPath).some((n) => n.startsWith(".mcp-")));
			return 2;
		},
	});
	assert.equal(result.code, "staged");
	assert.equal(result.selected.title, "带轮");
	const snapshot = await recover(input.projectPath);
	const task = snapshot.tasks.tasks[0];
	assert.equal(task.design_task_id, result.taskId);
	assert.equal(task.version, result.version);
	assert.equal(task.workflows.generation.session_id, result.sessionId);
	const row = snapshot.hosts.scheme.sessions.find((row) => row.sessionId === result.sessionId);
	assert.equal(row.status.has_staged, true);
	assert.equal(row.status.has_pair, false);
});

test("a concurrent save invalidates the open choice and cannot be replayed", async (t) => {
	const input = project(t);
	let submitted;
	const result = await proposeDirections({
		...input,
		chooseDirection: async (card) => {
			const args = {
				design_task_id: card.taskId,
				preview_digest: card.digest,
				expected_task_version: card.version,
				select_index: 1,
				direction_id: card.directions[0].direction_id,
				message_text: "暂存方向 1",
			};
			const { value } = await runMcpSession(
				input,
				async ({ callTool }) => (await callTool("scheme_save_direction", args)).structuredContent,
			);
			assert.equal(value.saved, true);
			submitted = value;
			return 2;
		},
	});
	assert.equal(result.ok, false);
	assert.equal(result.code, "stale_task_version");
	const snapshot = await recover(input.projectPath);
	assert.equal(snapshot.tasks.tasks[0].version, submitted.version);
	assert.equal(snapshot.hosts.scheme.sessions.length, 1);
});

test("revoking write access while choosing leaves the approved preview unchanged", async (t) => {
	const input = project(t);
	let allowed = true;
	const result = await proposeDirections({
		...input,
		inScope: () => allowed,
		chooseDirection: async () => {
			allowed = false;
			return 1;
		},
	});
	assert.equal(result.code, "session_changed");
	const snapshot = await recover(input.projectPath);
	assert.equal(snapshot.tasks.tasks[0].workflows.generation, null);
	assert.ok(!readdirSync(input.projectPath).includes(".generation"));
});

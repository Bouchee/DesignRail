import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { proposeDirections } from "../lib/directions.js";
import { runMcpSession } from "../lib/supervisor.js";

function setup(t) {
	const projectPath = mkdtempSync(join(tmpdir(), "e3-preview-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	return {
		projectPath,
		prompt: "需要在台面上送进工件，空间还没量",
		title: "进给机构",
		directions: [
			{
				title: "滑台",
				mechanism: "沿导轨移动",
				prerequisites: ["直线净空"],
				tradeoffs: ["占地与行程互相制约"],
				limitations: ["不能转弯"],
				change_conditions: ["前方不能布置运动件"],
				missing_calculations: ["驱动力"],
			},
			{ title: "摆臂", mechanism: "绕铰轴回转" },
		],
		known_conditions: [{ statement: "台面进给", source_ref: "用户委托" }],
		assumptions: [{ statement: "可固定导轨", impact: "影响安装" }],
		open_items: [{ statement: "净空未知", affects: ["行程"] }],
		signal: new AbortController().signal,
		inScope: () => true,
		confirmPreview: async () => true,
		chooseDirection: async () => null,
	};
}

async function read(ctx, id) {
	const { value } = await runMcpSession(
		ctx,
		async ({ callTool }) =>
			(await callTool("scheme_tasks", { design_task_id: id })).structuredContent,
	);
	assert.equal(value.tasks.length, 1);
	return value.tasks[0];
}

test("a fresh connection recovers the actual tradeoffs, open items and change conditions", async (t) => {
	const ctx = setup(t);
	const out = await proposeDirections({
		...ctx,
		confirmPreview: async (data) => {
			assert.deepEqual(data.assumptions, ctx.assumptions);
			assert.deepEqual(data.directions[0].tradeoffs, ctx.directions[0].tradeoffs);
			return true;
		},
	});
	assert.equal(out.ok, true);
	assert.equal(out.code, "preview_only");
	const row = await read(ctx, out.taskId);
	assert.equal(row.preview_digest, out.previewDigest);
	assert.equal(row.preview_status, "pending");
	for (const fact of [
		"台面进给",
		"影响安装",
		"净空未知",
		"占地与行程互相制约",
		"前方不能布置运动件",
		"驱动力",
		"摆臂",
	])
		assert(row.preview_summary.includes(fact));
	assert.equal(row.workflows.generation, null);
});

test("reconsideration binds the same task and version and rejects a stale overwrite", async (t) => {
	const ctx = setup(t);
	const first = await proposeDirections(ctx);
	const repeat = {
		...ctx,
		taskId: first.taskId,
		version: first.version,
		prompt: "前面不能布置运动件",
		directions: [ctx.directions[1]],
	};
	const changed = await proposeDirections(repeat);
	assert.equal(changed.taskId, first.taskId);
	assert.equal(changed.version, first.version + 1);
	assert.notEqual(changed.previewDigest, first.previewDigest);
	const before = await read(ctx, first.taskId);
	assert.equal((await proposeDirections(repeat)).code, "stale_task_version");
	assert.deepEqual(await read(ctx, first.taskId), before);
	assert.equal((await proposeDirections({ ...ctx, taskId: first.taskId })).code, "invalid_task");
	assert.equal((await proposeDirections({ ...ctx, version: 3 })).code, "invalid_task");
});

test("changing site conditions keeps one task and the original history across reselection", async (t) => {
	const { explore } = await import("../lib/exploration.js");
	const ctx = setup(t);
	const first = await proposeDirections({ ...ctx, chooseDirection: async () => 1 });
	const taskId = first.taskId;
	const old = await read(ctx, taskId);
	const choices = [];
	const changed = {
		...ctx,
		prompt: "现场前方不能布置运动件，请撤销当前暂存，保留旧记录，按新条件再看。",
		choose: async (_, question) => {
			choices.push(question);
			return 1;
		},
	};
	const retired = await explore({ taskId, version: first.version, action: "retire" }, changed);
	assert.equal(retired.code, "retired", JSON.stringify(retired));
	const bound = await explore({ taskId, version: retired.version, action: "prepare" }, changed);
	assert.equal(bound.ok, true, JSON.stringify(bound));
	const next = await proposeDirections({
		...changed,
		taskId,
		version: bound.version,
		known_conditions: [{ statement: "前方无布置空间", source_ref: "现场补充" }],
		directions: [ctx.directions[1]],
		chooseDirection: async () => 1,
	});
	assert.equal(next.code, "staged", JSON.stringify(next));
	assert.equal(next.taskId, taskId);
	const view = await explore({ action: "inspect", taskId }, changed);
	assert.equal(view.tasks[0].version, next.version);
	assert.notEqual(view.tasks[0].preview_digest, old.preview_digest);
	assert.equal(view.preview_history[0].decision.status, "rejected");
	assert.equal(view.preview_history[0].retired_directions[0].preview_digest, old.preview_digest);
	assert.ok(view.preview_history[0].retired_directions[0].draft);
	assert.match(view.tasks[0].preview_summary, /前方无布置空间/);
	assert.equal(view.staged.length, 1);
	assert.equal(view.staged[0].title, "摆臂");
	assert.equal(choices.length, 2);
	const list = (
		await runMcpSession(
			ctx,
			async ({ callTool }) => (await callTool("scheme_tasks", {})).structuredContent,
		)
	).value;
	assert.equal(list.tasks.length, 1);
	assert.equal(list.tasks[0].workflows.requirements.session_id, bound.sessionId);
});

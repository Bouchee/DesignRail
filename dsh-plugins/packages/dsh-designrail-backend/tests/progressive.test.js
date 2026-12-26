import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pendingBinding, runChange } from "../lib/changes.js";
import { proposeDirections } from "../lib/directions.js";
import { explore } from "../lib/exploration.js";
import { runMcpSession } from "../lib/supervisor.js";

async function fixture(t) {
	const projectPath = mkdtempSync(join(tmpdir(), "progressive-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	const context = {
		projectPath,
		signal: new AbortController().signal,
		inScope: () => true,
		prompt: "比较进给方式",
		title: "进给机构",
		directions: [
			{ title: "滑台", mechanism: "直线前进" },
			{ title: "摆臂", mechanism: "绕轴转动" },
		],
		confirmPreview: async () => true,
		chooseDirection: async () => 1,
		choose: async () => assert.fail("Unexpected approval"),
	};
	const first = await proposeDirections(context);
	assert.equal(first.code, "staged", JSON.stringify(first));
	const inspect = () => explore({ action: "inspect", taskId: first.taskId }, context);
	const files = () =>
		readdirSync(projectPath, { recursive: true })
			.filter((n) => n.endsWith(".json"))
			.sort()
			.map((n) => [n, readFileSync(join(projectPath, n), "utf8")]);
	return { context, first, inspect, files };
}

test("partial saves persist only after approval and resume without a completed design", async (t) => {
	const { context, first, inspect, files } = await fixture(t);
	const { taskId, version } = first;
	const request = {
		taskId,
		version,
		action: "save",
		payload: JSON.stringify({
			candidates: [{ design_intent: "核对现场净空" }],
		}),
	};
	const initial = files();
	assert.equal(
		(await explore(request, { ...context, choose: async () => 0 })).code,
		"change_declined",
	);
	assert.deepEqual(files(), initial);
	const staged = await explore(request, {
		...context,
		choose: async (_id, _question, text) => {
			assert.deepEqual(files(), initial);
			assert.equal(JSON.parse(text).partial, true);
			return 1;
		},
	});
	assert.equal(staged.ok, true, JSON.stringify(staged));
	assert.equal(staged.code, "staged");
	assert.ok(staged.version > version);
	assert.ok(staged.missing.length);
	const beforeRepeat = files();
	const duplicate = await explore({ ...request, version: staged.version }, context);
	assert.deepEqual(duplicate, { ...staged, unchanged: true });
	assert.deepEqual(files(), beforeRepeat);
	const view = await inspect();
	assert.equal(view.tasks[0].version, staged.version);
	assert.equal(view.tasks[0].revision, 0);
	assert.equal(view.staged[0].direction_id, staged.directionId);
	assert.equal(view.staged[0].staged_digest, staged.stagedDigest);
	assert.equal(view.staged[0].draft.candidates[0].design_intent, "核对现场净空");
	assert.equal(view.design, undefined);
	assert.equal((await explore(request, context)).code, "stale_task");
	const rootOnly = await explore(
		{
			...request,
			version: staged.version,
			payload: JSON.stringify({ functions: view.contract.example.functions }),
		},
		{ ...context, choose: async () => 1 },
	);
	assert.equal(rootOnly.code, "staged", JSON.stringify(rootOnly));
	assert.equal((await inspect()).staged[0].draft.candidates[0].design_intent, "核对现场净空");
});

test("retire names all active directions and never authorizes a later or different decision", async (t) => {
	const { context, first, inspect, files } = await fixture(t);
	const { taskId, version } = first;
	const original = await inspect();
	const digest = original.staged[0].preview_digest;
	const request = { taskId, version, action: "retire" };
	const initial = files();
	assert.equal(
		(await explore(request, { ...context, choose: async () => 0 })).code,
		"change_declined",
	);
	assert.deepEqual(files(), initial);
	let scope = true;
	assert.equal(
		(
			await explore(request, {
				...context,
				inScope: () => scope,
				choose: async () => {
					scope = false;
					return 1;
				},
			})
		).code,
		"session_changed",
	);
	assert.deepEqual(files(), initial);
	const stale = await explore(request, {
		...context,
		choose: async () => {
			const { value } = await runMcpSession(
				context,
				async ({ callTool }) =>
					(
						await callTool("scheme_save_direction", {
							design_task_id: taskId,
							expected_task_version: version,
							select_index: 2,
							preview_digest: digest,
							message_text: "暂存第二项",
						})
					).structuredContent,
			);
			assert.ok(value.staged);
			return 1;
		},
	});
	assert.equal(stale.code, "stale_task");
	const current = await inspect();
	assert.equal(current.staged.length, 2);
	const result = await explore(
		{ ...request, version: current.tasks[0].version },
		{
			...context,
			prompt: "调整现场条件，重新探索",
			choose: async (_id, _question, text) => {
				const details = JSON.parse(text);
				assert.equal(details.staged.length, 2);
				for (const row of details.staged)
					assert.ok(row.preview_digest === digest && row.direction_id && row.staged_digest);
				return 1;
			},
		},
	);
	assert.equal(result.code, "retired", JSON.stringify(result));
	assert.equal(result.retired.length, 2);
	const after = await inspect();
	assert.deepEqual(after.staged, []);
	assert.equal(after.tasks[0].preview_status, "rejected");
	assert.equal(after.tasks[0].preview_digest, digest);
	assert.ok(after.tasks[0].preview_summary);
	const change = await explore(
		{ action: "prepare", taskId, version: result.version },
		{ ...context, prompt: "前方空间不足", choose: async () => 1 },
	);
	assert.equal(change.ok, true, JSON.stringify(change));
});

test("recording conditions leaves the draft intact, stale continuation fails, and selected progress can resume", async (t) => {
	const { context, first, inspect, files } = await fixture(t);
	const { taskId } = first;
	const approved = { ...context, choose: async () => 1 };
	const one = await explore(
		{
			taskId,
			version: first.version,
			action: "save",
			payload: JSON.stringify({
				candidates: [{ name: "侧置滑台", design_intent: "工作台进给" }],
			}),
		},
		approved,
	);
	assert.equal(one.code, "staged");
	const before = await inspect();
	assert.equal(before.staged[0].basis_changed, false);
	const prompt = "前方空间已占用";
	const newer = await explore(
		{ taskId, version: one.version, action: "prepare" },
		{ ...approved, prompt },
	);
	assert.ok(newer.ok, JSON.stringify(newer));
	const current = await inspect();
	assert.equal(current.staged[0].basis_changed, true);
	assert.equal(current.staged[0].staged_digest, before.staged[0].staged_digest);
	assert.equal(current.tasks[0].preview_digest, before.tasks[0].preview_digest);
	const req = {
		taskId,
		version: newer.version,
		action: "save",
		payload: JSON.stringify({
			candidates: [{ operating_principle: "从侧面进给", limitations: ["前方空间已占用"] }],
		}),
	};
	const untouched = files();
	assert.equal(
		(await explore(req, { ...context, choose: async () => null })).code,
		"change_declined",
	);
	assert.deepEqual(files(), untouched);
	const race = await explore(req, {
		...context,
		choose: async (_, _question, text) => {
			const detail = JSON.parse(text);
			assert.equal(detail.binding.changed, true);
			assert.deepEqual(detail.candidate, { name: "侧置滑台", operating_principle: "从侧面进给" });
			assert.equal(detail.current_basis.requirements_session_id, newer.sessionId);
			const update = await explore(
				{ taskId, version: newer.version, action: "prepare" },
				{ ...approved, prompt: "后方也有限制" },
			);
			assert.equal(update.ok, true);
			return 1;
		},
	});
	assert.equal(race.code, "stale_preview_source", JSON.stringify(race));
	const accepted = await explore(req, approved);
	assert.equal(accepted.code, "staged", JSON.stringify(accepted));
	const view = await inspect();
	assert.equal(view.staged[0].basis_changed, false);
	assert.equal(accepted.title, "侧置滑台");
	assert.equal(view.staged[0].title, before.staged[0].title);
	assert.equal(view.staged[0].draft.candidates[0].design_intent, "工作台进给");
	assert.deepEqual(view.staged[0].draft.candidates[0].limitations, ["前方空间已占用"]);
});

test("an interrupted prepare resumes only the approved project receipt and binds once", async (t) => {
	const { context, first, files } = await fixture(t);
	const { taskId, version } = first;
	const request = { taskId, version, action: "prepare" };
	let count = 0;
	const receipt = await runChange({
		...context,
		...request,
		inScope: () => ++count === 1,
		message: "新增现场要求",
	});
	assert.equal(receipt.pending, "scheme_task_bind", JSON.stringify(receipt));
	assert.deepEqual(receipt.completed, ["requirements_prepare"]);
	assert.ok(receipt.projectId);
	const events = [
		{ type: "tool/call", data: { name: "design_exploration", callId: "c1" } },
		{
			type: "tool/result",
			data: {
				message: {
					toolCallId: "c1",
					content: [
						{
							type: "text",
							text: JSON.stringify({ ...receipt, action: "prepare" }),
						},
					],
				},
			},
		},
	];
	assert.equal(pendingBinding(events, taskId, "other"), undefined);
	const before = files();
	const resume = {
		...context,
		session: { readEvents: async () => events },
		prompt: "补关联",
	};
	assert.equal(
		(await explore(request, { ...resume, choose: async () => 0 })).code,
		"change_declined",
	);
	assert.deepEqual(files(), before);
	const result = await explore(request, {
		...resume,
		choose: async (_id, _q, text) => {
			assert.equal(JSON.parse(text).pending_binding.sessionId, receipt.sessionId);
			return 1;
		},
	});
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.sessionId, receipt.sessionId);
	assert.deepEqual(result.context, receipt.context);
	assert.equal(result.version, version + 1);
	assert.deepEqual(
		files().filter(([path]) => path.includes(receipt.sessionId)),
		before.filter(([path]) => path.includes(receipt.sessionId)),
	);
});

test("discussion follows the requested operation regardless of wording and never grants a write", async (t) => {
	const { context, first, files } = await fixture(t);
	const { taskId, version } = first;
	const before = files();
	for (const prompt of [
		"批准保存只是举例，先看影响",
		"What if the travel changes?",
		"行程 Δs = +8 mm",
	]) {
		const result = await explore({ action: "impact", taskId, version }, { ...context, prompt });
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.impact.scope, "staged");
		assert.deepEqual(result.impact.findings, []);
		assert.deepEqual(files(), before);
	}
	const declined = await explore(
		{ action: "prepare", taskId, version },
		{
			...context,
			prompt: "批准保存",
			choose: async (_, _question, text) => {
				const { staged } = JSON.parse(text);
				assert.equal(staged.length, 1);
				assert.ok(staged[0].staged_digest);
				assert.equal(Object.hasOwn(staged[0], "draft"), false);
				return null;
			},
		},
	);
	assert.equal(declined.code, "change_declined");
	assert.deepEqual(files(), before);
});

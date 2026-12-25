import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runChange } from "../lib/changes.js";
import { proposeDirections } from "../lib/directions.js";
import { explore } from "../lib/exploration.js";
import { validationIssues } from "../lib/validation.js";

test("blocked diagnostics omit raw values, messages and unsafe fields", () => {
	const issue = {
		path: "/operations/0/definition",
		code: "invalid_definition",
	};
	assert.deepEqual(
		validationIssues({
			reason: "blocked",
			error: "private",
			issues: [
				{ ...issue, message: "private", value: "private" },
				{ ...issue, path: "private" },
				{ ...issue, code: "private text" },
			],
		}),
		{ issues: [issue] },
	);
});

test("changes require the current task and session before preparing the tank requirement", async (t) => {
	const projectPath = mkdtempSync(join(tmpdir(), "changes-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	const scope = {
		projectPath,
		signal: new AbortController().signal,
		inScope: () => true,
	};
	const { taskId, version } = await proposeDirections({
		...scope,
		prompt: "设计30 m³渣浆罐",
		title: "渣浆罐",
		directions: [{ title: "双层轴流桨", mechanism: "下层扫底，上层推动回流" }],
		confirmPreview: async () => true,
		chooseDirection: async () => 1,
	});
	const message = "停机后需要带沉积物重启";
	const request = { ...scope, taskId, version, message, action: "prepare" };
	assert.equal((await runChange({ ...request, version: version + 1 })).code, "stale_task");
	assert.equal((await runChange({ ...request, inScope: () => false })).code, "session_changed");
	const prepared = await runChange(request);
	assert.equal(prepared.ok, true, JSON.stringify(prepared));
	assert.deepEqual(prepared.completed, ["requirements_prepare", "scheme_task_bind"]);
	assert.equal((await runChange(request)).code, "stale_task");
	const { operation_example: op, segments, draft_template } = prepared.context;
	const segment_id = segments[0].segment_id;
	const d = op.definition;
	Object.assign(d, {
		statement: message,
		subject: "渣浆罐",
		content_role: "known_condition",
		raw_requirement_refs: [segment_id],
	});
	d.parameter.label = "重启条件";
	Object.assign(d.value, {
		raw_text: message,
		type: "qualitative",
		normalized: message,
		unit: null,
		normalization_status: "preserved",
	});
	op.sources = [{ segment_id, quote: message }];
	const blocked = await runChange({
		...request,
		version: prepared.version,
		action: "apply",
		draft: {
			...draft_template,
			operations: [{ ...op, definition: { ...d, transformation_basis: "private" } }],
		},
	});
	assert.equal(blocked.code, "blocked");
	assert.deepEqual(blocked.completed, []);
	assert.deepEqual(blocked.issues, [
		{
			path: "/operations/0/definition/transformation_basis",
			code: "unexpected_transformation_basis",
		},
	]);
	let approvals = 0;
	const applied = await runChange({
		...request,
		version: prepared.version,
		action: "apply",
		inScope: () => ++approvals === 1,
		draft: { ...draft_template, operations: [op] },
	});
	assert.ok(applied.presentationId, JSON.stringify(applied));
	assert.equal(applied.ok, false, JSON.stringify(applied));
	assert.equal(applied.pending, "scheme_impact");
	assert.deepEqual(applied.completed, ["requirements_apply"]);
	const retry = await explore({ action: "impact", taskId, version: applied.version }, scope);
	assert.equal(retry.ok, true, JSON.stringify(retry));
	assert.deepEqual(retry.completed, ["scheme_impact"]);
	assert.equal(retry.impact.status, "discussion");
	assert.equal(retry.impact.scope, "staged");
	assert.deepEqual(retry.impact.findings, []);
	const recovered = await explore({ action: "inspect", taskId }, scope);
	assert.deepEqual(recovered.requirements, applied.requirements);
	assert.equal(recovered.requirements.length, 1);
	assert.equal(recovered.requirements[0].statement, message);
	assert.equal(recovered.requirements[0].status, "provisional");
	const [source] = recovered.user_inputs;
	assert.equal(source.requirement_id, recovered.requirements[0].requirement_id);
	assert.equal(source.raw_text, message);
	assert.equal(source.parameter.role, "user_input");
	assert.deepEqual(source.parameter.source_refs, [source.source_ref]);
});

test("a question without requirements survives reopening and binds only the correct short answer", async (t) => {
	const projectPath = mkdtempSync(join(tmpdir(), "questions-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	const scope = {
		projectPath,
		signal: new AbortController().signal,
		inScope: () => true,
	};
	const message = "轴转速待定";
	const { taskId, version } = await proposeDirections({
		...scope,
		prompt: message,
		title: "轴系",
		directions: [{ title: "直驱", mechanism: "直接传递转矩" }],
		confirmPreview: async () => true,
		chooseDirection: async () => null,
	});
	const change = (action, version, prompt, draft) =>
		explore(
			{ action, taskId, version, payload: JSON.stringify(draft) },
			{ ...scope, prompt, choose: async () => 1 },
		);
	const first = await change("prepare", version, message);
	assert.equal(first.ok, true, JSON.stringify(first));
	const question = "请给出轴转速（rpm）";
	const unresolved = {
		question,
		detail: message,
		target_requirement_ids: [],
		kind: "missing",
		responsible_party: "user",
		impact: "影响驱动选型",
		next_action: "补充转速",
		blocks_handoff: true,
		carry_forward_condition: null,
		sources: [{ segment_id: first.context.segments[0].segment_id, quote: message }],
	};
	const asked = await change("apply", first.version, message, {
		...first.context.draft_template,
		unresolved_items: [unresolved],
	});
	assert.equal(asked.ok, true, JSON.stringify(asked));
	assert.deepEqual(asked.requirements, []);
	assert.equal(asked.questions?.length, 1, JSON.stringify(asked));
	const [stored] = asked.questions;
	assert.ok(stored.question_id);
	assert.equal(stored.question, question);
	assert.deepEqual(stored.target_requirement_ids, []);
	assert.equal(stored.blocks_handoff, true);
	const reopened = await explore({ action: "inspect", taskId }, scope);
	assert.deepEqual(reopened.questions, asked.questions);
	const answer = await change("prepare", asked.version, "100");
	assert.deepEqual(answer.context.questions, asked.questions);
	const op = first.context.operation_example;
	const segment_id = answer.context.segments.find((s) => s.text === "100").segment_id;
	Object.assign(op, {
		op: "answer",
		question_id: "invented",
		sources: [{ segment_id, quote: "100" }],
		reason: "用户补充转速",
		impact: "需确认转速",
	});
	Object.assign(op.definition, {
		subject: "轴",
		statement: "100",
		content_role: "design_goal",
		raw_requirement_refs: [segment_id],
	});
	op.definition.parameter.label = "转速";
	Object.assign(op.definition.value, {
		raw_text: "100 rpm",
		normalized: 100,
		unit: "rpm",
	});
	const apply = () =>
		change("apply", answer.version, "100", {
			...answer.context.draft_template,
			operations: [op],
		});
	const invalid = await apply();
	assert.equal(invalid.ok, false);
	assert.equal(invalid.code, "blocked");
	assert.deepEqual(invalid.completed, []);
	op.question_id = stored.question_id;
	const accepted = await apply();
	assert.equal(accepted.ok, true, JSON.stringify(accepted));
	assert.deepEqual(accepted.questions, []);
	assert.equal(accepted.requirements.length, 1);
});

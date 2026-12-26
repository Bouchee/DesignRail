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
	const result = await proposeDirections({
		...input,
		chooseDirection: async () => null,
	});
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

test("a staged direction requires approval and a single candidate before it becomes revisable", async (t) => {
	const { explore } = await import("../lib/exploration.js");
	const context = project(t);
	const { taskId, version } = await proposeDirections(context);
	const info = await explore({ action: "inspect", taskId }, context);
	assert.equal(info.tasks[0].taskId, taskId);
	assert.equal(info.staged[0].title, "带轮");
	for (const action of ["prepare", "apply"]) {
		const declined = await explore(
			{
				action,
				taskId,
				version,
				...(action === "apply" ? { payload: "{}" } : {}),
			},
			{ ...context, choose: async () => null },
		);
		assert.equal(declined.code, "change_declined");
	}
	const request = {
		taskId,
		version,
		action: "save",
		payload: JSON.stringify(info.contract.example),
	};
	assert.equal(
		(await explore(request, { ...context, choose: async () => null })).code,
		"change_declined",
	);
	assert.equal(
		(await explore({ ...request, payload: "{}" }, context)).code,
		"one_candidate_required",
	);
	const approved = {
		...context,
		choose: async (_id, _label, detail) => {
			assert.equal(JSON.parse(detail).direction.select_index, 2);
			return 1;
		},
	};
	const noApproval = {
		...context,
		choose: async () => assert.fail("Invalid input must not require approval"),
	};
	const emptyConditions = { ...info.contract.example, conditions: {} };
	const malformed = await explore(
		{ ...request, payload: JSON.stringify(emptyConditions) },
		noApproval,
	);
	assert.equal(malformed.code, "invalid_arguments");
	assert.deepEqual(malformed.issues, [{ path: "/draft/conditions", rule: "minProperties" }]);
	const invalid = structuredClone(info.contract.example);
	invalid.functions[0].role = "required";
	invalid.functions[0].source_requirement_ids = [];
	const rejected = await explore({ ...request, payload: JSON.stringify(invalid) }, noApproval);
	assert.equal(rejected.code, "invalid_design");
	assert.deepEqual(rejected.issues[0], {
		code: "REQUIREMENT_SOURCE_REQUIRED",
		path: "/functions/" + invalid.functions[0].function_id,
	});
	const saved = await explore(request, approved);
	assert.equal(saved.code, "saved", JSON.stringify(saved));
	assert.equal(saved.title, info.contract.example.candidates[0].name);
	assert.equal(saved.revision, 1);
	const reopened = await explore({ action: "inspect", taskId }, context);
	assert.equal(reopened.design.schemes[0].concept_scheme_id, saved.candidateId);
	assert.equal(reopened.design.schemes[0].name, saved.title);
	assert.equal((await explore(request, approved)).code, "stale_task");
	const snapshot = await recover(context.projectPath);
	assert.equal(snapshot.tasks.tasks[0].version, saved.version);
	assert.equal(snapshot.hosts.scheme.sessions[0].status.has_staged, false);
});

test("field diagnostics drop raw messages, values and invalid paths", async () => {
	const { validationIssues } = await import("../lib/validation.js");
	const issue = {
		path: "/analyses/0/evidence/0/conditions",
		rule: "VAL_REQUIRED_FIELD_MISSING",
	};
	assert.deepEqual(
		validationIssues({
			code: "invalid_stage",
			message: "private",
			issues: [
				{ ...issue, value: "private" },
				{ path: "secret", rule: "invalid" },
			],
		}),
		{ issues: [issue] },
	);
	assert.deepEqual(
		validationIssues({
			code: "invalid_arguments",
			path: "/draft",
			rule: "type",
			message: "private",
		}),
		{ issues: [{ path: "/draft", rule: "type" }] },
	);
	assert.deepEqual(validationIssues({ code: "invalid_design", message: "[{" }), {});
});

test("multiple staged directions require a unique target and preserve the remaining draft", async (t) => {
	const { explore } = await import("../lib/exploration.js");
	const context = project(t);
	const first = await proposeDirections(context);
	const taskId = first.taskId;
	const inspect = () => explore({ action: "inspect", taskId }, context);
	const initial = await inspect();
	const { value } = await runMcpSession(
		context,
		async ({ callTool }) =>
			(
				await callTool("scheme_save_direction", {
					design_task_id: taskId,
					preview_digest: initial.staged[0].preview_digest,
					select_index: 1,
					message_text: "也暂存第一项",
					expected_task_version: first.version,
				})
			).structuredContent,
	);
	assert.equal(value.staged_directions.length, 2);
	const { staged, contract } = await inspect();
	const [one, two] = staged.sort((a, b) => a.select_index - b.select_index);
	const save = {
		action: "save",
		taskId,
		version: value.version,
		payload: JSON.stringify(contract.example),
	};
	const noDecision = { ...context, choose: async () => assert.fail() };
	assert.equal((await explore(save, noDecision)).code, "direction_required");
	assert.equal(
		(await explore({ ...save, directionId: "dir-" + "0".repeat(32) }, noDecision)).code,
		"unknown_direction",
	);
	const approved = {
		...context,
		choose: async (_id, _label, detail) => {
			assert.equal(JSON.parse(detail).direction.direction_id, two.direction_id);
			return 1;
		},
	};
	const saved = await explore({ ...save, directionId: two.direction_id }, approved);
	assert.equal(saved.code, "saved", JSON.stringify(saved));
	const after = await inspect();
	assert.deepEqual(after.staged, [one]);
	assert.equal(after.design.schemes.length, 1);
	assert.equal(after.design.schemes[0].concept_scheme_id, saved.candidateId);
	const other = await explore(
		{ ...save, version: saved.version, directionId: one.direction_id },
		{ ...context, choose: async () => 1 },
	);
	assert.equal(other.code, "saved", JSON.stringify(other));
	assert.notEqual(other.candidateId, saved.candidateId);
	const done = await inspect();
	assert.deepEqual(done.staged, []);
	assert.deepEqual(
		done.design.schemes.map((c) => c.concept_scheme_id),
		[saved.candidateId, other.candidateId],
	);

	const allow = { ...context, choose: async () => 1 };
	const bound = await explore({ action: "prepare", taskId, version: other.version }, allow);
	assert.ok(bound.ok, JSON.stringify(bound));
	const revised = await explore(
		{
			action: "revise",
			taskId,
			version: bound.version,
			payload: JSON.stringify({
				candidate_id: saved.candidateId,
				expected_revision: done.design.revision,
				revision_input: {
					kind: "structure",
					reason: "更正名称",
					edits: [{ path: ["name"], value: "弹性导向梁" }],
				},
			}),
		},
		{ ...allow, prompt: "将第一个已保存方案更名为弹性导向梁" },
	);
	assert.ok(revised.ok, JSON.stringify(revised));
	const { design } = await inspect();
	assert.equal(design.revision, done.design.revision + 1);
	assert.equal(revised.revision, design.schemes[0].revision);
	assert.equal(design.schemes[0].name, "弹性导向梁");
	assert.deepEqual(design.schemes[1], done.design.schemes[1]);
});

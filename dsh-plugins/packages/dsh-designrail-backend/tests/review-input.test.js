import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { proposeDirections } from "../lib/directions.js";
import { currentImpact, prepareReviewInput } from "../lib/review-input.js";

const text = (text) => ({ type: "text", text });
const event = (type, data = {}) => ({ type, data: { turn: 1, ...data } });
function conversation(report = "待补条件") {
	return [
		event("turn/start"),
		event("user/message", { source: { kind: "user" }, content: [text("保存第二项")] }),
		event("user/message", {
			source: { kind: "runtime-context" },
			content: [text("private runtime")],
		}),
		event("assistant/message", { message: { content: [text("intermediate")] } }),
		event("assistant/message", {
			message: { content: [{ type: "reasoning", text: "hidden reasoning" }, text(report)] },
		}),
		event("turn/end", { reason: { kind: "completed" } }),
	];
}
function input(events, projectPath) {
	return prepareReviewInput({
		projectPath,
		session: { readEvents: async () => events },
		signal: new AbortController().signal,
	});
}
test("only public task and final report are bound; unrelated plugin records do not invalidate", async () => {
	const events = conversation();
	const result = await input(events);
	assert.equal(result.report, "待补条件");
	assert.equal(result.publicTask, "保存第二项");
	assert.equal(result.projectBound, false);
	assert.doesNotMatch(JSON.stringify(result), /private runtime|hidden reasoning|intermediate/);
	for (const row of result.evidence) {
		assert.equal(row.required, true);
		assert.equal(row.sha256, createHash("sha256").update(row.text).digest("hex"));
	}
	assert.equal((await input([...events, event("plugin/record")])).version, result.version);
	assert.notEqual((await input(conversation("改稿"))).version, result.version);
});
test("no review of interrupted, running, unsupported or credential-bearing reports", async () => {
	const events = conversation();
	await assert.rejects(input(events.slice(0, -1)), /review_not_ready/);
	await assert.rejects(
		input([...events.slice(0, -1), event("turn/end", { reason: { kind: "aborted" } })]),
		/review_not_ready/,
	);
	await assert.rejects(input(conversation("Bearer abcdefghijk")), /review_sensitive_content/);
	events[1].data.content.push({ type: "image" });
	await assert.rejects(input(events), /review_unsupported_content/);
});
test("only tasks with a verified engineering tool link are sent to review", async (t) => {
	const projectPath = mkdtempSync(join(tmpdir(), "review-input-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	const proposal = {
		projectPath,
		prompt: "比较方向",
		directions: [
			{ title: "导板", mechanism: "分流" },
			{ title: "拨轮", mechanism: "间歇推送" },
		],
		open_items: [{ statement: "箱宽", affects: ["间隙"] }],
		signal: new AbortController().signal,
		inScope: () => true,
		confirmPreview: async () => true,
		chooseDirection: async () => 1,
	};
	const linked = await proposeDirections({ ...proposal, title: "纸盒分流" });
	const other = await proposeDirections({ ...proposal, title: "其他任务" });
	assert(linked.ok && other.ok);
	const events = conversation();
	events.splice(
		3,
		0,
		event("tool/call", { name: "design_propose_directions", callId: "id" }),
		event("tool/result", {
			message: {
				toolCallId: "id",
				content: [text(JSON.stringify({ ...linked, debug: "private detail" }))],
			},
		}),
		event("tool/result", {
			message: { toolCallId: "forged", content: [text(JSON.stringify(other))] },
		}),
	);
	const result = await input(events, projectPath);
	assert.equal(result.projectBound, true);
	const project = JSON.parse(result.evidence.find((e) => e.id === "project").text);
	assert.equal(project.tasks.length, 1);
	assert.equal(project.tasks[0].taskId, linked.taskId);
	assert.equal(project.tasks[0].generation.staged, true);
	assert.equal(project.tasks[0].generation.directions.length, 1);
	assert.ok(project.tasks[0].generation.directions[0].draft);
	assert.equal(project.tasks[0].preview.directions[1].title, "拨轮");
	assert.equal(project.tasks[0].preview.open_items[0].statement, "箱宽");
	assert.equal(project.tasks[0].scheme_set, null);
	assert.equal(project.tasks[0].generation.directions[0].title, "导板");
	assert.equal(project.tasks[0].generation.directions[0].select_index, 1);
	assert.doesNotMatch(JSON.stringify(result), /private detail|其他任务/);
	assert.equal((await input(events, projectPath)).version, result.version);
	events[4].data.message.content = [
		text(JSON.stringify({ ...linked, previewDigest: other.previewDigest })),
	];
	await assert.rejects(input(events, projectPath));

	const fresh = { ...proposal, title: "新任务", chooseDirection: async () => null };
	const old = await proposeDirections(fresh);
	assert(old.ok);
	events[4].data.message.content = [text(JSON.stringify(old))];
	const initial = await input(events, projectPath);
	const next = await proposeDirections({
		...fresh,
		taskId: old.taskId,
		version: old.version,
		title: "改向",
	});
	assert(next.ok, next.code);
	const updated = await input(events, projectPath);
	assert.notEqual(updated.version, initial.version);
	const [task] = JSON.parse(updated.evidence.find((e) => e.id === "project").text).tasks;
	assert.equal(task.preview.title, "改向");
	assert.deepEqual(
		task.preview_history.map((p) => p.title),
		["新任务"],
	);
});

test("plugin feedback is never a user instruction or new evidence", async () => {
	const events = conversation();
	const original = await input(events);
	events.push(
		event("turn/start", { turn: 2 }),
		event("user/message", {
			turn: 2,
			id: "message",
			source: { kind: "designrail-review", attemptId: "attempt" },
			content: [text("feedback")],
		}),
		event("assistant/message", { turn: 2, message: { content: [text("修订后的报告")] } }),
		event("turn/end", { turn: 2, reason: { kind: "completed" } }),
	);
	const revised = await input(events);
	assert.equal(revised.publicTask, original.publicTask);
	assert.deepEqual(revised.evidence, original.evidence);
	assert.equal(revised.report, "修订后的报告");
	assert.equal(revised.repair.messageId, "message");
	assert.notEqual(revised.version, original.version);
});

test("current impact binds task, snapshots, scheme and candidate revisions and analysis", () => {
	const generation = { path: "g", sha256: "g1" },
		requirements = {
			path: ".requirements/session-0123456789abcdef/snapshots/" + "a".repeat(32) + ".json",
			sha256: "a".repeat(64),
		};
	const row = {
		design_task_id: "t",
		workflows: {
			generation: { revision: 2, snapshot_ref: generation },
			requirements: {
				session_id: "session-0123456789abcdef",
				snapshot_ref: requirements,
			},
		},
	};
	const schemes = [{ concept_scheme_id: "c", revision: 1, analyses: [{ analysis_id: "a" }] }];
	const finding = {
		candidate_id: "c",
		candidate_revision: 1,
		analysis_id: "a",
		status: "review_required",
		reason: "需复核",
		changed_refs: ["parameter:mass"],
		missing_basis: ["核对范围"],
	};
	const impact = {
		design_task_id: "t",
		hypothetical: false,
		scheme_revision: 2,
		conflicts: [],
		snapshots: { generation, requirements },
		findings: [{ ...finding, debug: "private" }],
	};
	assert.deepEqual(currentImpact(row, schemes, impact), {
		hypothetical: false,
		scheme_revision: 2,
		conflicts: [],
		findings: [finding],
	});
	for (const patch of [
		{ hypothetical: true },
		{ design_task_id: "other" },
		{ scheme_revision: 3 },
		{
			snapshots: {
				generation,
				requirements: {
					path: requirements.path.replace("a".repeat(32), "b".repeat(32)),
					sha256: "b".repeat(64),
				},
			},
		},
		{
			snapshots: {
				generation,
				requirements: { ...requirements, path: requirements.path.replace("abcdef", "fedcba") },
			},
		},
		{ snapshots: { generation, requirements: { ...requirements, sha256: "old" } } },
		{ findings: [{ ...finding, candidate_revision: 2 }] },
		{ findings: [{ ...finding, analysis_id: "missing" }] },
	]) {
		assert.throws(
			() => currentImpact(row, schemes, { ...impact, ...patch }),
			/review_evidence_unavailable/,
		);
	}
});

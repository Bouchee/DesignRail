import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { executeReview } from "../lib/review-engine.js";

const root = process.env.DESIGNRAIL_REVIEW_ROOT;
const hash = (text) => createHash("sha256").update(text).digest("hex");
const report = "第二方向已保存。";
const text = "候选修订号 1。";
const evidence = { id: "state", source: "project.json", sha256: hash(text), text, required: true };
const input = { publicTask: "保存第二个方向", report, evidence: [evidence] };
const key = "review-test-no-network";
const configure = () =>
	Object.assign(process.env, {
		DESIGNRAIL_REVIEW_BASE_URL: "https://fixture.invalid/v1",
		DESIGNRAIL_REVIEW_MODEL: "fixture",
		DESIGNRAIL_REVIEW_API_KEY: key,
	});
test("review is unavailable without a trusted root or secure endpoint", async () => {
	configure();
	const env = process.env;
	try {
		env.DESIGNRAIL_REVIEW_ROOT = "relative";
		await assert.rejects(executeReview(input), /^Error: review_unavailable$/);
		env.DESIGNRAIL_REVIEW_BASE_URL = "http://fixture.invalid";
		if (root) env.DESIGNRAIL_REVIEW_ROOT = root;
		await assert.rejects(executeReview(input), /^Error: review_unavailable$/);
		await assert.rejects(
			executeReview({ ...input, signal: AbortSignal.abort() }),
			/^Error: review_cancelled$/,
		);
	} finally {
		if (root) env.DESIGNRAIL_REVIEW_ROOT = root;
		else delete env.DESIGNRAIL_REVIEW_ROOT;
	}
});
test("installed SDK reviews exact evidence, refuses forgery and hides transport errors", {
	skip: !root && "Set DESIGNRAIL_REVIEW_ROOT to an installed review package",
}, async (t) => {
	configure();
	let calls = 0;
	const verdict = { status: "pass", summary: "与已保存记录一致。", findings: [] };
	t.mock.method(globalThis, "fetch", async (url, opts) => {
		calls++;
		assert.equal(String(url), "https://fixture.invalid/v1/responses");
		assert.equal(opts.redirect, "error");
		const req = JSON.parse(opts.body);
		assert.equal(req.model, "fixture");
		assert.equal(opts.body.includes(key), false);
		assert.equal(opts.body.includes(report), true);
		assert.equal(opts.body.includes(text), true);
		if (calls === 3) throw new Error(key);
		return Response.json({
			id: "resp_1",
			object: "response",
			status: "completed",
			output: [
				{
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "submit_review",
					status: "completed",
					arguments: JSON.stringify(verdict),
				},
			],
		});
	});
	const result = await executeReview(input);
	assert.deepEqual(result, {
		...verdict,
		reportDigest: "sha256:" + hash(report),
		evidence: [{ id: evidence.id, source: evidence.source, sha256: evidence.sha256 }],
	});
	await assert.rejects(
		executeReview({ ...input, evidence: [{ ...evidence, text: "changed" }] }),
		/^Error: review_failed$/,
	);
	assert.equal(calls, 1);
	verdict.status = "revise";
	verdict.findings.push({
		kind: "error",
		location: "正文",
		basis: "原任务",
		difference: "缺记录",
		action: "补充记录",
	});
	assert.equal((await executeReview(input)).status, "revise");
	await assert.rejects(executeReview(input), /^Error: review_failed$/);
	assert.equal(calls, 3);
});

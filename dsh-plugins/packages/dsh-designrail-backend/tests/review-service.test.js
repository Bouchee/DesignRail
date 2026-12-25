import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { ReportReviews } from "../lib/review-service.js";

function fixture() {
	const session = {};
	const data = new Map();
	const evidence = [{ id: "project", source: "project.json", sha256: "a".repeat(64) }];
	const input = {
		publicTask: "核对候选",
		report: "方案尚未确认",
		version: "v1",
		evidence,
		projectBound: true,
	};
	const result = {
		status: "pass",
		summary: "ok",
		findings: [],
		evidence,
		reportDigest: "sha256:" + createHash("sha256").update(input.report).digest("hex"),
	};
	const handlers = {
		resolve: () => ({ session, projectPath: process.cwd() }),
		records: async () => ({
			get: (key) => data.get(key),
			put: (key, value) => data.set(key, value),
		}),
		prepare: async () => ({ ...input }),
		execute: async () => result,
	};
	const start = () => {
		const reviews = new ReportReviews(handlers);
		const request = (action, version) => reviews.request({ sessionId: "session", action, version });
		return { reviews, request };
	};
	return { start, input, result, handlers, data };
}

test("only trusted execution persists; report and evidence changes invalidate it", async () => {
	const { start, input, handlers, result } = fixture();
	const { request } = start();
	assert.equal((await request("inspect")).status, "ready");
	assert.equal((await request("submit", "v0")).status, "stale");
	const row = await request("submit", "v1");
	assert.equal(row.status, "running");
	await setImmediate();
	assert.equal((await start().request("inspect")).status, "pass");
	input.version = "v2";
	assert.equal((await request("inspect")).status, "stale");
	result.status = "incomplete";
	await request("submit", "v2");
	await setImmediate();
	assert.equal((await request("inspect")).status, "incomplete");
	handlers.execute = async () => ({ ...result, status: "pass", reportDigest: "forged" });
	const second = start();
	await second.request("submit", "v2");
	await setImmediate();
	assert.equal((await second.request("inspect")).status, "failed");
});
test("late model outputs cannot override cancellation, scope revocation or revision", async () => {
	for (const condition of ["cancel", "revoke", "revise", "shutdown"]) {
		const { start, handlers, input, result } = fixture();
		const pending = Promise.withResolvers();
		let access = true,
			calls = 0;
		const resolve = handlers.resolve;
		handlers.resolve = () => (access ? resolve() : null);
		handlers.execute = () => {
			calls++;
			return pending.promise;
		};
		const { request, reviews } = start();
		const row = await request("submit", "v1");
		await setImmediate();
		assert.equal((await request("submit", "v1")).attemptId, row.attemptId);
		assert.equal(calls, 1);
		if (condition === "cancel") {
			assert.equal((await request("cancel", "other")).status, "stale");
			assert.equal((await request("cancel", "v1")).status, "cancelled");
		}
		if (condition === "revoke") access = false;
		if (condition === "revise") input.version = "v2";
		if (condition === "shutdown") reviews.close();
		pending.resolve(result);
		await setImmediate();
		access = true;
		assert.equal(
			(await start().request("inspect")).status,
			["cancel", "shutdown"].includes(condition) ? "cancelled" : "stale",
		);
	}
});
test("missing task evidence, executor errors and project access never pass", async () => {
	const { start, handlers, input } = fixture();
	input.projectBound = false;
	for (const status of ["incomplete", "unavailable", "failed"]) {
		if (status !== "incomplete")
			handlers.execute = async () => {
				throw new Error(status === "unavailable" ? "review_unavailable" : "provider details");
			};
		const { request } = start();
		await request("submit", "v1");
		await setImmediate();
		const verdict = await request("inspect");
		assert.equal(verdict.status, status);
		assert(!JSON.stringify(verdict).includes("provider details"));
	}
	handlers.resolve = () => null;
	assert.equal((await start().request("submit", "v1")).status, "unavailable");
});

test("a damaged host record cannot turn an unverified report into a pass", async () => {
	const { start, input, data } = fixture();
	const { request } = start();
	const pending = await request("submit", "v1");
	await setImmediate();
	const [[key, valid]] = data;
	assert.equal((await request("submit", "v1")).attemptId, pending.attemptId);
	for (const damage of [
		{ ok: false },
		{ evidence: [] },
		{ attemptId: null },
		{ findings: [{}] },
		{ summary: "" },
		{ evidence: [{ ...valid.evidence[0], sha256: "b".repeat(64) }] },
	]) {
		data.set(key, { ...valid, ...damage });
		assert.equal((await request("inspect")).status, "failed");
	}
	input.projectBound = false;
	data.set(key, valid);
	assert.equal((await request("inspect")).status, "failed");
});

test("return feedback to the original agent once and bind only its replacement report", async () => {
	for (const final of ["pass", "revise", "incomplete", "changed", "cancel"]) {
		const { start, input, handlers, result } = fixture();
		const seen = [];
		let repairs = 0;
		handlers.execute = async ({ report }) => {
			seen.push(report);
			const status = seen.length === 1 ? "revise" : final;
			return {
				...result,
				status,
				summary: "check",
				findings: status === "pass" ? [] : [{ action: "correct" }],
				reportDigest: "sha256:" + createHash("sha256").update(report).digest("hex"),
			};
		};
		handlers.repair = async ({ review, attemptId }) => {
			repairs++;
			assert.equal(review.findings[0].action, "correct");
			if (final === "cancel") await request("cancel", "v1");
			if (final === "changed") input.publicTask = "different task";
			input.repair = { turn: 2, messageId: "followup", attemptId };
			input.report = "完整修订稿";
			input.version = "v2";
			return input.repair;
		};
		const { request } = start();
		const row = await request("submit", "v1");
		await setImmediate();
		const restored = await start().request("inspect");
		assert.equal(repairs, 1);
		if (["changed", "cancel"].includes(final)) {
			assert.equal(seen.length, 1);
			assert.notEqual(restored.status, "pass");
			continue;
		}
		assert.deepEqual(seen, ["方案尚未确认", "完整修订稿"]);
		assert.equal(restored.status, final);
		assert.equal(restored.phase, "recheck");
		assert.equal(restored.initialReview.reportDigest, row.reportDigest);
		assert.notEqual(restored.reportDigest, row.reportDigest);
		assert.equal((await start().request("submit", "v2")).attemptId, row.attemptId);
		assert.equal(repairs, 1);
	}
});

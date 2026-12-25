import assert from "node:assert/strict";
import test from "node:test";
import { repairReport } from "../lib/review-followup.js";

function setup() {
	const events = [];
	const controller = new AbortController();
	const session = {
		get seq() {
			return events.length;
		},
		readEvents: async (a, b) => events.slice(a, b),
	};
	const state = { calls: 0, masked: false, guard: null };
	const agent = {
		session,
		status: "idle",
		inbox: { nextTurn: [], nextStep: [], remove: () => false },
		ctx: {
			tools: {
				restrict(filter) {
					assert.deepEqual(filter, { allow: [] });
					state.masked = true;
					return () => {
						state.masked = false;
					};
				},
				guard(fn) {
					state.guard = fn;
					return () => {
						state.guard = null;
					};
				},
			},
		},
		followup(message) {
			state.calls++;
			assert(state.masked && state.guard());
			events.push(
				{ type: "turn/start", data: { turn: 7 } },
				{ type: "user/message", data: message },
				...["runtime-context", "skill-catalog", "time-context"].map((kind) => ({
					type: "user/message",
					data: { source: { kind } },
				})),
			);
		},
		async whenIdle() {
			events.push(
				{
					type: "assistant/message",
					data: { turn: 7, message: { content: [{ type: "text", text: "修订后完整报告" }] } },
				},
				{ type: "turn/end", data: { turn: 7, reason: { kind: "completed" } } },
			);
		},
	};
	return {
		events,
		controller,
		state,
		request: {
			agent,
			session,
			attemptId: "a",
			signal: controller.signal,
			review: {
				status: "revise",
				summary: "证据过期",
				findings: [{ action: "修订" }],
				report: "private ignored",
			},
		},
	};
}
test("one tool-free correction is correlated to a plugin message rather than user consent", async () => {
	const { events, state, request } = setup();
	const result = await repairReport(request);
	assert.deepEqual(state, { calls: 1, masked: false, guard: null });
	const msg = events[1].data;
	assert.deepEqual(msg.source, { kind: "designrail-review", attemptId: "a" });
	assert.equal(msg.id, result.messageId);
	assert.equal(result.turn, 7);
	assert(!msg.content[0].text.includes("private ignored"));
	assert(Object.isFrozen(msg.source));
});
test("pending work and unbound sessions cannot initiate a repair", async () => {
	for (const mutate of [
		(r) => (r.agent.status = "running"),
		(r) => (r.agent.session = {}),
		(r) => r.agent.inbox.nextTurn.push({}),
		(r) => (r.review.status = "pass"),
	]) {
		const { request, state } = setup();
		mutate(request);
		await assert.rejects(repairReport(request));
		assert.equal(state.calls, 0);
	}
});
test("foreign input, interrupted reports and mismatched message identity invalidate the correction", async () => {
	for (const change of [
		(e) => e.splice(2, 0, { type: "user/message", data: { source: { kind: "user" } } }),
		(e) => (e[1].data = { ...e[1].data, id: "other" }),
		(e) => (e.at(-1).data.reason.kind = "cancelled"),
		(e) => e.push({ type: "tool/call" }),
	]) {
		const { request, events, state } = setup();
		const idle = request.agent.whenIdle;
		request.agent.whenIdle = async () => {
			await idle();
			change(events);
		};
		await assert.rejects(repairReport(request), /review_stale/);
		assert.equal(state.masked, false);
	}
});
test("abort cancels only the active correction and preserves queued work", async () => {
	const { request, controller, state } = setup();
	const done = Promise.withResolvers();
	request.agent.cancel = (cause, opts) => {
		assert.deepEqual(cause, { kind: "user" });
		assert.deepEqual(opts, { keepInbox: true });
		done.resolve();
	};
	request.agent.whenIdle = async () => {
		request.agent.status = "running";
		controller.abort();
		await done.promise;
	};
	await assert.rejects(repairReport(request), { name: "AbortError" });
	assert.equal(state.masked, false);
});

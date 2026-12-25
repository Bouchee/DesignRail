import assert from "node:assert/strict";
import test from "node:test";
import { guardEngineeringProfile, restrictEngineeringAgents } from "../lib/engineering-profile.js";

const expected = ["design_propose_directions", "design_review_pending", "design_exploration"];

test("the engineering profile guards dispatch without any interactive service", () => {
	let guard;
	guardEngineeringProfile({
		inject(keys, install) {
			assert.deepEqual(keys, ["tools"]);
			install({
				tools: {
					guard(fn) {
						guard = fn;
					},
				},
			});
		},
	});
	for (const name of expected) assert.equal(guard({ name }), undefined);
	for (const name of [
		"bash",
		"read",
		"run_code",
		"plugin_manager",
		"design_new",
		"scheme_decide",
	]) {
		assert.equal(typeof guard({ name }), "string");
	}
});

test("existing and later agents receive one visibility mask each and release it on disposal", () => {
	const events = {};
	let dispose;
	const active = new Set();
	function agent(id) {
		return {
			ctx: {
				tools: {
					restrict({ allow }) {
						assert.deepEqual(allow, expected);
						assert(!active.has(id));
						active.add(id);
						return () => assert(active.delete(id));
					},
				},
			},
		};
	}
	const old = agent(1);
	const fresh = agent(2);
	restrictEngineeringAgents({
		agents: { list: () => [old] },
		effect(fn) {
			dispose = fn();
		},
		on(name, fn) {
			events[name] = fn;
		},
	});
	assert.deepEqual([...active], [1]);
	events["agent/created"]({ agent: old });
	events["agent/created"]({ agent: fresh });
	assert.deepEqual([...active], [1, 2]);
	events["agent/disposed"]({ agent: old });
	assert.deepEqual([...active], [2]);
	dispose();
	assert.equal(active.size, 0);
});

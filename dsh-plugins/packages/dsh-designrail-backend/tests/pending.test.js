import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	adoptionFacts,
	adoptionGroups,
	formatPresentation,
	parseAdoptionView,
	reviewPending,
} from "../lib/pending.js";

// Stop the distribution's real protocol replay immediately before the requested decision.
function fixture(t, host) {
	const projectPath = mkdtempSync(join(tmpdir(), "pending-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	const sessionId = execFileSync(
		process.env.DESIGNRAIL_MCP_PYTHON,
		[
			"-E",
			"-s",
			"-B",
			"-X",
			"utf8",
			"-c",
			`import os,sys,asyncio
from pathlib import Path
from mcp import ClientSession,StdioServerParameters
from mcp.client.stdio import stdio_client
server=os.environ["DESIGNRAIL_MCP_SERVER_PY"]
sys.path.insert(0,str(Path(server).parent/"examples"))
import replay
class Stop(Exception): pass
async def main():
 params=StdioServerParameters(command=sys.executable,args=["-E","-s","-B",server,"--project",sys.argv[1]])
 async with stdio_client(params) as streams,ClientSession(*streams) as s:
  await s.initialize()
  call=s.call_tool
  async def tap(name,args):
   if name==sys.argv[2]+'_decide':
    print(args['session_id']);raise Stop
   return await call(name,args)
  s.call_tool=tap
  try: await replay.replay(s,True)
  except Stop: pass
asyncio.run(main())
`,
			projectPath,
			host,
		],
		{ encoding: "utf8", timeout: 60000 },
	).trim();
	return {
		projectPath,
		sessionId,
		host,
		signal: new AbortController().signal,
		inScope: () => true,
		prompt: "请展示待确认内容。",
	};
}
test("baseline refusal, explicit confirmation, stale concurrent selection and replay", async (t) => {
	const input = fixture(t, "requirements");
	const decline = await reviewPending({ ...input, sessionId: undefined, choose: async () => null });
	assert.equal(decline.code, "decision_declined");
	const stale = await reviewPending({
		...input,
		choose: async (id, _q, detail) => {
			assert.equal(id, "baseline");
			assert.ok(detail.includes(input.sessionId));
			const result = await reviewPending({ ...input, choose: async () => 1 });
			assert.equal(result.action, "confirm");
			assert.match(result.receiptDigest, /^sha256:[0-9a-f]{64}$/);
			return 1;
		},
	});
	assert.equal(stale.code, "stale_presentation");
	const again = await reviewPending({ ...input, choose: async () => assert.fail() });
	assert.equal(again.code, "no_pending_decision");
});
for (const [purpose, action] of ["review", "analysis", "authorize_selection"].entries()) {
	test("scheme " + action + " requires the selected set", async (t) => {
		const input = fixture(t, "scheme");
		const chosen = [];
		const result = await reviewPending({
			...input,
			choose: async (id, _q, _detail, labels) => {
				if (id === "purpose") return purpose + 1;
				if (!chosen.length) {
					chosen.push(labels[2]);
					return 2;
				}
				if (purpose === 2 && chosen.length === 1) {
					assert.equal(labels.length, 2);
					chosen.push(labels[1]);
					return 1;
				}
				return labels.length - 1;
			},
		});
		assert.equal(result.action, action, JSON.stringify(result));
		assert.deepEqual(result.candidateIds, chosen);
	});
}
test("policy confirmation cannot select a winner; selection binds the ranked alternative", async (t) => {
	const input = fixture(t, "selection");
	const policy = await reviewPending({
		...input,
		choose: async (id) => {
			assert.equal(id, "policy");
			return 1;
		},
	});
	assert.equal(policy.action, "policy");
	assert.equal(policy.scope, "conditional");
	let second;
	const result = await reviewPending({
		...input,
		choose: async (id, _q, _detail, labels) => {
			assert.equal(id, "selection");
			second = labels[2];
			return 2;
		},
	});
	assert.equal(result.action, "selection");
	assert.equal(result.scope, "conditional");
	assert.deepEqual(result.candidateIds, [second]);
});

test("frozen display preserves numeric tokens and punctuation inside strings", () => {
	const text = '{"a":[9007199254740993,15.0,9.5e-10],"b":"a, \\"[]{}: b"}';
	const detail = formatPresentation(text);
	assert.deepEqual(JSON.parse(detail), JSON.parse(text));
	assert.ok(detail.includes("\n    9007199254740993,\n    15.0,\n    9.5e-10"));
});

test("specialist targets stay with their candidate, requirement and conclusion", async () => {
	const row = {
		candidate_key: "part",
		mechanical_scope: {},
		conclusion: "source-A",
		adopted_targets: [{ requirement_ref: "r1", target_ref: "x" }],
	};
	const check = (requirement_ref, target_ref) => ({
		requirement_ref,
		target_ref,
		conclusions: [row, { ...row, mechanical_scope: null }, { ...row, candidate_key: "other" }],
	});
	const view = {
		design: { schemes: [{ local_key: "part", concept_scheme_id: "c1" }] },
		check_report: {
			candidate_checks: [
				{
					local_key: "part",
					requirement_results: [
						check("r1", "x"),
						check("r1", "y"),
						check("r1", "z"),
						check("r2", "x"),
					],
				},
			],
		},
	};
	const group = (requirement_ref, ...targets) => ({
		candidate_id: "c1",
		conclusion: "source-A",
		requirement_ref,
		targets,
	});
	assert.deepEqual(adoptionGroups(view), [group("r1", "y", "z"), group("r2", "x")]);
	assert.deepEqual(adoptionGroups(view, true), [group("r1", "x")]);
});

test("adoption returns only bound source values and distinguishes verdict from target status", () => {
	const adoption = {
		candidate_id: "c",
		requirement_ref: "r",
		targets: ["a", "b"],
		conclusion: "tool:1",
	};
	const candidate = {
		local_key: "k",
		concept_scheme_id: "c",
		name: "Pump",
		analyses: [{ analysis_id: "p", subject: "Pressure" }],
	};
	const source = {
		candidate_key: "k",
		analysis_id: "p",
		conclusion: "tool:1",
		status: "pass",
		unit: "Pa",
		mechanical_scope: { criterion: { direction: "min", unit: "kPa", value: 12 } },
		adopted_targets: adoption.targets.map((target_ref) => ({ target_ref, requirement_ref: "r" })),
	};
	const rows = adoption.targets.map((target_ref) => ({
		target_ref,
		requirement_ref: "r",
		status: "unknown",
		conclusions: [{ ...source, conclusion: "other", status: "fail" }, source],
	}));
	const view = {
		design: { schemes: [candidate] },
		check_report: { candidate_checks: [{ local_key: "k", requirement_results: rows }] },
	};
	const data = parseAdoptionView(
		JSON.stringify(view)
			.replaceAll('"unit":"Pa"', '"value":9007199254740993,"unit":"Pa"')
			.replaceAll('"value":12', '"limit":15.0,"value":12'),
	);
	const facts = adoptionFacts(data, adoption);
	assert.deepEqual(facts, {
		candidateName: "Pump",
		subject: "Pressure",
		value: "9007199254740993",
		unit: "Pa",
		limit: "15.0",
		limitUnit: "kPa",
		direction: "min",
		verdict: "pass",
		targets: [
			{ id: "a", status: "unknown" },
			{ id: "b", status: "unknown" },
		],
	});
	const item = data.check_report.candidate_checks[0].requirement_results[1].conclusions[1];
	item.value = "2";
	assert.equal(adoptionFacts(data, adoption), null);
	item.adopted_targets = [];
	assert.equal(adoptionFacts(data, adoption), null);
	delete source.mechanical_scope.criterion.unit;
	const partial = adoptionFacts(parseAdoptionView(JSON.stringify(view)), adoption);
	assert.equal(partial.limit, "12");
	assert.equal(partial.limitUnit, "Pa");
	assert.equal(partial.value, null);
});

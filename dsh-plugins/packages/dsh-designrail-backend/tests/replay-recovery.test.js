import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runMcpWithAudit } from "../lib/supervisor.js";
import { extractD52Summary, inspectProjectReadOnly, readViewPages } from "../lib/workflow.js";

const PYTHON = process.env.DESIGNRAIL_MCP_PYTHON;
const SERVER_PY = process.env.DESIGNRAIL_MCP_SERVER_PY;

// Run the synthetic D5.2 replay (--selection) inside an isolated temp project, then verify read-only recovery via our Node supervisor.
test("inspectProjectReadOnly recovers populated D5.2 tasks, eligibility, conditional selection, and paginated read_view without writing", async () => {
	const proj = mkdtempSync(join(tmpdir(), "dr-replay-"));
	try {
		const pyScript = `
import asyncio, json, sys
from pathlib import Path
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
sys.path.insert(0, str(Path(${JSON.stringify(SERVER_PY)}).parent / "examples"))
import replay

async def run():
    params = StdioServerParameters(command=sys.executable, args=["-E", "-s", "-B", "-X", "utf8", ${JSON.stringify(SERVER_PY)}, "--project", ${JSON.stringify(proj)}])
    async with stdio_client(params) as streams, ClientSession(*streams) as session:
        await session.initialize()
        out = await replay.replay(session, selection=True)
        print(json.dumps(out, ensure_ascii=False))

asyncio.run(run())
`;
		const raw = execFileSync(PYTHON, ["-E", "-s", "-B", "-X", "utf8", "-c", pyScript], {
			encoding: "utf8",
			timeout: 60_000,
		});
		const seeded = JSON.parse(raw.trim().split("\n").at(-1));
		assert.equal(seeded.synthetic, true);
		assert.equal(seeded.selection_gate, "conditional");
		assert.match(seeded.design_task_id, /^dt-[0-9a-f]{16}$/);

		const { value, teardown } = await runMcpWithAudit(
			{ projectPath: proj, timeoutMs: 20_000 },
			async ({ callTool }) => {
				const snapshot = await inspectProjectReadOnly(callTool, { projectPath: proj });
				const schemeEntry = snapshot.hosts.scheme.sessions.find(
					(s) => s.sessionId === seeded.generation_session_id,
				);
				const ref = schemeEntry?.status?.presentation_ref;
				let viewPage = null;
				if (ref?.path && ref.sha256) {
					viewPage = await readViewPages(callTool, "scheme", {
						sessionId: seeded.generation_session_id,
						path: ref.path,
						sha256: ref.sha256,
					});
				}
				const d52 = extractD52Summary(
					viewPage?.ok
						? [{ host: "scheme", sessionId: seeded.generation_session_id, text: viewPage.text }]
						: [],
					snapshot.hosts,
				);
				return { snapshot, ref, viewPage, d52 };
			},
		);

		assert.equal(value.snapshot.ok, true);
		assert.equal(value.snapshot.compatible, true);
		assert.equal(value.snapshot.actualCatalogVersion, "2.8.0");
		assert.equal(value.snapshot.tasks.persistence_ready, true);
		assert.ok(value.snapshot.tasks.tasks.some((t) => t.design_task_id === seeded.design_task_id));
		assert.equal(value.snapshot.delivery.status, "unverified");
		assert.equal(value.snapshot.delivery.controlledPass, false);
		assert.equal(value.d52.candidates.length, 2);
		assert.ok(
			value.d52.candidates.every(
				(c) =>
					c.eligibility === "conditional" &&
					c.eligibilityConsistent === true &&
					c.schemaVersion === "2.2",
			),
		);
		assert.ok(
			value.d52.candidates.every((c) =>
				c.requirements.some(
					(r) =>
						r.evidenceStatus === "estimate" &&
						r.numericStatus === "satisfied" &&
						r.status === "unknown",
				),
			),
		);
		assert.equal(value.d52.selections.length, 1);
		assert.equal(value.d52.selections[0].selectionScope, "conditional");
		assert.equal(value.d52.selections[0].selectionGate, "conditional");
		assert.equal(value.d52.selections[0].formalHandoffAllowed, false);
		assert.ok(value.d52.selections[0].risks.length > 0);
		assert.equal(teardown.groupReaped, true);
		assert.equal(teardown.scratchRemoved, true);
	} finally {
		rmSync(proj, { recursive: true, force: true });
	}
});

test("extractD52Summary keeps missing or inconsistent eligibility and selection gates unknown", () => {
	const mismatchedPreview = {
		host: "scheme",
		sessionId: "session-mismatch",
		text: JSON.stringify({
			candidate_refs: [{ concept_scheme_id: "cand-1", revision: 1, local_key: "k1" }],
			design: {
				document_schema_version: "2.2",
				candidate_eligibility: [
					{ concept_scheme_id: "cand-1", revision: 1, status: "eligible", reasons: [] },
				],
			},
			check_report: {
				candidate_checks: [
					{
						local_key: "k1",
						eligibility: "blocked",
						requirement_results: [{ requirement_ref: "req-1" }],
					},
				],
			},
		}),
	};
	const hosts = {
		selection: {
			sessions: [
				{
					sessionId: "sel-bad",
					status: {
						phase: "completed",
						selection_scope: "conditional",
						selection_gate: "valid",
						risks: ["risk-a"],
					},
				},
				{ sessionId: "sel-missing", status: { phase: "completed" } },
			],
		},
	};
	const out = extractD52Summary([mismatchedPreview], hosts);
	assert.equal(out.candidates[0].eligibility, "unknown");
	assert.equal(out.candidates[0].eligibilityConsistent, false);
	assert.equal(out.candidates[0].requirements[0].evidenceStatus, "unknown");
	assert.equal(out.selections[0].gateConsistent, false);
	assert.equal(out.selections[0].selectionGate, "unknown");
	assert.equal(out.selections[0].formalHandoffAllowed, false);
	assert.equal(out.selections[1].selectionScope, "unknown");
	assert.equal(out.selections[1].formalHandoffAllowed, false);
});

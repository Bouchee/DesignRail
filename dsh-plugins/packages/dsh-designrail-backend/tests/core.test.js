import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BoundedDiagnosticBuffer, redactText } from "../lib/redact.js";
import { runMcpWithAudit } from "../lib/supervisor.js";
import {
	canonicalJson,
	checkCapabilitiesVersion,
	computeExpectedInputDigest,
	EXPECTED_MCP_CATALOG_VERSION,
	validateGuardedWrite,
} from "../lib/validation.js";

test("redactText hides bearer tokens, sk keys, kv secrets, and secret env vars", () => {
	const secretEnv = { MY_API_TOKEN: "supersecretvalue12345" };
	const out = redactText(
		"Authorization: Bearer abc.def-123 api_key=xyz999 sk-1234567890abcdef supersecretvalue12345",
		secretEnv,
	);
	assert.doesNotMatch(out, /abc\.def-123/);
	assert.doesNotMatch(out, /xyz999/);
	assert.doesNotMatch(out, /sk-1234567890abcdef/);
	assert.doesNotMatch(out, /supersecretvalue12345/);
	assert.match(out, /\[REDACTED\]/);
});

test("BoundedDiagnosticBuffer caps output at configured bytes and preserves tail", () => {
	const buf = new BoundedDiagnosticBuffer(32);
	buf.push("A".repeat(20));
	buf.push("B".repeat(25));
	const text = buf.text({});
	assert.match(text, /\[truncated to last 32 bytes\]/);
	assert.ok(text.endsWith("B".repeat(25)));
	assert.equal(buf.bytes, 32);
});

test("canonicalJson sorts keys recursively, stays compact, and keeps non-ASCII", () => {
	const encoded = canonicalJson({ b: "搅拌", a: { z: 1, m: [true, null] } });
	assert.equal(encoded, '{"a":{"m":[true,null],"z":1},"b":"搅拌"}');
});

test("computeExpectedInputDigest matches design-mcp README SHA-256 contract", () => {
	const msg = "启动优选";
	const baseline = { b: 2, a: "基线" };
	const schemes = { d: 4, c: ["方案1"] };
	const expected = createHash("sha256")
		.update('["启动优选",{"a":"基线","b":2},{"c":["方案1"],"d":4}]', "utf8")
		.digest("hex");
	assert.equal(computeExpectedInputDigest(msg, baseline, schemes), expected);
});

test("checkCapabilitiesVersion accepts matching catalog_version and refuses mismatch", () => {
	assert.equal(
		checkCapabilitiesVersion({ ok: true, catalog_version: EXPECTED_MCP_CATALOG_VERSION })
			.compatible,
		true,
	);
	const mismatch = checkCapabilitiesVersion({ ok: true, catalog_version: "9.9.9" });
	assert.equal(mismatch.compatible, false);
	assert.equal(mismatch.reason, "version_mismatch");
	const missing = checkCapabilitiesVersion({ ok: true });
	assert.equal(missing.compatible, false);
	assert.equal(missing.reason, "missing_catalog_version");
});

test("validateGuardedWrite enforces explicitApproval and strict digests", () => {
	const validSha = "a".repeat(64);
	assert.equal(
		validateGuardedWrite({
			operation: "scheme_save_direction",
			explicitApproval: false,
			previewDigest: validSha,
			selectIndex: 1,
			expectedTaskVersion: 0,
		}).code,
		"approval_required",
	);
	assert.equal(
		validateGuardedWrite({
			operation: "scheme_save_direction",
			explicitApproval: true,
			selectIndex: 1,
			expectedTaskVersion: 0,
		}).code,
		"invalid_preview_digest",
	);
	assert.equal(
		validateGuardedWrite({
			operation: "scheme_save_direction",
			explicitApproval: true,
			previewDigest: validSha,
			selectIndex: 0,
			expectedTaskVersion: 0,
		}).code,
		"invalid_select_index",
	);
	assert.equal(
		validateGuardedWrite({
			operation: "scheme_save_direction",
			explicitApproval: true,
			previewDigest: validSha,
			selectIndex: 1,
			expectedTaskVersion: 2,
		}).ok,
		true,
	);
	assert.equal(
		validateGuardedWrite({
			operation: "selection_start",
			explicitApproval: true,
			expectedInputDigest: "sha256:" + validSha,
		}).code,
		"invalid_expected_input_digest",
	);
	assert.equal(
		validateGuardedWrite({
			operation: "selection_start",
			explicitApproval: true,
			expectedInputDigest: validSha,
		}).ok,
		true,
	);
});

test("runMcpWithAudit runs design_capabilities + scheme_tasks and cleans pgid and scratch", async () => {
	const proj = mkdtempSync(join(tmpdir(), "dr-unit-"));
	try {
		const res = await runMcpWithAudit(
			{ projectPath: proj, timeoutMs: 20_000 },
			async ({ callTool }) => {
				const caps = await callTool("design_capabilities", {});
				const tasks = await callTool("scheme_tasks", {});
				return { caps: caps.structuredContent, tasks: tasks.structuredContent };
			},
		);
		assert.equal(res.value.caps.ok, true);
		assert.equal(res.value.caps.catalog_version, EXPECTED_MCP_CATALOG_VERSION);
		assert.ok(res.value.caps.available.includes("scheme_review_evidence"));
		assert.equal(res.value.tasks.ok, true);
		assert.equal(res.value.tasks.persistence_ready, true);
		assert.equal(res.teardown.groupReaped, true);
		assert.equal(res.teardown.scratchRemoved, true);
		assert.deepEqual(
			readdirSync(proj).filter((n) => n.startsWith(".mcp-")),
			[],
		);
	} finally {
		rmSync(proj, { recursive: true, force: true });
	}
});

test("runMcpWithAudit cleans pgid and scratch on abort and never deletes sibling scratch dirs", async () => {
	const proj = mkdtempSync(join(tmpdir(), "dr-abort-"));
	const otherScratch = join(proj, ".mcp-00000000000000000000000000000000");
	writeFileSync(otherScratch, "keep");
	const controller = new AbortController();
	let teardown = null;
	try {
		await assert.rejects(() =>
			runMcpWithAudit(
				{
					projectPath: proj,
					timeoutMs: 20_000,
					signal: controller.signal,
					onTeardown: (t) => {
						teardown = t;
					},
				},
				async () => {
					controller.abort();
					await new Promise((resolve) => setTimeout(resolve, 1000));
				},
			),
		);
		assert.equal(teardown.groupReaped, true);
		assert.equal(teardown.scratchRemoved, true);
		assert.deepEqual(readdirSync(proj), [".mcp-00000000000000000000000000000000"]);
	} finally {
		rmSync(proj, { recursive: true, force: true });
	}
});

test("runMcpWithAudit refuses symlink to file as project path", async () => {
	const root = mkdtempSync(join(tmpdir(), "dr-sym-"));
	const file = join(root, "not-a-dir");
	const link = join(root, "link");
	writeFileSync(file, "x");
	symlinkSync(file, link);
	try {
		await assert.rejects(() => runMcpWithAudit({ projectPath: link }, async () => null));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("invalid MCP paths fail before creating scratch files", async () => {
	const projectPath = mkdtempSync(join(tmpdir(), "designrail-paths-"));
	try {
		for (const [pythonPath, serverPy] of [
			["python", "/server.py"],
			["/python", "server.py"],
		]) {
			await assert.rejects(
				runMcpWithAudit({ projectPath, pythonPath, serverPy }, async () => null),
				/absolute paths/,
			);
		}
		assert.deepEqual(readdirSync(projectPath), []);
	} finally {
		rmSync(projectPath, { recursive: true, force: true });
	}
});

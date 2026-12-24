import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classifyExportKind, verifyControlledDelivery } from "../lib/delivery.js";
import { redactText, truncateUtf8 } from "../lib/redact.js";
import { PrivateOutputStore } from "../lib/store.js";
import { latestBindingFromRecords } from "../lib/workflow.js";

const sha256 = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

test("redactText masks credentialed URLs, query tokens, headers, and long tokens", () => {
	const out = redactText(
		'https://user:pass@example.com/api?access_token=abc123&ok=1 Authorization: Basic dXNlcjpwYXNz "api_key":"secret-99" token=xyz123',
		{},
	);
	assert.doesNotMatch(out, /:pass@/);
	assert.doesNotMatch(out, /abc123/);
	assert.doesNotMatch(out, /dXNlcjpwYXNz/);
	assert.doesNotMatch(out, /secret-99/);
	assert.doesNotMatch(out, /xyz123/);
	assert.match(out, /ok=1/);
});

test("truncateUtf8 keeps multi-byte CJK code points intact", () => {
	const text = "搅拌设计方案测试";
	const res = truncateUtf8(text, 7);
	assert.equal(res.truncated, true);
	assert.equal(res.text, "搅拌");
	assert.ok(!res.text.includes("\uFFFD"));
});

test("PrivateOutputStore redacts, hashes, paginates, and bounds entry count", () => {
	const store = new PrivateOutputStore({ maxEntries: 2, maxEntryBytes: 1024 });
	const first = store.put("tool_a", { token: "secret-token-value", body: "搅拌输出".repeat(10) });
	assert.doesNotMatch(first.preview, /secret-token-value/);
	const page1 = store.read(first.id, 0, 25);
	assert.equal(page1.eof, false);
	const page2 = store.read(first.id, page1.nextOffset, 4096);
	assert.equal(page2.eof, true);
	assert.equal(page1.text + page2.text, first.preview);

	store.put("tool_b", "b");
	store.put("tool_c", "c");
	assert.equal(store.read(first.id), null);
});

test("verifyControlledDelivery checks file binding without accepting self-certified review", () => {
	const root = mkdtempSync(join(tmpdir(), "dr-deliv-"));
	try {
		const dir = join(root, ".designrail/context", "design-reviews", "attempt-1");
		mkdirSync(dir, { recursive: true });
		const report = "# 交付报告\n内容";
		const receipt =
			JSON.stringify({
				status: "pass",
				attemptId: "attempt-1",
				reportDigest: sha256(report),
				evidence: "private",
			}) + "\n";
		writeFileSync(join(dir, "delivery.md"), report);
		writeFileSync(join(dir, "receipt.json"), receipt);

		const base = {
			id: "attempt-1",
			reportPath: ".designrail/context/design-reviews/attempt-1/delivery.md",
			receiptPath: ".designrail/context/design-reviews/attempt-1/receipt.json",
			reportDigest: sha256(report),
			receiptDigest: sha256(receipt),
		};

		assert.deepEqual(verifyControlledDelivery(root, base), {
			status: "unverified",
			reason: "no_trusted_review_executor",
			controlledPass: false,
		});
		for (const [status, expected] of [
			["revise", "needs_revision"],
			["interrupted", "interrupted"],
		]) {
			const data = JSON.stringify({ ...JSON.parse(receipt), status });
			writeFileSync(join(dir, "receipt.json"), data);
			const result = verifyControlledDelivery(root, {
				...base,
				receiptDigest: sha256(data),
				reviewStatus: "pass",
			});
			assert.equal(result.status, expected);
			assert.equal(result.controlledPass, false);
			assert.ok(!("receipt" in result));
		}
		assert.equal(verifyControlledDelivery(root, base).reason, "receipt_digest_mismatch");
		for (const change of [{ attemptId: "other" }, { reportDigest: sha256("other") }]) {
			const data = JSON.stringify({ ...JSON.parse(receipt), ...change });
			writeFileSync(join(dir, "receipt.json"), data);
			assert.equal(
				verifyControlledDelivery(root, { ...base, receiptDigest: sha256(data) }).reason,
				"receipt_binding_mismatch",
			);
		}
		writeFileSync(join(dir, "receipt.json"), receipt);

		// Tamper report
		writeFileSync(join(dir, "delivery.md"), report + " TAMPERED");
		const tampered = verifyControlledDelivery(root, base);
		assert.equal(tampered.status, "rejected");
		assert.equal(tampered.controlledPass, false);

		// Symlink receipt
		const symDir = join(root, ".designrail/context", "design-reviews", "attempt-2");
		mkdirSync(symDir, { recursive: true });
		writeFileSync(join(symDir, "delivery.md"), report);
		symlinkSync(join(dir, "receipt.json"), join(symDir, "receipt.json"));
		const symCheck = verifyControlledDelivery(root, {
			id: "attempt-2",
			reportPath: ".designrail/context/design-reviews/attempt-2/delivery.md",
			receiptPath: ".designrail/context/design-reviews/attempt-2/receipt.json",
			reportDigest: sha256(report),
			receiptDigest: sha256(receipt),
		});
		assert.equal(symCheck.status, "rejected");
		assert.equal(symCheck.reason, "receipt_symlink_or_non_file");

		// Ordinary JSON export is never controlled pass (including D5.3 data_export shape)
		assert.equal(classifyExportKind(null), null);
		assert.equal(classifyExportKind({ ok: false }), null);
		assert.equal(classifyExportKind({ ok: true }).controlledPass, false);
		assert.equal(
			classifyExportKind({ ok: true, review_pair_sha256: "a".repeat(64) }).controlledPass,
			false,
		);
		assert.equal(classifyExportKind({ ok: true }).reviewStatus, "unverified");
		const d53Export = classifyExportKind({
			ok: true,
			export_kind: "data_export",
			revision: 6,
			independent_review: { status: "unknown" },
		});
		assert.equal(d53Export.exportKind, "data_export");
		assert.equal(d53Export.revision, 6);
		assert.equal(d53Export.controlledPass, false);
		assert.equal(d53Export.reviewStatus, "unknown");
		const d53PrevPass = classifyExportKind({
			ok: true,
			export_kind: "data_export",
			revision: 6,
			independent_review: { status: "pass", report_available: false, review_revision: 6 },
		});
		assert.equal(d53PrevPass.controlledPass, false);
		assert.equal(d53PrevPass.reportAvailable, false);
		assert.equal(d53PrevPass.reviewRevision, 6);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("latestBindingFromRecords picks highest seq matching binding type", () => {
	const latest = latestBindingFromRecords([
		{ seq: 2, type: "plugin:designrail/binding", data: { taskId: "dt-0000000000000001" } },
		{ seq: 5, type: "plugin:other/event", data: { taskId: "ignored" } },
		{ seq: 4, type: "plugin:designrail/binding", data: { taskId: "dt-0000000000000002" } },
	]);
	assert.equal(latest.seq, 4);
	assert.equal(latest.data.taskId, "dt-0000000000000002");
});

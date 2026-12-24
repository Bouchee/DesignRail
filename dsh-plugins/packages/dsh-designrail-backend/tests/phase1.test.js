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

test("verifyControlledDelivery distinguishes valid pass, revise, interrupted, tampered, and symlink", () => {
	const root = mkdtempSync(join(tmpdir(), "dr-deliv-"));
	try {
		const dir = join(root, ".thinkrail", "design-reviews", "attempt-1");
		mkdirSync(dir, { recursive: true });
		const report = "# 交付报告\n内容";
		const receipt = JSON.stringify({ verdict: "pass", attempt_id: "attempt-1" }) + "\n";
		writeFileSync(join(dir, "delivery.md"), report);
		writeFileSync(join(dir, "receipt.json"), receipt);

		const base = {
			id: "attempt-1",
			reportPath: ".thinkrail/design-reviews/attempt-1/delivery.md",
			receiptPath: ".thinkrail/design-reviews/attempt-1/receipt.json",
			reportDigest: sha256(report),
			receiptDigest: sha256(receipt),
		};

		assert.equal(verifyControlledDelivery(root, base).status, "verified_pass");
		assert.equal(verifyControlledDelivery(root, base).controlledPass, true);
		assert.equal(
			verifyControlledDelivery(root, { ...base, reviewStatus: "needs_revision" }).status,
			"needs_revision",
		);
		assert.equal(
			verifyControlledDelivery(root, { ...base, reviewStatus: "interrupted" }).status,
			"interrupted",
		);

		// Tamper report
		writeFileSync(join(dir, "delivery.md"), report + " TAMPERED");
		const tampered = verifyControlledDelivery(root, base);
		assert.equal(tampered.status, "rejected");
		assert.equal(tampered.controlledPass, false);

		// Symlink receipt
		const symDir = join(root, ".thinkrail", "design-reviews", "attempt-2");
		mkdirSync(symDir, { recursive: true });
		writeFileSync(join(symDir, "delivery.md"), report);
		symlinkSync(join(dir, "receipt.json"), join(symDir, "receipt.json"));
		const symCheck = verifyControlledDelivery(root, {
			id: "attempt-2",
			reportPath: ".thinkrail/design-reviews/attempt-2/delivery.md",
			receiptPath: ".thinkrail/design-reviews/attempt-2/receipt.json",
			reportDigest: sha256(report),
			receiptDigest: sha256(receipt),
		});
		assert.equal(symCheck.status, "rejected");
		assert.equal(symCheck.reason, "receipt_symlink_or_non_file");

		// Ordinary JSON export is never controlled pass (including D5.3 data_export shape)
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

import { expect, test } from "bun:test";
import { isChatAttachmentResult, withAttachedFiles } from "./attachments";

test("file paths are attached to the existing prompt or form an attachment-only prompt", () => {
	expect(withAttachedFiles("Read it", [])).toBe("Read it");
	expect(withAttachedFiles("Read it", ["a.txt", "folder/b.txt"])).toBe(
		"Read it\n\nAttached files:\n- a.txt\n- folder/b.txt",
	);
	expect(withAttachedFiles("", ["file.txt"])).toBe("Attached files:\n- file.txt");
});

test("browser transport can distinguish a scoped upload, a stage receipt, and an upload error", () => {
	expect(isChatAttachmentResult({ ok: true, path: "report.md", cleanupId: "receipt" })).toBe(true);
	expect(isChatAttachmentResult({ ok: true, attachmentId: "stage" })).toBe(true);
	expect(isChatAttachmentResult({ ok: false, error: "too-large" })).toBe(true);
	expect(isChatAttachmentResult({ ok: true, path: "report.md" })).toBe(false);
	expect(isChatAttachmentResult({ ok: false, error: "unexpected" })).toBe(false);
});

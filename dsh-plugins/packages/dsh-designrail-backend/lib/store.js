import { createHash, randomBytes } from "node:crypto";
import { redactText, truncateUtf8 } from "./redact.js";

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const DEFAULT_PREVIEW_BYTES = 64 * 1024;

/**
 * Private bounded in-memory output store for full redacted MCP results.
 * Prevents large raw payloads or unredacted stderr from flowing straight into the browser.
 */
export class PrivateOutputStore {
	constructor({ maxEntries = DEFAULT_MAX_ENTRIES, maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES } = {}) {
		this.maxEntries = maxEntries;
		this.maxEntryBytes = maxEntryBytes;
		this.entries = new Map();
	}

	put(toolName, payload, env = process.env) {
		const raw = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
		const redacted = redactText(raw, env);
		const bounded = truncateUtf8(redacted, this.maxEntryBytes);
		const sha256 = createHash("sha256").update(bounded.text, "utf8").digest("hex");
		const id = `out-${randomBytes(8).toString("hex")}`;
		const record = {
			id,
			toolName,
			sha256,
			bytes: Buffer.byteLength(bounded.text, "utf8"),
			truncated: bounded.truncated,
			createdAt: Date.now(),
			text: bounded.text,
		};
		this.entries.set(id, record);
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			this.entries.delete(oldest);
		}
		const preview = truncateUtf8(bounded.text, DEFAULT_PREVIEW_BYTES);
		return {
			id,
			toolName,
			sha256,
			bytes: record.bytes,
			truncated: record.truncated,
			preview: preview.text,
			previewTruncated: preview.truncated,
		};
	}

	read(id, offset = 0, limit = DEFAULT_PREVIEW_BYTES) {
		const record = this.entries.get(id);
		if (!record) return null;
		const buf = Buffer.from(record.text, "utf8");
		const start = Math.max(0, Math.min(buf.length, Math.trunc(offset)));
		const cap = Math.max(1, Math.min(DEFAULT_PREVIEW_BYTES, Math.trunc(limit)));
		let end = Math.min(buf.length, start + cap);
		while (end > start && end < buf.length && (buf[end] & 0xc0) === 0x80) end -= 1;
		return {
			id: record.id,
			sha256: record.sha256,
			totalBytes: buf.length,
			offset: start,
			nextOffset: end,
			eof: end >= buf.length,
			text: buf.subarray(start, end).toString("utf8"),
		};
	}

	clear() {
		this.entries.clear();
	}
}

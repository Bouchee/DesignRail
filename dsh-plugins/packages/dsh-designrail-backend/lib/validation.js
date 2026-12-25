import { createHash } from "node:crypto";

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const TASK_ID_RE = /^dt-[0-9a-f]{16}$/;
export const SESSION_ID_RE = /^session-[0-9a-f]{16}$/;
export const START_KEY_RE = /^[0-9a-f]{64}$/;
export const EXPECTED_MCP_CATALOG_VERSION = "2.8.0";

/** Canonical JSON matching design-mcp README: sorted object keys, compact, UTF-8, preserving non-ASCII. */
export function canonicalJson(value) {
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		return JSON.stringify(value);
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value))
			throw new TypeError("Non-finite number cannot be canonically encoded");
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (typeof value === "object") {
		const keys = Object.keys(value).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
	}
	throw new TypeError(`Unsupported value type in canonicalJson: ${typeof value}`);
}

/** SHA-256 lowercase hex digest of [messageText, baselineReceipt, schemeSetReceipt]. */
export function computeExpectedInputDigest(messageText, baselineReceipt, schemeSetReceipt) {
	if (typeof messageText !== "string" || messageText.trim().length === 0) {
		throw new TypeError("messageText must be a non-empty string");
	}
	if (
		baselineReceipt === null ||
		typeof baselineReceipt !== "object" ||
		Array.isArray(baselineReceipt)
	) {
		throw new TypeError("baselineReceipt must be a JSON object");
	}
	if (
		schemeSetReceipt === null ||
		typeof schemeSetReceipt !== "object" ||
		Array.isArray(schemeSetReceipt)
	) {
		throw new TypeError("schemeSetReceipt must be a JSON object");
	}
	const encoded = canonicalJson([messageText, baselineReceipt, schemeSetReceipt]);
	return createHash("sha256").update(encoded, "utf8").digest("hex");
}

/** Verify design_capabilities catalog_version compatibility; refuses incompatible versions rather than dual-reading. */
export function checkCapabilitiesVersion(
	capabilities,
	expectedVersion = EXPECTED_MCP_CATALOG_VERSION,
) {
	if (capabilities === null || typeof capabilities !== "object") {
		return {
			compatible: false,
			reason: "invalid_capabilities_payload",
			actualVersion: null,
			expectedVersion,
		};
	}
	const rawVersion = capabilities.catalog_version;
	if (typeof rawVersion !== "string" || rawVersion.length === 0) {
		return {
			compatible: false,
			reason: "missing_catalog_version",
			actualVersion: null,
			expectedVersion,
		};
	}
	if (rawVersion !== expectedVersion) {
		return {
			compatible: false,
			reason: "version_mismatch",
			actualVersion: rawVersion,
			expectedVersion,
		};
	}
	if (capabilities.ok === false) {
		return {
			compatible: false,
			reason: "capabilities_failed",
			actualVersion: rawVersion,
			expectedVersion,
		};
	}
	return { compatible: true, reason: null, actualVersion: rawVersion, expectedVersion };
}

const WRITE_OPERATIONS = new Set([
	"scheme_save_direction",
	"scheme_reject_decision",
	"scheme_revise_direction",
	"scheme_decide",
	"requirements_decide",
	"selection_start",
	"selection_decide",
]);

/**
 * Validate explicit engineering write authorization purely from structural fields.
 * Never infers intent or consent from natural language text.
 */
export function validateGuardedWrite(request) {
	if (request === null || typeof request !== "object") {
		return { ok: false, code: "invalid_request", message: "Write request must be an object" };
	}
	const {
		operation,
		previewDigest,
		presentationDigest,
		expectedTaskVersion,
		selectIndex,
		expectedInputDigest,
		explicitApproval,
	} = request;
	if (typeof operation !== "string" || !WRITE_OPERATIONS.has(operation)) {
		return {
			ok: false,
			code: "unsupported_operation",
			message: `Unsupported write operation: ${String(operation)}`,
		};
	}
	if (explicitApproval !== true) {
		return {
			ok: false,
			code: "approval_required",
			message:
				"Explicit engineering decision confirmation is required; tool permission alone cannot authorize writes.",
		};
	}
	if (operation === "scheme_save_direction") {
		if (typeof previewDigest !== "string" || !SHA256_RE.test(previewDigest)) {
			return {
				ok: false,
				code: "invalid_preview_digest",
				message: "A valid 64-char lowercase hex preview_digest is required.",
			};
		}
		if (!Number.isInteger(selectIndex) || selectIndex < 1) {
			return {
				ok: false,
				code: "invalid_select_index",
				message: "select_index must be a positive 1-based integer.",
			};
		}
		if (!Number.isInteger(expectedTaskVersion) || expectedTaskVersion < 0) {
			return {
				ok: false,
				code: "invalid_task_version",
				message: "expected_task_version must be a non-negative integer.",
			};
		}
		return { ok: true, code: null, message: "validated" };
	}
	if (operation === "scheme_reject_decision") {
		if (!Number.isInteger(expectedTaskVersion) || expectedTaskVersion < 0) {
			return {
				ok: false,
				code: "invalid_task_version",
				message: "expected_task_version must be a non-negative integer.",
			};
		}
		return { ok: true, code: null, message: "validated" };
	}
	if (operation === "selection_start") {
		if (
			expectedInputDigest !== undefined &&
			(typeof expectedInputDigest !== "string" || !SHA256_RE.test(expectedInputDigest))
		) {
			return {
				ok: false,
				code: "invalid_expected_input_digest",
				message: "expected_input_digest must be a 64-char lowercase hex SHA-256.",
			};
		}
		return { ok: true, code: null, message: "validated" };
	}
	if (
		operation === "scheme_decide" ||
		operation === "requirements_decide" ||
		operation === "selection_decide"
	) {
		if (typeof presentationDigest !== "string" || !SHA256_RE.test(presentationDigest)) {
			return {
				ok: false,
				code: "invalid_presentation_digest",
				message: "A valid 64-char lowercase hex presentation_digest is required.",
			};
		}
		return { ok: true, code: null, message: "validated" };
	}
	if (operation === "scheme_revise_direction") {
		if (!Number.isInteger(expectedTaskVersion) || expectedTaskVersion < 0) {
			return {
				ok: false,
				code: "invalid_task_version",
				message: "expected_task_version must be a non-negative integer.",
			};
		}
		return { ok: true, code: null, message: "validated" };
	}
	return { ok: false, code: "invalid_request", message: "Unhandled write operation" };
}

// Preserve field diagnostics without forwarding raw messages or rejected values.
export function validationIssues(error) {
	const semantic = error?.code === "invalid_design";
	if (!error) return {};
	let rows = error.issues ?? [error];
	if (semantic) {
		try {
			rows = JSON.parse(error.message);
		} catch {
			return {};
		}
	}
	if (!Array.isArray(rows)) return {};
	const field = semantic || error.reason === "blocked" ? "code" : "rule";
	const issues = [];
	for (const row of rows.slice(0, 12)) {
		if (
			typeof row?.path === "string" &&
			/^\/[a-zA-Z0-9_~./-]{0,255}$/.test(row.path) &&
			typeof row[field] === "string" &&
			/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(row[field])
		)
			issues.push({ path: row.path, [field]: row[field] });
	}
	return issues.length ? { issues } : {};
}

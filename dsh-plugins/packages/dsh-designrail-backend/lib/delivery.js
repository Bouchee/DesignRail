import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const SHA256_PREFIXED_RE = /^sha256:[0-9a-f]{64}$/;
const ATTEMPT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function sha256Prefixed(bytes) {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * Verify a controlled design-review delivery pair (delivery.md + receipt.json).
 * Ordinary JSON exports (scheme_export) never pass this check.
 */
export function verifyControlledDelivery(projectPath, delivery) {
	if (!delivery || typeof delivery !== "object") {
		return { status: "unverified", reason: "missing_delivery", controlledPass: false };
	}
	const {
		id,
		contextDir = ".thinkrail",
		reportPath,
		receiptPath,
		reportDigest,
		receiptDigest,
		reviewStatus,
	} = delivery;
	if (typeof id !== "string" || !ATTEMPT_ID_RE.test(id)) {
		return { status: "unverified", reason: "invalid_attempt_id", controlledPass: false };
	}
	const expectedReport = `${contextDir}/design-reviews/${id}/delivery.md`;
	const expectedReceipt = `${contextDir}/design-reviews/${id}/receipt.json`;
	if (reportPath !== expectedReport || receiptPath !== expectedReceipt) {
		return { status: "rejected", reason: "unexpected_delivery_path", controlledPass: false };
	}
	if (
		typeof reportDigest !== "string" ||
		!SHA256_PREFIXED_RE.test(reportDigest) ||
		typeof receiptDigest !== "string" ||
		!SHA256_PREFIXED_RE.test(receiptDigest)
	) {
		return { status: "unverified", reason: "invalid_digest_format", controlledPass: false };
	}
	try {
		const root = realpathSync(projectPath);
		const verifyFile = (relPath, expectedDigest) => {
			const target = join(root, relPath);
			const rel = relative(root, target);
			if (rel.startsWith("..") || isAbsolute(rel)) return { ok: false, reason: "path_escape" };
			const lst = lstatSync(target);
			if (lst.isSymbolicLink() || !lst.isFile())
				return { ok: false, reason: "symlink_or_non_file" };
			if (realpathSync(target) !== target) return { ok: false, reason: "realpath_mismatch" };
			const content = readFileSync(target);
			if (sha256Prefixed(content) !== expectedDigest)
				return { ok: false, reason: "digest_mismatch" };
			return { ok: true, content };
		};
		const reportCheck = verifyFile(reportPath, reportDigest);
		if (!reportCheck.ok)
			return { status: "rejected", reason: `report_${reportCheck.reason}`, controlledPass: false };
		const receiptCheck = verifyFile(receiptPath, receiptDigest);
		if (!receiptCheck.ok)
			return {
				status: "rejected",
				reason: `receipt_${receiptCheck.reason}`,
				controlledPass: false,
			};

		const parsedReceipt = JSON.parse(receiptCheck.content.toString("utf8"));
		const verdict = reviewStatus ?? parsedReceipt?.verdict ?? parsedReceipt?.status;
		if (verdict === "pass" || verdict === "passed" || verdict === "approved") {
			return {
				status: "verified_pass",
				reason: null,
				controlledPass: true,
				receipt: parsedReceipt,
			};
		}
		if (verdict === "revise" || verdict === "needs_revision") {
			return {
				status: "needs_revision",
				reason: "review_requested_revision",
				controlledPass: false,
				receipt: parsedReceipt,
			};
		}
		if (verdict === "interrupted" || verdict === "failed" || verdict === "aborted") {
			return {
				status: "interrupted",
				reason: "review_interrupted",
				controlledPass: false,
				receipt: parsedReceipt,
			};
		}
		return {
			status: "unverified",
			reason: "unknown_review_verdict",
			controlledPass: false,
			receipt: parsedReceipt,
		};
	} catch (err) {
		return {
			status: "unverified",
			reason: err?.code === "ENOENT" ? "file_missing" : "verification_error",
			controlledPass: false,
		};
	}
}

/**
 * Classify an ordinary scheme_export result explicitly so UI never displays it as a controlled review pass.
 */
export function classifyExportKind(result, options = {}) {
	if (options.controlledDelivery) {
		return {
			exportKind: "controlled_report",
			label: "受控评审报告",
			controlledPass: options.controlledDelivery.controlledPass === true,
			reviewStatus: options.controlledDelivery.status,
		};
	}
	const reviewStatus =
		typeof result?.independent_review?.status === "string"
			? result.independent_review.status
			: "unverified";
	const isDataExport = result?.export_kind === "data_export";
	const hasReviewPair =
		typeof result?.review_pair_sha256 === "string" &&
		/^[0-9a-f]{64}$/.test(result.review_pair_sha256);
	return {
		exportKind: isDataExport
			? "data_export"
			: hasReviewPair
				? "review_pair_export"
				: "ordinary_json_export",
		label: hasReviewPair ? "评审配对导出（非受控评审结论）" : "普通 JSON 导出（非受控报告）",
		revision: Number.isInteger(result?.revision) ? result.revision : null,
		controlledPass: false,
		reviewStatus,
		reportAvailable: result?.independent_review?.report_available === true,
		runnerAvailable: result?.independent_review?.runner_available,
		reviewRevision: Number.isInteger(result?.independent_review?.review_revision)
			? result.independent_review.review_revision
			: null,
	};
}

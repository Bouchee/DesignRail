import { classifyExportKind, verifyControlledDelivery } from "./delivery.js";
import { checkCapabilitiesVersion } from "./validation.js";

const READ_VIEW_PREFIX = {
	requirements: "requirements_read_view",
	scheme: "scheme_read_view",
	selection: "selection_read_view",
};

/**
 * Page through a read_view artifact until eof using the exact sessionId, path, and sha256 returned by status.
 * Strictly read-only: never invokes write-capable resume.
 */
export async function readViewPages(callTool, host, { sessionId, path, sha256 }, maxPages = 64) {
	const tool = READ_VIEW_PREFIX[host];
	if (!tool) throw new Error(`Unsupported host for read_view: ${String(host)}`);
	if (typeof sessionId !== "string" || typeof path !== "string" || typeof sha256 !== "string") {
		throw new Error("readViewPages requires sessionId, path, and sha256");
	}
	let offset = 0;
	let text = "";
	let pages = 0;
	while (pages < maxPages) {
		const { structuredContent, isError } = await callTool(tool, {
			session_id: sessionId,
			path,
			sha256,
			offset,
		});
		if (isError || structuredContent?.ok === false) {
			return { ok: false, error: structuredContent, text, pages };
		}
		text += typeof structuredContent.text === "string" ? structuredContent.text : "";
		pages += 1;
		if (structuredContent.eof === true) {
			return { ok: true, text, pages, sha256, path };
		}
		if (
			!Number.isInteger(structuredContent.next_offset) ||
			structuredContent.next_offset <= offset
		) {
			return { ok: false, error: { code: "non_advancing_offset", offset }, text, pages };
		}
		offset = structuredContent.next_offset;
	}
	return { ok: false, error: { code: "max_pages_exceeded", maxPages }, text, pages };
}

/**
 * Read-only project snapshot across capabilities, tasks, and per-host session status.
 * Never invokes scheme_task_resume or any *_resume that might write views/ or pending operations.
 */
export async function inspectProjectReadOnly(callTool, { projectPath, delivery = null } = {}) {
	const capabilitiesRes = await callTool("design_capabilities", {});
	const capabilities = capabilitiesRes.structuredContent ?? {};
	const versionCheck = checkCapabilitiesVersion(capabilities);

	const tasksRes = await callTool("scheme_tasks", {});
	const tasks = tasksRes.structuredContent ?? {};

	const hosts = {};
	for (const host of ["requirements", "scheme", "selection"]) {
		const listRes = await callTool(`${host}_sessions`, {});
		const listed = listRes.structuredContent ?? {};
		const sessions = Array.isArray(listed.sessions) ? listed.sessions : [];
		const statuses = [];
		for (const row of sessions) {
			const sid = typeof row === "string" ? row : row?.session_id;
			if (typeof sid !== "string") continue;
			const statusRes = await callTool(`${host}_status`, { session_id: sid });
			statuses.push({
				sessionId: sid,
				status: statusRes.structuredContent ?? {},
			});
		}
		hosts[host] = {
			ok: listed.ok !== false,
			sessions: statuses,
		};
	}

	const controlled =
		delivery && projectPath ? verifyControlledDelivery(projectPath, delivery) : null;
	const deliveryStatus = controlled ?? {
		status: "unverified",
		reason: "no_trusted_review_executor",
		controlledPass: false,
	};

	return {
		ok: capabilities.ok !== false && tasks.ok !== false,
		projectPath: projectPath ?? null,
		compatible: versionCheck.compatible,
		versionReason: versionCheck.reason,
		expectedCatalogVersion: versionCheck.expectedVersion,
		actualCatalogVersion: versionCheck.actualVersion,
		capabilities,
		tasks,
		hosts,
		delivery: deliveryStatus,
		exportClassification: classifyExportKind(null, { controlledDelivery: controlled }),
	};
}

const KNOWN_ELIGIBILITY = new Set(["eligible", "conditional", "blocked"]);
const KNOWN_EVIDENCE = new Set([
	"verified",
	"estimate",
	"qualitative",
	"insufficient",
	"failed",
	"conflict",
]);
const KNOWN_VERDICT = new Set(["satisfied", "not_satisfied", "unknown"]);
const KNOWN_SCOPE = new Set(["conditional", "formal"]);
const KNOWN_GATE = new Set(["conditional", "valid"]);

/**
 * Extract structured D5.1/D5.2 eligibility, evidence, and conditional selection facts
 * purely from full read_view JSON and selection host statuses. Never invents "verified"
 * or "eligible" when fields are missing or disagree.
 */
export function extractD52Summary(fullPreviews, hosts) {
	const candidates = [];
	for (const preview of Array.isArray(fullPreviews) ? fullPreviews : []) {
		if (preview?.host !== "scheme" || typeof preview.text !== "string") continue;
		let parsed;
		try {
			const outer = JSON.parse(preview.text);
			parsed = typeof outer?.text === "string" ? JSON.parse(outer.text) : outer;
		} catch {
			continue;
		}
		const design = parsed?.design;
		const checkReport = parsed?.check_report;
		const refs = Array.isArray(parsed?.candidate_refs) ? parsed.candidate_refs : [];
		const eligList = Array.isArray(design?.candidate_eligibility)
			? design.candidate_eligibility
			: [];
		const checksList = Array.isArray(checkReport?.candidate_checks)
			? checkReport.candidate_checks
			: [];
		const schemeRows = Array.isArray(design?.schemes) ? design.schemes : [];

		for (const ref of refs) {
			const cid = ref?.concept_scheme_id;
			const rev = ref?.revision;
			const eligRow = eligList.find((r) => r?.concept_scheme_id === cid && r?.revision === rev);
			const schemeRow = schemeRows.find((r) => r?.concept_scheme_id === cid && r?.revision === rev);
			const localKey = schemeRow?.local_key ?? ref?.local_key;
			const checkRow = localKey ? checksList.find((r) => r?.local_key === localKey) : undefined;
			const rawDesignStatus = eligRow?.status;
			const rawCheckStatus = checkRow?.eligibility;
			const consistent =
				KNOWN_ELIGIBILITY.has(rawDesignStatus) &&
				KNOWN_ELIGIBILITY.has(rawCheckStatus) &&
				rawDesignStatus === rawCheckStatus;
			const requirements = (
				Array.isArray(checkRow?.requirement_results) ? checkRow.requirement_results : []
			).map((r) => ({
				requirementRef: typeof r?.requirement_ref === "string" ? r.requirement_ref : null,
				targetRef: typeof r?.target_ref === "string" ? r.target_ref : null,
				status: KNOWN_VERDICT.has(r?.status) ? r.status : "unknown",
				numericStatus: KNOWN_VERDICT.has(r?.numeric_status) ? r.numeric_status : "unknown",
				evidenceStatus: KNOWN_EVIDENCE.has(r?.evidence_status) ? r.evidence_status : "unknown",
				value: typeof r?.conclusions?.[0]?.value === "number" ? r.conclusions[0].value : null,
				unit: typeof r?.conclusions?.[0]?.unit === "string" ? r.conclusions[0].unit : null,
			}));
			candidates.push({
				sessionId: preview.sessionId,
				candidateId: typeof cid === "string" ? cid : null,
				revision: Number.isInteger(rev) ? rev : null,
				name: typeof schemeRow?.name === "string" ? schemeRow.name : null,
				schemaVersion:
					typeof design?.document_schema_version === "string"
						? design.document_schema_version
						: null,
				eligibility: consistent ? rawDesignStatus : "unknown",
				eligibilityConsistent: consistent,
				reasons: Array.isArray(eligRow?.reasons)
					? eligRow.reasons.filter((x) => typeof x === "string")
					: [],
				analysisGrades:
					eligRow?.analysis_grades && typeof eligRow.analysis_grades === "object"
						? eligRow.analysis_grades
						: {},
				requirements,
			});
		}
	}

	const selections = (
		Array.isArray(hosts?.selection?.sessions) ? hosts.selection.sessions : []
	).map((row) => {
		const st = row?.status ?? {};
		const scope = KNOWN_SCOPE.has(st.selection_scope) ? st.selection_scope : "unknown";
		const gate = KNOWN_GATE.has(st.selection_gate) ? st.selection_gate : "unknown";
		const gateConsistent =
			(scope === "formal" && gate === "valid") ||
			(scope === "conditional" && gate === "conditional");
		return {
			sessionId: row.sessionId,
			phase: typeof st.phase === "string" ? st.phase : "unknown",
			selectionScope: scope,
			selectionGate: gateConsistent ? gate : "unknown",
			gateConsistent,
			formalHandoffAllowed: gateConsistent && scope === "formal" && gate === "valid",
			risks: Array.isArray(st.risks) ? st.risks.filter((x) => typeof x === "string") : [],
			sourceSummary: Array.isArray(st.source_summary)
				? st.source_summary.filter((x) => typeof x === "string")
				: [],
		};
	});

	return { candidates, selections };
}

/**
 * Map a list of persisted DSH plugin:designrail/binding records to the latest active reference
 * without touching model history.
 */
export function latestBindingFromRecords(records) {
	if (!Array.isArray(records) || records.length === 0) return null;
	let latest = null;
	for (const rec of records) {
		if (rec?.type !== "plugin:designrail/binding" || !rec.data || typeof rec.data !== "object")
			continue;
		if (!latest || rec.seq >= latest.seq) latest = rec;
	}
	return latest;
}

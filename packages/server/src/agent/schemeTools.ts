import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RunContext } from "@openai/agents";
import { z } from "zod";
import { readFile, resolveWorktreeFile } from "../fs";
import type { SchemeOperation } from "./designMcp";
import {
	type DesignReviewInput,
	designReviewEvidence,
	formatDesignReviewReport,
} from "./designReviewInput";
import {
	createExplorationTools,
	type ExplorationOptions,
	type ExplorationTurn,
	explorationBindingSchema,
	explorationInstructions,
} from "./explorationTools";
import { requirementsSkill } from "./requirementsTools";
import type { WorkflowHost, WorkflowReview } from "./workflowHost";
import { requireWorkflowDependency } from "./workflowInstallation";
import { exactJson, inlineObject, parseWithExactNumbers } from "./workflowJson";
import { workflowTool as tool } from "./workflowTool";

export const schemeSkill = "scheme-generation-workflow-host";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
const sessionId = z.string().regex(/^session-[a-f0-9]{16}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const receipt = z
	.strictObject({
		artifact_type: z.enum(["design_requirement_baseline", "concept_scheme_set"]),
		artifact_id: id,
		revision,
		schema_version: z.enum(["2.0", "2.2"]),
		producer_skill: z.enum([requirementsSkill, schemeSkill]),
		content_digest: digest,
		committed: z.literal(true),
	})
	.refine((r) =>
		r.artifact_type === "concept_scheme_set"
			? r.schema_version === "2.2" && r.producer_skill === schemeSkill
			: r.schema_version === "2.0" && r.producer_skill === requirementsSkill,
	);
const upstream = z.strictObject({
	sessionId,
	baselineId: id,
	receipt,
});
export const candidateRef = z.strictObject({
	concept_scheme_id: id,
	revision,
	content_digest: digest,
});
const stagedProgress = z.object({
	digest,
	missing: z.array(z.string()),
	candidates: z.array(z.object({ local_key: id, missing: z.array(z.string()) })),
});
const boundSubmission = z.looseObject({ draft_binding: digest });
const stagedSubmission = z.strictObject({ draft_binding: digest, staged_digest: digest });
export const storedReference = z.strictObject({ path: z.string(), sha256 });
const frozenPresentation = z.strictObject({
	ref: storedReference,
	digest,
	revision,
	candidates: z.array(candidateRef).min(1),
	eligible: z.array(candidateRef),
	conditional: z.array(id),
	messageId: z.string().min(1).optional(),
});
const commit = z.strictObject({
	receipt,
	documentFingerprint: sha256,
	snapshotRef: storedReference,
	pairRef: storedReference,
	presentationDigest: digest,
});
export function schemeReview(binding: SchemeBinding | undefined) {
	return binding?.state.kind === "presented" ? binding.state.review : undefined;
}
const designTaskId = explorationBindingSchema.shape.designTaskId;
export const schemeBindingSchema = z.strictObject({
	designTaskId: designTaskId.optional(),
	sessionId,
	runId: id,
	revision,
	pointerSha256: sha256,
	upstream,
	state: z.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("draft"),
			draftBinding: digest,
			staged: stagedProgress.optional(),
		}),
		z.strictObject({
			kind: z.literal("presented"),
			presentation: frozenPresentation,
			review: commit.optional(),
			selection: commit.extend({ authorized: z.array(candidateRef).min(2) }).optional(),
		}),
	]),
});
export type SchemeBinding = z.infer<typeof schemeBindingSchema>;

const requirementsPair = z.looseObject({
	document: z.looseObject({
		document_type: z.literal("design_requirement_baseline"),
		document_schema_version: z.literal("2.0"),
		export_id: id,
		baseline: z.looseObject({ baseline_id: id, version: revision }),
		requirements: z.array(
			z.looseObject({
				requirement_id: id,
				status: z.string(),
				definition: z.looseObject({
					content_role: z.string(),
					statement: z.string(),
					verification: z.looseObject({ criterion: z.string().nullable() }),
				}),
			}),
		),
	}),
	receipt,
});
const resultSchema = z.looseObject({
	ok: z.boolean(),
	reason: z.string().optional(),
	session_id: sessionId.optional(),
	run_id: id.optional(),
	revision: revision.optional(),
});
type SchemeResult = z.infer<typeof resultSchema>;
const successfulResult = resultSchema.extend({
	ok: z.literal(true),
	session_id: sessionId,
	run_id: id,
	revision,
});
const reference = z.looseObject({ ...storedReference.shape, bytes: revision });
const page = z.looseObject({
	ok: z.literal(true),
	session_id: sessionId,
	text: z.string(),
	offset: revision,
	next_offset: revision,
	eof: z.boolean(),
	bytes: revision,
	sha256,
});
const unknown = z.looseObject({ unknown_id: id, statement: z.string(), next_action: z.string() });
const candidate = z.looseObject({
	local_key: id,
	concept_scheme_id: id,
	revision,
	name: z.string(),
	operating_principle: z.string(),
	unknowns: z.array(unknown),
	requirement_checks: z.array(
		z.looseObject({
			requirement_ref: id,
			target_ref: z.string(),
			status: z.string(),
			rationale: z.string(),
		}),
	),
});
const candidateEligibility = z.looseObject({
	concept_scheme_id: id,
	revision,
	status: z.enum(["conditional", "eligible", "blocked"]),
	reasons: z.array(z.string()),
});
const design = z.looseObject({
	document_type: z.literal("concept_scheme_set"),
	document_schema_version: z.literal("2.2"),
	exploration_authorization: z.null(),
	scheme_set_id: z.string().regex(/^set-[a-f0-9]{32}$/),
	revision,
	mode: z.literal("formal"),
	source: z.looseObject({ producer_skill: z.literal(schemeSkill), run_id: id }),
	source_requirement_baseline_id: id,
	source_requirement_baseline_ref: receipt,
	schemes: z.array(candidate).min(1),
	candidate_eligibility: z.array(candidateEligibility),
	design_basis: z.looseObject({
		unknowns: z.array(unknown),
		functions: z.array(z.looseObject({ source_requirement_ids: z.array(id) })),
		direct_constraints: z.array(z.looseObject({ source_requirement_ids: z.array(id) })),
	}),
	exit_reason: z.string().nullable(),
	exit_detail: z.string(),
});
const evidenceLabels = {
	verified: "已核验",
	estimate: "估算，未工程校核",
	qualitative: "定性判断，未工程校核",
	insufficient: "证据不足",
	failed: "专项校核失败",
	conflict: "证据冲突",
} as const;
const qualificationLabels = {
	eligible: "可授权",
	conditional: "可授权条件比较，不能据此正式分解",
	blocked: "已阻断",
} as const;
const verdict = z.enum(["satisfied", "not_satisfied", "unknown"]);
const checkSummary = z.looseObject({
	status: z.enum(["reviewable", "incomplete"]),
	completion_blockers: z.array(z.string()),
	candidate_checks: z.array(
		z.looseObject({
			local_key: id,
			eligibility: z.enum(["eligible", "conditional", "blocked"]),
			requirement_results: z.array(
				z.looseObject({
					requirement_ref: id,
					target_ref: id,
					status: verdict,
					numeric_status: verdict,
					evidence_status: z.enum([
						"verified",
						"estimate",
						"qualitative",
						"insufficient",
						"failed",
						"conflict",
					]),
					conclusions: z.array(
						z.looseObject({ value: z.number().nullable(), unit: z.string().nullable() }),
					),
				}),
			),
		}),
	),
});
const presentation = z.looseObject({
	check_report: checkSummary,
	presentation_digest: digest,
	purposes: z.array(z.enum(["review", "selection", "analysis"])),
	revision,
	candidate_refs: z.array(candidateRef).min(1),
	design,
});
const reviewPair = z.looseObject({
	document: design.extend({
		input_sources: z.array(z.looseObject({ text: z.string(), sha256 })),
		task_scope: z.looseObject({ message: z.string() }),
		confirmation: z.looseObject({
			purpose: z.literal("review"),
			message_text: z.string(),
			presentation_digest: digest,
			candidate_refs: z.array(candidateRef),
		}),

		authorized_candidate_refs: z.array(candidateRef).length(0),
	}),
	receipt,
});
const selectionPair = reviewPair.extend({
	document: reviewPair.shape.document.extend({
		confirmation: reviewPair.shape.document.shape.confirmation.extend({
			purpose: z.literal("selection"),
		}),
		authorized_candidate_refs: z.array(candidateRef).min(2),
	}),
});
const decisionContext = z.looseObject({
	presentation_digest: digest,
	presentation_revision: revision,
	purposes: z.array(z.string()),
});
const snapshotSchema = z.looseObject({
	format: z.literal(6),
	session_id: sessionId,
	run_id: id,
	revision,
	context_ref: storedReference.nullable(),
	pair_ref: storedReference.nullable(),
	presentation_ref: storedReference.nullable(),
	baseline_ref: storedReference,
});
const calculationBody = z.strictObject({
	expression: z.string().min(1),
	variables: z.record(
		z.string(),
		z.strictObject({
			source_ref: z.enum(["candidate", "baseline"]),
			source_pointer: z.string().startsWith("/"),
			unit: z.string(),
		}),
	),
	output_unit: z.string(),
	conditions: z.strictObject({
		object: z.string(),
		operating_conditions: z.string(),
		location: z.string(),
		time: z.string(),
		unit: z.string(),
		criterion: z.string().nullable(),
	}),
	purpose: z.string().min(1),
	applicability: z.string().min(1),
});
const calculation = z.union([
	calculationBody.extend({ candidate_key: id, staged_digest: digest }),
	calculationBody.extend({ candidate_id: id, candidate_revision: revision }),
]);
const reviewSnapshot = z.looseObject({
	format: z.literal(6),
	session_id: sessionId,
	run_id: id,
	revision,
	context_ref: z.null(),
	pair_ref: storedReference,
	presentation_ref: storedReference,
	baseline_ref: storedReference,
	tools: z.record(z.string(), storedReference),
});
const reviewToolKind = z.enum(["tools", "calculations", "knowledge"]);
type ReviewViewKind =
	| "snapshots"
	| "pairs"
	| "presentations"
	| "baselines"
	| z.infer<typeof reviewToolKind>;
const viewLimit = 4 * 1024 * 1024;
const object = z.looseObject({});
function sha(value: string | Uint8Array) {
	return createHash("sha256").update(value).digest("hex");
}

export function documentFingerprint(value: unknown) {
	return sha(
		JSON.stringify(value, (_key, item: unknown) => {
			if (!item || typeof item !== "object" || Array.isArray(item) || exactJson.isRawJSON(item))
				return item;
			const record = object.parse(item);
			return Object.fromEntries(
				Object.keys(record)
					.sort()
					.map((key) => [key, record[key]]),
			);
		}),
	);
}

const inline = (text: string) =>
	text.replace(/\s+/gu, " ").replace(/[\\`*_{}[\]<>()[\]!|&]/gu, "\\$&");

function renderScheme(show: z.infer<typeof presentation>, base: z.infer<typeof upstream>) {
	const rows = [
		`### 正式方案 · 第 ${show.revision} 版`,
		`依据：已确认需求基线第 ${base.receipt.revision} 版`,
		inline(show.design.exit_detail),
	];
	for (const [index, item] of show.design.schemes.entries()) {
		const eligibility = show.design.candidate_eligibility.find(
			(row) => row.concept_scheme_id === item.concept_scheme_id && row.revision === item.revision,
		);
		const assessment = show.check_report.candidate_checks.find(
			(row) => row.local_key === item.local_key,
		);
		if (!eligibility || !assessment || eligibility.status !== assessment.eligibility)
			throw new Error("Inconsistent frozen candidate eligibility");
		rows.push(
			"",
			`**候选 ${index + 1} · ${inline(item.name)}**`,
			inline(item.operating_principle),
			`优选资格：${qualificationLabels[assessment.eligibility]}`,
		);
		for (const check of assessment.requirement_results) {
			const values = check.conclusions.flatMap(({ value, unit }) =>
				value === null
					? []
					: [
							`${Number.isInteger(value) && !Number.isSafeInteger(value) ? "详见原始数值" : value} ${inline(unit ?? "")}`.trim(),
						],
			);
			const comparison =
				check.numeric_status === "unknown"
					? ""
					: check.numeric_status === "satisfied"
						? "数值满足限值"
						: "数值未满足限值";
			const judgment =
				check.status === "satisfied"
					? "满足"
					: check.status === "not_satisfied"
						? "未满足"
						: "待核实";
			rows.push(
				`- ${[inline(check.target_ref), ...new Set(values), comparison, evidenceLabels[check.evidence_status], `要求核对：${judgment}`].filter(Boolean).join(" · ")}`,
			);
		}
		for (const unknown of item.unknowns)
			rows.push(`- 待核实：${inline(unknown.statement)}。下一步：${inline(unknown.next_action)}`);
	}
	for (const item of show.design.design_basis.unknowns)
		rows.push(`- 待核实：${inline(item.statement)}。下一步：${inline(item.next_action)}`);
	rows.push("", "提交审阅前，请在审批卡中确认当前方案。");
	if (show.design.candidate_eligibility.filter((row) => row.status !== "blocked").length >= 2)
		rows.push("授权优选时，请核对审批卡中的候选范围，至少选择两个可比较候选。");
	return rows.join("\n");
}

const firstStageInstruction =
	"Immediately call scheme_stage once with candidate_key null and fields_json containing only functions. " +
	"Use the actual confirmed design_goal IDs for the root function with parent_ref null. Focus on that field now; defer planning the rest of the design until after the tool returns.";

const fieldAdvice: Record<string, string> = {
	functions:
		"Bind the confirmed design_goal IDs to one root function with parent_ref null. All other functions have a parent.",
	expected_behaviors:
		"A baseline_target uses exact verification.criterion (including null) and applicable_candidate_keys: []. A known_condition is operating context only and cannot source a baseline_target. Model candidate-specific behavior as intermediate with its local key.",
	direct_constraints:
		"Use the confirmed hard constraints. Copy direct_constraint_statement to statement and conditions.criterion. A known_condition is operating context and cannot source a direct constraint.",
	name: "Use the candidate's stable local_key for every part of this candidate.",
	operating_principle: "Describe the proposed mechanism briefly.",
	architecture: "Keep the configuration consistent with the staged operating principle.",
	key_parameters:
		"A baseline-backed fact requires the exact scalar name, value and unit and its baseline_definition_ref. Preserve ranges and multidimensional quantities in operating context.",
	analyses:
		"Use [] if no analysis has been performed. Analysis inputs refer to parameter:<id>, assumption:<id>, or a real source locator.",
	requirement_checks:
		"Reference a target and its source requirement ID. Copy its conditions exactly. Retain applicable analysis references for estimates. If no analysis matches, use unknown with analysis_refs: [] and record the gap.",
	unknowns:
		"Keep candidate-local unknowns with their candidate and give each a next verification action. Shared unknowns apply across the design; use [] when there are none.",
};

function nextStageInstruction(staged: z.infer<typeof stagedProgress>) {
	const shared = staged.missing.filter((field) => field !== "candidates");
	const candidate = staged.candidates.find((row) => row.missing.length);
	const missing = shared.length ? shared : (candidate?.missing ?? []);
	const field = Object.keys(fieldAdvice).find((name) => missing.includes(name)) ?? missing[0];
	if (field) {
		const scope = shared.length ? "null" : JSON.stringify(candidate?.local_key);
		return `Next stage ${field} using candidate_key ${scope}. ${fieldAdvice[field] ?? "Use its field_contract. Use an empty list only where it is allowed and there are no entries."}`;
	}
	if (!staged.candidates.length) return "Next choose a stable candidate_key and stage its name.";
	return "If the requested candidates are complete, call scheme_apply with draft_binding and staged_digest set to this receipt's staged.digest. Otherwise stage the next candidate's name under a new stable candidate_key.";
}

export const schemeInstructions =
	explorationInstructions +
	" " +
	"For a separate explicit request to generate a formal concept scheme from confirmed requirements in this chat, start with scheme_start. " +
	"Leave requirements drafts unchanged during explicit scheme requests. Do not call requirements_prepare or requirements_apply as part of formal scheme generation. " +
	"Only formal generation requires a separate explicit request after requirements confirmation. Immediately after scheme_start opens a first draft, stage only functions. For an explicit continuation, follow the last stage receipt or use scheme_status for the current binding. Apply the final staged digest. Follow the revision template for an existing scheme. " +
	"A successful apply displays the actual frozen scheme automatically. Use scheme_status for status or an explicit redisplay request. Use scheme_revise for an explicit revision. " +
	"For quantitative constraints call scheme_calculate using actual published or staged candidate values. Bind result_ref to that candidate’s analysis before apply. Use the updated draft_binding and staged digest from each calculation. Only a new explicit message permits scheme_review or scheme_authorize_selection. For selection after review, first redisplay via scheme_status on the user’s request. Use the literal presentation digest and explicit candidate IDs. " +
	"After authorization, enable Sandbox in this same chat to begin scheme selection. A separate explicit user export request permits scheme_export. Treat the returned unknowns as unresolved and the review as having no downstream selection authority.";

export const schemeIndependentReviewInstructions =
	"Use scheme_retry_review for an explicit request to retry independent review. The retry tool checks the current version's independent review record and reports whether retry was accepted. Use scheme_status when the user asks only for status. " +
	"A review receipt identifies the version submitted for review. Use independent_review.status for the independent verdict and independent_review.report_available for report delivery.";

export interface SchemeTurn extends ExplorationTurn {
	editing?: boolean;
	startAttempted?: boolean;
	baseline?: { sid: string; hash: string; version: number };
}
export interface IndependentReviewStatus {
	status: string;
	review_revision: number | null;
	runner_available: boolean;
	report_available: boolean;
}

export function formatIndependentReviewStatus(review: IndependentReviewStatus) {
	const labels: Record<string, string> = {
		not_started: "未启动",
		running: "进行中",
		pass: "通过",
		revise: "需要修改",
		incomplete: "证据不足",
		interrupted: "已中断",
	};
	const report =
		review.review_revision === null
			? "尚未提交审阅"
			: `送审版本 ${review.review_revision} · 独立评审${labels[review.status] ?? review.status} · ${review.report_available ? "报告可核验" : "无可核验报告"}`;
	return `${report} · ${review.runner_available ? "评审执行器可用" : "评审执行器不可用"}`;
}

interface Options extends ExplorationOptions {
	turn: SchemeTurn;

	host: WorkflowHost;
	binding: () => SchemeBinding | undefined;
	saveBinding: (binding: SchemeBinding) => void;
	requirementsSession: () => string | undefined;
	userText: () => string | undefined;
	priorDisplay: () => string | undefined;
	onPresentation: (review: WorkflowReview | undefined) => void;
	independentReviewStatus: (binding: SchemeBinding) => IndependentReviewStatus;
	assertCurrentApproval: (callId: string | undefined) => void;
	onIndependentReview?: (
		prepare: (signal?: AbortSignal) => Promise<DesignReviewInput>,
		trigger: "commit" | "retry",
		callId?: string,
	) => { accepted: boolean; message?: string };
}

export function createSchemeWorkflow(options: Options) {
	const { host } = options;
	const { grant, perform } = host;
	// The SDK rebuilds tools after each approval. Keep this state for the whole input.
	const { turn } = options;

	function approvedMessage(context: RunContext | undefined, toolName: string, callId?: string) {
		const message = options.userText();
		if (!message?.trim() || !callId || context?.isToolApproved({ toolName, callId }) !== true)
			throw new Error("请在审批卡中确认当前方案操作。");
		return message;
	}

	function worktreePath(path: string) {
		return resolveWorktreeFile(grant.workspaceId, path);
	}

	function bound() {
		const binding = options.binding();
		if (!binding) throw new Error("No formal scheme is attached to this chat.");
		return binding;
	}

	function workflowFile(path: string, maxBytes: number) {
		const file = worktreePath(path);
		if (!lstatSync(file).isFile() || realpathSync(file) !== resolve(realpathSync(grant.cwd), path))
			throw new Error("Invalid bound scheme workflow file.");
		const { content, meta } = readFile(grant.workspaceId, path, { maxBytes });
		if (!meta.text || !meta.hash) throw new Error("Invalid bound scheme workflow file.");
		return { content, hash: meta.hash };
	}

	function pointerHash(sid: string) {
		return workflowFile(`.generation/${sid}/current.json`, 4096).hash;
	}

	function currentPointer(binding: SchemeBinding) {
		if (pointerHash(binding.sessionId) !== binding.pointerSha256)
			throw new Error(
				"The saved scheme state no longer matches this chat’s last verified result. Inspect the bound session through the installed Skill before proceeding.",
			);
	}

	async function baselineStatus(signal?: AbortSignal) {
		const sid = options.requirementsSession();
		if (!sid)
			throw new Error(
				"Confirm the requirements baseline in this chat before generating a formal scheme.",
			);
		const { data } = await host.requirements("requirements_status", { session_id: sid }, signal);
		if (!data.ok || data.session_id !== sid || data.reason !== "complete" || !data.has_pair)
			throw new Error(
				"The requirements workflow in this chat does not have a current confirmed baseline.",
			);
		return {
			sid,
			baselineId: id.parse(data.baseline_id),
			version: revision.parse(data.baseline_version),
		};
	}

	async function approveBaseline() {
		if (turn.baseline) return true;
		const sid = options.requirementsSession();
		if (!sid) return false;
		try {
			return await perform(undefined, async () => {
				const hash = workflowFile(`.requirements/${sid}/current.json`, 4096).hash;
				const current = await baselineStatus();
				if (current.sid !== sid) return false;
				turn.baseline = { sid, hash, version: current.version };
				return true;
			});
		} catch {
			// Execution also rejects a missing or unconfirmed baseline.
			return false;
		}
	}

	async function baseline(signal?: AbortSignal, approved?: SchemeTurn["baseline"]) {
		const { sid, baselineId, version } = await baselineStatus(signal);
		const pointer = `.requirements/${sid}/current.json`;
		const before = workflowFile(pointer, 4096).hash;
		if (
			approved &&
			(approved.sid !== sid || approved.hash !== before || approved.version !== version)
		)
			throw new Error("The confirmed requirements changed while awaiting approval.");
		// Only resume a confirmed session. Status has no pair and read_view excludes pairs.
		const response = await host
			.requirements("requirements_resume", { session_id: sid }, signal)
			.catch(() => {
				host.assertActive(signal);
				throw new Error("Unable to verify the current confirmed baseline.");
			});
		const envelope = response.data;
		if (
			envelope.ok === false ||
			envelope.reason !== "complete" ||
			envelope.session_id !== sid ||
			before !== workflowFile(pointer, 4096).hash
		)
			throw new Error("The current confirmed baseline changed during verification.");
		const pair = requirementsPair.parse(envelope.pair);
		if (
			pair.document.baseline.baseline_id !== baselineId ||
			pair.receipt.revision !== version ||
			pair.receipt.artifact_type !== "design_requirement_baseline" ||
			pair.receipt.producer_skill !== requirementsSkill ||
			pair.receipt.artifact_id !== pair.document.export_id ||
			pair.receipt.revision !== pair.document.baseline.version
		)
			throw new Error("The requirements baseline and receipt do not match.");
		return {
			exactPair: object.parse(object.parse(parseWithExactNumbers(response.raw)).pair),
			binding: {
				sessionId: sid,
				baselineId: pair.document.baseline.baseline_id,
				receipt: pair.receipt,
			},
		};
	}

	function invalidateDisplay(binding: SchemeBinding) {
		const { state } = binding;
		if (state.kind !== "presented" || (!state.presentation.messageId && !state.selection)) return;
		const { messageId: _message, ...presentation } = state.presentation;
		const { selection: _selection, ...purposes } = state;
		host.assertActive();
		options.saveBinding({ ...binding, state: { ...purposes, presentation } });
	}

	async function requireBaseline(binding: SchemeBinding, signal?: AbortSignal) {
		const active = await baseline(signal);
		if (!isDeepStrictEqual(active.binding, binding.upstream)) {
			invalidateDisplay(binding);
			throw new Error(
				"The requirements baseline has changed. Explicitly revise the scheme against the new baseline.",
			);
		}
		return active;
	}

	async function invoke(
		name: SchemeOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		const { data } = await host.scheme(name, args, signal);
		return { value: resultSchema.parse(data) };
	}

	async function expand(
		sid: string,
		kind: "contexts" | "presentations" | "pairs" | "draft-progress",
		value: unknown,
		signal?: AbortSignal,
	) {
		const ref = reference.safeParse(value);
		if (!ref.success) return { value, raw: undefined };
		return readView(sid, kind, ref.data, signal);
	}

	async function readView(
		sid: string,
		kind: ReviewViewKind | "direction-drafts" | "designs" | "contexts" | "draft-progress",
		ref: z.infer<typeof storedReference> & { bytes?: number },
		signal?: AbortSignal,
	) {
		const { path, sha256: hash } = ref;
		let bytes = ref.bytes;
		if (path !== `.generation/${sid}/${kind}/${hash.slice(0, 32)}.json`)
			throw new Error("The scheme view is outside the current workflow and stage.");
		if (bytes !== undefined && bytes > viewLimit)
			throw new Error("The scheme view exceeds the DesignRail runner output limit.");
		const content: string[] = [];
		const hasher = createHash("sha256");
		let offset = 0;
		for (;;) {
			const response = await invoke(
				"scheme_read_view",
				{ session_id: sid, path, sha256: hash, offset },
				signal,
			);
			const fragment = page.parse(response.value);
			bytes ??= fragment.bytes;
			if (bytes > viewLimit)
				throw new Error("The scheme view exceeds the DesignRail runner output limit.");
			if (
				fragment.session_id !== sid ||
				fragment.sha256 !== hash ||
				fragment.bytes !== bytes ||
				fragment.offset !== offset ||
				fragment.next_offset !== offset + Buffer.byteLength(fragment.text) ||
				fragment.next_offset <= offset ||
				fragment.next_offset > bytes ||
				fragment.eof !== (fragment.next_offset === bytes)
			)
				throw new Error("The scheme view pages do not match the retained reference.");
			hasher.update(fragment.text);
			content.push(fragment.text);
			offset = fragment.next_offset;
			if (fragment.eof) break;
		}
		if (hasher.digest("hex") !== hash)
			throw new Error("The reconstructed scheme view failed its SHA-256 check.");
		const joined = content.join("");
		return { value: JSON.parse(joined) as unknown, raw: joined };
	}

	async function readSnapshot(sid: string, signal?: AbortSignal) {
		const pointer = workflowFile(`.generation/${sid}/current.json`, 4096);
		const ref = storedReference.parse(JSON.parse(pointer.content));
		const snapshot = snapshotSchema.parse((await readView(sid, "snapshots", ref, signal)).value);
		if (snapshot.session_id !== sid || pointer.hash !== pointerHash(sid))
			throw new Error("The scheme pointer changed during readback.");
		return { snapshot, ref, hash: pointer.hash };
	}

	async function readStaged(sid: string, input: unknown, signal?: AbortSignal) {
		const receipt = stagedProgress.extend({ all_candidates: reference.optional() }).parse(input);
		return stagedProgress.parse(
			receipt.all_candidates
				? {
						...receipt,
						candidates: (await expand(sid, "draft-progress", receipt.all_candidates, signal)).value,
					}
				: receipt,
		);
	}

	function verifySnapshot(
		snapshot: z.infer<typeof snapshotSchema>,
		value: z.infer<typeof successfulResult>,
	) {
		if (snapshot.run_id !== value.run_id || snapshot.revision !== value.revision)
			throw new Error("Scheme result differs from the current Host snapshot.");
	}

	function successful(result: SchemeResult, prior?: SchemeBinding) {
		const value = successfulResult.parse(result);
		if (prior && (value.session_id !== prior.sessionId || value.run_id !== prior.runId))
			throw new Error("The returned scheme belongs to another run or chat.");
		return value;
	}

	function bindingFor(
		result: z.infer<typeof successfulResult>,
		source: Pick<SchemeBinding, "designTaskId" | "upstream">,
		state: SchemeBinding["state"],
	): SchemeBinding {
		return {
			sessionId: result.session_id,
			runId: result.run_id,
			revision: result.revision,
			pointerSha256: pointerHash(result.session_id),
			upstream: source.upstream,
			designTaskId: source.designTaskId,
			state,
		};
	}

	function verifyDesign(
		doc: z.infer<typeof design>,
		binding: SchemeBinding,
		expectedRevision: number,
	) {
		if (
			doc.source.run_id !== binding.runId ||
			doc.revision !== expectedRevision ||
			doc.source_requirement_baseline_id !== binding.upstream.baselineId ||
			!isDeepStrictEqual(doc.source_requirement_baseline_ref, binding.upstream.receipt)
		)
			throw new Error("The scheme design does not match the bound run and requirements baseline.");
	}

	async function prepareReview(
		binding: SchemeBinding,
		signal?: AbortSignal,
	): Promise<DesignReviewInput> {
		const state = schemeReview(binding);
		if (!state) throw new Error("Only a submitted scheme can be reviewed.");
		host.assertActive(signal);
		const pointer = workflowFile(`.generation/${binding.sessionId}/current.json`, 4096);
		if (pointer.hash !== binding.pointerSha256)
			throw new Error("The saved scheme pointer changed before independent review.");
		const tracked: z.infer<typeof storedReference>[] = [];
		async function frozen(kind: ReviewViewKind, ref: z.infer<typeof storedReference>) {
			const value = await readView(binding.sessionId, kind, ref, signal);
			tracked.push(ref);
			return value;
		}
		const snapshotRef = state.snapshotRef;
		const snapshot = reviewSnapshot.parse((await frozen("snapshots", snapshotRef)).value);
		if (
			snapshot.session_id !== binding.sessionId ||
			snapshot.run_id !== binding.runId ||
			snapshot.revision !== state.receipt.revision ||
			!isDeepStrictEqual(snapshot.pair_ref, state.pairRef)
		)
			throw new Error("The review snapshot does not match the submitted scheme.");
		const original = await frozen("pairs", snapshot.pair_ref);
		const pair = reviewPair.parse(original.value);
		const exact = object.parse(parseWithExactNumbers(original.raw));
		verifyDesign(pair.document, binding, state.receipt.revision);
		if (
			!isDeepStrictEqual(pair.receipt, state.receipt) ||
			documentFingerprint(exact.document) !== state.documentFingerprint ||
			pair.document.confirmation.presentation_digest !== state.presentationDigest
		)
			throw new Error("The submitted scheme's original document no longer matches its receipt.");

		const base = await frozen("baselines", snapshot.baseline_ref);
		if (!isDeepStrictEqual(requirementsPair.parse(base.value).receipt, binding.upstream.receipt))
			throw new Error("The stored requirements are not the submitted scheme's requirements.");
		const baselineFingerprint = documentFingerprint(parseWithExactNumbers(base.raw));
		const published = await frozen("presentations", snapshot.presentation_ref);
		const shown = presentation.parse(published.value);
		if (
			shown.presentation_digest !== state.presentationDigest ||
			!isDeepStrictEqual(shown.candidate_refs, pair.document.confirmation.candidate_refs)
		)
			throw new Error("The checker result belongs to a different shown scheme.");
		const evidence = [
			designReviewEvidence("requirements", snapshot.baseline_ref.path, base.raw),
			designReviewEvidence("scheme", snapshot.pair_ref.path, original.raw),
			designReviewEvidence(
				"checker",
				`${snapshot.presentation_ref.path}#/check_report`,
				JSON.stringify(object.parse(parseWithExactNumbers(published.raw)).check_report),
			),
		];
		const reviewArgs = {
			session_id: binding.sessionId,
			review_pair_sha256: state.pairRef.sha256,
			snapshot_sha256: snapshotRef.sha256,
		};
		const manifest = await host.scheme("scheme_review_evidence", reviewArgs, signal);
		const inventory = z
			.object({
				ok: z.literal(true),
				review_pair_sha256: z.literal(state.pairRef.sha256),
				snapshot_sha256: z.literal(snapshotRef.sha256),
				summary: z.array(z.object({ result_ref: id })),
				references: z.array(storedReference.extend({ result_ref: id, required: z.boolean() })),
			})
			.parse(manifest.data);
		const optional = new Set(inventory.summary.map((row) => row.result_ref));
		if (optional.size !== inventory.summary.length)
			throw new Error("Duplicate review evidence summary.");
		if (optional.size) {
			// Preserve number tokens. The review runtime checks the budget of the entire encoded request.
			const summary = object.parse(parseWithExactNumbers(manifest.raw)).summary;
			evidence.push(
				designReviewEvidence(
					"uncited-trials",
					`${snapshotRef.path}#/tools`,
					JSON.stringify(summary),
				),
			);
		}
		for (const { result_ref: key, required, ...ref } of inventory.references) {
			if (!isDeepStrictEqual(snapshot.tools[key], ref) || required === optional.has(key))
				throw new Error("Review evidence differs from the submitted snapshot or summary.");
			optional.delete(key);
			const tool = await frozen(reviewToolKind.parse(ref.path.split("/")[2]), ref);
			evidence.push(designReviewEvidence(key, ref.path, tool.raw, required));
		}
		if (optional.size) throw new Error("Review summary refers to missing evidence.");
		const publicTask = [
			...new Set([
				...pair.document.input_sources.map((source) => source.text),
				pair.document.task_scope.message,
				pair.document.confirmation.message_text,
			]),
		].join("\n\n");

		async function verifyCurrent(checkSignal?: AbortSignal) {
			host.assertActive(checkSignal);
			const current = options.binding();
			if (
				!current ||
				current.sessionId !== binding.sessionId ||
				current.runId !== binding.runId ||
				!isDeepStrictEqual(schemeReview(current), state)
			)
				throw new Error("The scheme version changed during independent review.");
			const active = await perform(checkSignal, async () => {
				const baseline = await requireBaseline(binding, checkSignal);
				// Only the generation host can reverify raw files behind the snapshot references.
				const refreshed = await host.scheme("scheme_review_evidence", reviewArgs, checkSignal);
				if (refreshed.raw !== manifest.raw)
					throw new Error("The submitted evidence inventory changed during independent review.");
				return baseline;
			});
			if (documentFingerprint(active.exactPair) !== baselineFingerprint)
				throw new Error("The stored requirements changed during independent review.");
			for (const ref of tracked) {
				if (workflowFile(ref.path, viewLimit).hash !== ref.sha256)
					throw new Error("The scheme or its evidence changed during independent review.");
			}
			currentPointer(current);
			host.assertActive(checkSignal);
		}
		return {
			publicTask,
			report: formatDesignReviewReport(
				pair.document,
				shown.check_report,
				object.parse(exact.document),
			),
			evidence,
			verifyCurrent,
		};
	}

	function failure(result: SchemeResult) {
		return { ...result, isError: true };
	}

	async function editableDraft(draftBinding: string, signal?: AbortSignal) {
		const binding = bound();
		const state = binding.state;
		if (state.kind !== "draft")
			throw new Error(
				"No current authorized scheme draft. Explicitly start, revise, or continue the current scheme generation.",
			);
		if (draftBinding !== state.draftBinding)
			throw new Error("The scheme draft was produced for an older context.");

		await requireBaseline(binding, signal);
		currentPointer(binding);
		turn.editing = true;
		return { binding, state };
	}

	function sendDraft(
		command: "stage" | "apply" | "calculate",
		sid: string,
		json: string,
		signal?: AbortSignal,
	) {
		return invoke(
			`scheme_${command}`,
			{ session_id: sid, [command === "apply" ? "draft" : "input"]: inlineObject(json) },
			signal,
		);
	}

	async function openDraft(
		result: SchemeResult,
		source: z.infer<typeof upstream>,
		taskId: string | undefined,
		signal?: AbortSignal,
		prior?: SchemeBinding,
	) {
		if (!result.ok) return failure(result);
		const value = successful(result, prior);
		const binding = digest.parse(value.draft_binding);
		if (value.reason !== "model_work")
			throw new Error("The runner did not open a formal scheme draft.");
		const expanded = await expand(value.session_id, "contexts", value.view, signal);
		const view = z
			.looseObject({
				mode: z.literal("formal"),
				run_id: id,
				revision,
				draft_binding: digest,
				baseline: requirementsPair,
				current_design: object.nullable(),
			})
			.parse(expanded.value);
		if (
			view.run_id !== value.run_id ||
			view.revision !== value.revision ||
			view.draft_binding !== binding ||
			view.baseline.document.baseline.baseline_id !== source.baselineId ||
			!isDeepStrictEqual(view.baseline.receipt, source.receipt)
		)
			throw new Error("The scheme draft view does not match the bound baseline and revision.");
		options.saveBinding(
			bindingFor(
				value,
				{ upstream: source, designTaskId: taskId },
				{ kind: "draft", draftBinding: binding },
			),
		);
		turn.editing = true;
		options.onPresentation(undefined);
		return {
			...value,
			view,
			confirmed_hard_constraints: view.baseline.document.requirements
				.filter(
					({ status, definition }) =>
						status === "confirmed" && definition.content_role === "hard_constraint",
				)
				.map(({ requirement_id, definition }) => ({
					requirement_id,
					direct_constraint_statement: definition.statement,
					baseline_target_criterion: definition.verification.criterion,
					baseline_definition_ref: `baseline:${requirement_id}#/definition`,
				})),
			tool_instruction: view.current_design
				? "Submit the changes in one scheme_apply call. Pass draft_json containing draft_binding and revision, following revision_template and revision_instructions. Include only changed values and any necessary reassessments. The runner checks the full result."
				: firstStageInstruction +
					" Pass the returned draft_binding. Each stage receipt suggests the next field. Follow field_contract and domain_guidance as you reach each field. After the first receipt you can group related fields.",
		};
	}

	function baselineArgs(pair: Record<string, unknown>) {
		return { baseline_document: pair.document, baseline_receipt: pair.receipt };
	}

	async function bindTask(
		requirements: string,
		generation: string,
		signal?: AbortSignal,
		task?: string,
	) {
		const { data } = await host.exploration(
			"scheme_task_bind",
			task
				? { design_task_id: task, requirements_session_id: requirements }
				: { requirements_session_id: requirements, generation_session_id: generation },
			signal,
		);
		const linked = z
			.object({
				ok: z.literal(true),
				design_task_id: designTaskId,
				workflows: z.object({
					requirements: z.object({ session_id: z.literal(requirements) }),
					generation: z.object({ session_id: z.literal(generation) }),
				}),
			})
			.safeParse(data);
		if (!linked.success || (task && linked.data.design_task_id !== task))
			throw new Error("请核对此方案与已确认需求的任务归属。");
		return linked.data.design_task_id;
	}

	// Sandbox selection cannot use the workbench MCP process. Verify only its bound immutable inputs.
	function selectionFile(
		prefix: string,
		kind: "snapshots" | "receipts",
		ref: z.infer<typeof storedReference>,
	) {
		if (ref.path !== `${prefix}/${kind}/${ref.sha256.slice(0, 32)}.json`)
			throw new Error("Invalid selection source path.");
		const file = workflowFile(ref.path, viewLimit);
		if (file.hash !== ref.sha256) throw new Error("Selection source changed.");
		return JSON.parse(file.content) as unknown;
	}

	async function selectionInputs(signal?: AbortSignal) {
		const binding = bound();
		if (binding.state.kind !== "presented" || !binding.state.selection)
			throw new Error(
				"Authorize at least two eligible candidates in the ordinary chat before starting selection.",
			);
		if (!binding.designTaskId)
			throw new Error("此方案尚无已核实的任务号。请先核对方案和需求的任务归属。");
		const selected = binding.state.selection;
		host.assertActive(signal);
		const sid = binding.upstream.sessionId;
		if (sid !== options.requirementsSession())
			throw new Error("The requirements baseline has changed.");
		const req = `.requirements/${sid}`;
		const gen = `.generation/${binding.sessionId}`;
		const pointer = workflowFile(`${req}/current.json`, 4096);
		const state = z
			.object({
				format: z.literal(6),
				session_id: z.literal(sid),
				context_ref: z.null(),
				pair_ref: storedReference,
				receipt_ref: storedReference,
				baseline_id: z.literal(binding.upstream.baselineId),
				version: z.literal(binding.upstream.receipt.revision),
			})
			.parse(selectionFile(req, "snapshots", storedReference.parse(JSON.parse(pointer.content))));
		const baselineReceipt = receipt.parse(selectionFile(req, "receipts", state.receipt_ref));
		const current = workflowFile(`${gen}/current.json`, 4096);
		if (current.hash !== binding.pointerSha256)
			throw new Error("The scheme changed before selection.");
		const snapshot = reviewSnapshot.parse(
			selectionFile(gen, "snapshots", storedReference.parse(JSON.parse(current.content))),
		);
		if (
			snapshot.session_id !== binding.sessionId ||
			snapshot.run_id !== binding.runId ||
			snapshot.revision !== binding.revision ||
			!isDeepStrictEqual(snapshot.pair_ref, selected.pairRef) ||
			!isDeepStrictEqual(snapshot.presentation_ref, binding.state.presentation.ref)
		)
			throw new Error("The selection authorization is outside this chat’s current scheme.");
		if (
			!isDeepStrictEqual(baselineReceipt, binding.upstream.receipt) ||
			state.pair_ref.sha256 !== snapshot.baseline_ref.sha256 ||
			pointer.hash !== workflowFile(`${req}/current.json`, 4096).hash
		)
			throw new Error("The selection handoff documents, receipts or authorization differ.");
		currentPointer(binding);
		host.assertActive(signal);
		return {
			designTaskId: binding.designTaskId,
			baselineReceipt,
			schemeReceipt: selected.receipt,
		};
	}

	const tools = [
		...createExplorationTools(
			options,
			async ({ session_id: sid, revision: expected }, workflows, signal) => {
				const pointer = workflowFile(`.generation/${sid}/current.json`, 4096);
				const ref = storedReference.parse(JSON.parse(pointer.content));
				const {
					generation: { snapshot_ref, design_ref },
				} = z
					.object({
						generation: z.object({ snapshot_ref: storedReference, design_ref: storedReference }),
					})
					.parse(workflows);
				if (ref.path !== snapshot_ref.path || ref.sha256 !== snapshot_ref.sha256)
					throw new Error("探索方案版本不一致。");
				const saved = z
					.object({
						mode: z.literal("exploratory"),
						revision,
						schemes: z.array(
							z.object({
								concept_scheme_id: id,
								name: z.string(),
								key_parameters: z.array(object),
								analyses: z.array(
									z.object({
										analysis_id: id,
										conditions: z.unknown(),
										subject: z.string(),
										result: z.unknown(),
									}),
								),
							}),
						),
					})
					.parse((await readView(sid, "designs", design_ref, signal)).value);
				if (saved.revision !== expected || pointer.hash !== pointerHash(sid))
					throw new Error("探索方案在读取时发生变化。");
				return saved.schemes;
			},
			async (sid, ref, signal) => {
				const page = await readView(sid, "direction-drafts", storedReference.parse(ref), signal);
				return object.parse(parseWithExactNumbers(page.raw));
			},
		),
		tool({
			name: "scheme_start",
			isEnabled: () => !options.exploration()?.hasStaged,
			description:
				"Start formal concept scheme generation only on the user's explicit request, using this chat's current confirmed requirements. Set candidate_count to the requested number or null if unspecified.",
			parameters: z.object({ candidate_count: z.number().int().positive().nullish() }),
			needsApproval: approveBaseline,
			errorFunction: null,
			execute: (_input, _context, details) =>
				perform(details?.signal, async () => {
					if (!turn.baseline)
						throw new Error("Confirm the requirements baseline before opening a draft.");
					const message = approvedMessage(_context, "scheme_start", details?.toolCall?.callId);
					if (turn.startAttempted)
						throw new Error("本轮已请求启动方案。请先核对工程会话，不要自动重试。");
					const { data: tasks } = await host.exploration("scheme_tasks", {}, details?.signal);
					if (!tasks.ok || typeof tasks.persistence_ready !== "boolean")
						throw new Error("无法核验设计任务的写入条件，请检查工程服务安装。");
					if (!tasks.persistence_ready)
						throw new Error(
							"未启动方案。请在项目 .gitignore 中忽略 /.design-tasks/，并确认其中没有已跟踪文件。",
						);
					const count = _input.candidate_count ?? undefined;

					const current = await baseline(details?.signal, turn.baseline);
					const prior = options.binding();
					if (prior) {
						currentPointer(prior);
						if (prior.upstream.baselineId === current.binding.baselineId)
							throw new Error(
								"This requirements baseline already has a formal scheme. Ask to revise or view it.",
							);
					}
					if (prior?.upstream.sessionId === current.binding.sessionId)
						throw new Error("A different baseline needs an independent requirements session.");
					turn.startAttempted = true;
					const result = await invoke(
						"scheme_start",
						{
							new_session: true,
							message_text: message,
							design_depth: "concept",
							...(count === undefined ? {} : { candidate_count: count }),
							...baselineArgs(current.exactPair),
						},
						details?.signal,
					).catch(() => {
						host.assertActive(details?.signal);
						throw new Error("无法确认方案是否已创建。请先核对工程会话，不要自动重试。");
					});
					if (!result.value.ok) return failure(result.value);
					const started = successful(result.value);
					if (started.session_id === prior?.sessionId || started.reason !== "model_work")
						throw new Error("Expected a new formal scheme session.");
					const taskId = await bindTask(
						current.binding.sessionId,
						started.session_id,
						details?.signal,
					).catch(() => {
						host.assertActive(details?.signal);
						throw new Error(
							`方案会话 ${started.session_id} 已创建，任务归属未核实。请核对项目任务，不要自动重试。`,
						);
					});
					return openDraft(result.value, current.binding, taskId, details?.signal);
				}),
		}),
		tool({
			name: "scheme_stage",
			isEnabled: () => options.binding()?.state.kind === "draft",
			description:
				"Save a small group of fields in the current first draft. Use null candidate_key for shared fields, or the same local_key for each part of a candidate. To discard a mistakenly keyed candidate, pass its key and fields_json containing null. Returns a digest and missing fields.",
			parameters: z.object({
				draft_binding: digest,
				candidate_key: id.nullable(),
				fields_json: z
					.string()
					.min(2)
					.max(2 * 1024 * 1024),
			}),
			needsApproval: async () => !turn.editing,
			errorFunction: null,
			execute: ({ draft_binding, candidate_key, fields_json }, _context, details) =>
				perform(details?.signal, async () => {
					if (!turn.editing) approvedMessage(_context, "scheme_stage", details?.toolCall?.callId);
					const { binding, state } = await editableDraft(draft_binding, details?.signal);
					if (binding.revision !== 0) throw new Error("Use revision edits for an existing scheme.");
					object.nullable().parse(JSON.parse(fields_json));
					const input = `{"draft_binding":${JSON.stringify(draft_binding)},"candidate_key":${JSON.stringify(candidate_key)},"fields":${fields_json}}`;
					const result = await sendDraft("stage", binding.sessionId, input, details?.signal);
					if (!result.value.ok) return failure(result.value);
					const value = successful(result.value, binding);
					if (
						value.reason !== "draft_staged" ||
						value.revision !== binding.revision ||
						value.draft_binding !== draft_binding
					)
						throw new Error("The runner did not save fields in the current scheme draft.");
					const staged = await readStaged(binding.sessionId, value.staged, details?.signal);
					options.saveBinding(bindingFor(value, binding, { ...state, staged }));
					return { ...value, staged, tool_instruction: nextStageInstruction(staged) };
				}),
		}),
		tool({
			name: "scheme_calculate",
			isEnabled: () => Boolean(options.binding()),
			description:
				"Run the installed scheme Host calculation with its closed JSON request. For a staged candidate supply candidate_key, staged_digest and current draft_binding. For a published candidate supply candidate_id and candidate_revision. Incorporate result_ref into the matching analysis.",
			parameters: z.object({
				request_json: z
					.string()
					.min(2)
					.max(256 * 1024),
				draft_binding: digest.nullable(),
			}),
			needsApproval: async () => !turn.editing,
			errorFunction: null,
			execute: ({ request_json, draft_binding }, _context, details) =>
				perform(details?.signal, async () => {
					if (!turn.editing)
						approvedMessage(_context, "scheme_calculate", details?.toolCall?.callId);
					const request = calculation.parse(JSON.parse(request_json));
					const binding = bound();
					const { state } = binding;
					if (state.kind === "draft" && draft_binding !== state.draftBinding)
						throw new Error("Supply the latest draft binding before calculating.");
					if (
						"candidate_key" in request &&
						(state.kind !== "draft" ||
							request.staged_digest !== state.staged?.digest ||
							!state.staged.candidates.some(
								(candidate) => candidate.local_key === request.candidate_key,
							))
					)
						throw new Error("Calculate against the current staged candidate and digest.");
					const signal = details?.signal;
					await requireBaseline(binding, signal);
					currentPointer(binding);
					if (state.kind === "draft") turn.editing = true;
					const result = await sendDraft("calculate", binding.sessionId, request_json, signal);
					if (!result.value.ok) return failure(result.value);
					const calculated = resultSchema
						.extend({
							reason: z.literal("tool_result"),
							result_ref: z.string().regex(/^calculation:[a-f0-9]{64}$/),
							result: z.unknown(),
							reused: z.literal(true).optional(),
						})
						.parse(result.value);
					const record = reference.safeParse(calculated.result);
					const calculationResult = record.success
						? (await readView(binding.sessionId, "calculations", record.data, signal)).value
						: calculated.result;
					const verified = z
						.looseObject({
							numerically_verified: z.literal(true),
							conclusions: z.array(z.looseObject({ value: z.number(), unit: z.string() })).min(1),
						})
						.parse(calculationResult);
					let nextState = state;
					if (calculated.reused && calculated.next === undefined) {
						currentPointer(binding);
					} else {
						const next = successful(resultSchema.parse(calculated.next), binding);
						if (next.revision !== binding.revision)
							throw new Error("The calculation changed the scheme revision.");
						const { snapshot, hash } = await readSnapshot(binding.sessionId, signal);
						verifySnapshot(snapshot, next);
						if (state.kind === "draft") {
							const draftBinding = digest.parse(next.draft_binding);
							const view = object.parse(
								(await expand(binding.sessionId, "contexts", next.view, signal)).value,
							);
							if (
								view.draft_binding !== draftBinding ||
								view.run_id !== binding.runId ||
								view.revision !== binding.revision
							)
								throw new Error("The calculation returned a mismatched draft view.");
							const staged =
								next.staged === undefined
									? undefined
									: await readStaged(binding.sessionId, next.staged, signal);
							nextState = { kind: "draft", draftBinding, staged };
						} else if (!isDeepStrictEqual(snapshot.presentation_ref, state.presentation.ref)) {
							throw new Error("The calculation changed the frozen scheme presentation.");
						}
						if (hash !== pointerHash(binding.sessionId))
							throw new Error("The calculation pointer changed during readback.");
						host.assertActive(signal);
						options.saveBinding({ ...binding, pointerSha256: hash, state: nextState });
					}
					return {
						ok: true,
						reason: calculated.reason,
						result_ref: calculated.result_ref,
						result: verified,
						reused: calculated.reused,
						...(nextState.kind === "draft"
							? { draft_binding: nextState.draftBinding, staged: nextState.staged }
							: {}),
					};
				}),
		}),

		tool({
			name: "scheme_apply",
			isEnabled: () => options.binding()?.state.kind === "draft",
			description:
				"Validate and publish the current scheme. For the first draft pass draft_json with only draft_binding and the latest staged_digest. For an existing scheme pass draft_binding and revision edits. A successful apply displays the frozen review.",
			parameters: z.object({
				draft_json: z
					.string()
					.min(2)
					.max(2 * 1024 * 1024),
			}),
			needsApproval: async () => !turn.editing,
			errorFunction: null,
			execute: ({ draft_json }, _context, details) =>
				perform(details?.signal, async () => {
					if (!turn.editing) approvedMessage(_context, "scheme_apply", details?.toolCall?.callId);
					const submission = boundSubmission.parse(JSON.parse(draft_json));
					const { binding, state: draftState } = await editableDraft(
						submission.draft_binding,
						details?.signal,
					);
					let result: Awaited<ReturnType<typeof invoke>>;
					if (binding.revision === 0) {
						const final = stagedSubmission.parse(submission);
						if (final.staged_digest !== draftState.staged?.digest)
							throw new Error("Submit the latest staged digest from this draft.");
						result = await invoke(
							"scheme_apply",
							{ session_id: binding.sessionId, staged: final.staged_digest },
							details?.signal,
						);
					} else {
						result = await sendDraft("apply", binding.sessionId, draft_json, details?.signal);
					}
					if (!result.value.ok) {
						const rejected = failure(result.value);
						const factError = z
							.object({
								code: z.enum(["fact_value_mismatch", "fact_semantic_mismatch"]),
								message: id,
							})
							.safeParse(result.value.error);
						const retry =
							binding.revision === 0
								? "Use scheme_stage to save only the missing or corrected fields, then submit the latest staged digest."
								: "Resubmit the corrected revision edits.";
						if (!factError.success) return { ...rejected, tool_instruction: retry };
						return {
							...rejected,
							tool_instruction:
								`Repair the rejected key parameter ${factError.data.message}. ` +
								"If its source provides a single usable scalar, copy the complete exact quantity name, value, and unit. " +
								"Otherwise correct the unsupported fact while preserving the operating conditions and all requirement checks. " +
								retry,
						};
					}
					const value = successful(result.value, binding);
					if (value.reason !== "required_user" || value.revision !== binding.revision + 1)
						throw new Error("The runner did not return the next frozen scheme revision.");
					const expanded = await expand(
						binding.sessionId,
						"presentations",
						value.presentation,
						details?.signal,
					);
					const shown = presentation.parse(expanded.value);
					verifyDesign(shown.design, binding, value.revision);
					if (
						shown.revision !== value.revision ||
						shown.candidate_refs.length !== shown.design.schemes.length ||
						shown.candidate_refs.some((ref, index) => {
							const candidate = shown.design.schemes[index];
							return (
								!candidate ||
								candidate.concept_scheme_id !== ref.concept_scheme_id ||
								candidate.revision !== ref.revision
							);
						})
					)
						throw new Error("The frozen review candidate references do not match the design.");
					const { snapshot } = await readSnapshot(binding.sessionId, details?.signal);
					verifySnapshot(snapshot, value);
					const eligible = shown.candidate_refs.filter((ref) =>
						shown.design.candidate_eligibility.some(
							(row) =>
								row.status !== "blocked" &&
								row.concept_scheme_id === ref.concept_scheme_id &&
								row.revision === ref.revision,
						),
					);
					const state = {
						kind: "presented",
						presentation: {
							ref: storedReference.parse(snapshot.presentation_ref),
							digest: shown.presentation_digest,
							revision: shown.revision,
							candidates: shown.candidate_refs,
							eligible,
							conditional: shown.design.candidate_eligibility
								.filter((row) => row.status === "conditional")
								.map((row) => row.concept_scheme_id),
						},
					} as const;
					options.saveBinding(bindingFor(value, binding, state));
					turn.editing = false;
					options.onPresentation({
						workflow: "scheme",
						id: shown.presentation_digest,
						markdown: renderScheme(shown, binding.upstream),
						applyCallId: details?.toolCall?.callId,
					});
					return { ...value, presentation: shown };
				}),
		}),
		tool({
			name: "scheme_status",
			isEnabled: () => Boolean(options.binding()),
			description:
				"Read the scheme workflow and the independent review status for its current submitted version. Explicit redisplay shows the current frozen presentation." +
				(options.onIndependentReview ? " Call scheme_retry_review for a retry request." : ""),
			parameters: z.object({ redisplay: z.boolean().nullish() }),
			errorFunction: null,
			execute: (_input, _context, details) =>
				perform(details?.signal, async () => {
					const binding = bound();
					currentPointer(binding);
					const active = await baselineStatus(details?.signal);
					const upstream_current =
						active.sid === binding.upstream.sessionId &&
						active.baselineId === binding.upstream.baselineId &&
						active.version === binding.upstream.receipt.revision;
					const state = binding.state;
					const status = successful(
						(await invoke("scheme_status", { session_id: binding.sessionId }, details?.signal))
							.value,
						binding,
					);
					if (
						status.mode !== "formal" ||
						status.revision !== binding.revision ||
						(state.kind === "draft"
							? status.has_context !== true ||
								status.staged_digest !== (state.staged?.digest ?? null)
							: status.has_context !== false ||
								status.presentation_digest !== state.presentation.digest ||
								!isDeepStrictEqual(status.presentation_ref, state.presentation.ref))
					)
						throw new Error("Scheme status does not match the bound revision.");
					currentPointer(binding);

					if (!upstream_current) invalidateDisplay(binding);
					if (upstream_current && state.kind === "presented" && _input.redisplay) {
						const show = state.presentation;
						const frozen = await readView(
							binding.sessionId,
							"presentations",
							show.ref,
							details?.signal,
						);
						const value = presentation.parse(frozen.value);
						if (value.presentation_digest !== show.digest)
							throw new Error("Scheme display changed.");
						currentPointer(binding);
						const { messageId: _message, ...retained } = show;
						options.saveBinding({ ...binding, state: { ...state, presentation: retained } });
						options.onPresentation({
							workflow: "scheme",
							id: show.digest,
							markdown: renderScheme(value, binding.upstream),
							applyCallId: details?.toolCall?.callId,
						});
					}
					return {
						ok: true,
						reason: "status",
						session_id: binding.sessionId,
						run_id: binding.runId,
						revision: binding.revision,
						baseline_id: binding.upstream.baselineId,
						baseline_revision: binding.upstream.receipt.revision,
						upstream_current,
						state: state.kind,
						...(state.kind === "draft"
							? {
									draft_binding: state.draftBinding,
									staged: state.staged,
									...(upstream_current && binding.revision === 0
										? {
												tool_instruction: state.staged
													? nextStageInstruction(state.staged)
													: firstStageInstruction,
											}
										: {}),
								}
							: {}),
						...(state.kind === "presented"
							? {
									presentation_digest: state.presentation.digest,
									candidate_refs: state.presentation.candidates,
									eligible_candidate_refs: state.presentation.eligible,
									displayed: upstream_current && !!state.presentation.messageId,
									receipt: state.review?.receipt,
									selection_receipt: upstream_current ? state.selection?.receipt : undefined,
									independent_review: upstream_current
										? options.independentReviewStatus(binding)
										: { status: "outdated" },
								}
							: {}),
					};
				}),
		}),
		tool({
			name: "scheme_revise",
			isEnabled: () =>
				!options.exploration()?.hasStaged &&
				Boolean(options.binding() || options.exploration()?.revision),
			description:
				"Open a fresh source-bound draft after an explicit user request to revise the current concept scheme. A changed requirements baseline requires the user to explicitly ask to revise against the updated baseline.",
			parameters: z.object({}),
			needsApproval: approveBaseline,
			errorFunction: null,
			execute: (_input, context, details) =>
				perform(details?.signal, async () => {
					if (!turn.baseline)
						throw new Error("Confirm the requirements baseline before opening a draft.");
					const message = approvedMessage(context, "scheme_revise", details?.toolCall?.callId);
					const exploration = options.exploration();
					if (!options.binding() && exploration?.generationSessionId) {
						const current = await baseline(details?.signal, turn.baseline);
						const sid = exploration.generationSessionId;
						const taskId = await bindTask(
							current.binding.sessionId,
							sid,
							details?.signal,
							exploration.designTaskId,
						);
						const result = await invoke(
							"scheme_revise",
							{ session_id: sid, message_text: message, ...baselineArgs(current.exactPair) },
							details?.signal,
						);
						return openDraft(result.value, current.binding, taskId, details?.signal);
					}

					const binding = bound();

					const current = await baseline(details?.signal, turn.baseline);
					const rebind = !isDeepStrictEqual(current.binding, binding.upstream);
					if (current.binding.baselineId !== binding.upstream.baselineId)
						throw new Error(
							"The confirmed requirements now have another identity. Explicitly start a new formal scheme for that baseline.",
						);
					currentPointer(binding);
					const result = await invoke(
						"scheme_revise",
						{
							session_id: binding.sessionId,
							message_text: message,
							...(rebind ? baselineArgs(current.exactPair) : {}),
						},
						details?.signal,
					);
					return openDraft(
						result.value,
						current.binding,
						binding.designTaskId,
						details?.signal,
						binding,
					);
				}),
		}),
		...(["review", "selection"] as const).map((purpose) =>
			tool({
				name: purpose === "review" ? "scheme_review" : "scheme_authorize_selection",
				needsApproval: async (_, input) => {
					const state = options.binding()?.state;
					return (
						state?.kind === "presented" &&
						Boolean(state.presentation.messageId) &&
						state.presentation.messageId === options.priorDisplay() &&
						state.presentation.digest === input.presentation_digest
					);
				},
				isEnabled: () => options.binding()?.state.kind === "presented",
				description:
					purpose === "review"
						? "Commit the current displayed candidate set for review after explicit confirmation."
						: "Authorize at least two exact eligible candidate IDs for selection after the user names them in the current message, against the immediately preceding frozen display.",
				parameters:
					purpose === "review"
						? z.object({ presentation_digest: digest })
						: z.object({ presentation_digest: digest, candidate_ids: z.array(id).min(2) }),
				errorFunction: null,
				execute: (input, _context, details) =>
					perform(details?.signal, async () => {
						const binding = bound();
						if (binding.state.kind !== "presented")
							throw new Error(
								"An explicit decision about the current displayed scheme is required.",
							);
						const { state } = binding;
						const frozen = state.presentation;
						if (
							input.presentation_digest !== frozen.digest ||
							!frozen.messageId ||
							frozen.messageId !== options.priorDisplay()
						)
							throw new Error(
								"Confirm the current displayed scheme set, not an older or another chat's version.",
							);
						let authorized = frozen.candidates;
						if (purpose === "selection") {
							const chosen = z
								.array(id)
								.min(2)
								.parse("candidate_ids" in input ? input.candidate_ids : undefined);
							if (new Set(chosen).size !== chosen.length)
								throw new Error("Choose distinct eligible candidates.");
							authorized = chosen.map((candidate) => {
								const ref = frozen.eligible.find((item) => item.concept_scheme_id === candidate);
								if (!ref)
									throw new Error(
										"Only eligible candidates in the frozen display may be authorized.",
									);
								return ref;
							});
						}
						const message = approvedMessage(
							_context,
							purpose === "review" ? "scheme_review" : "scheme_authorize_selection",
							details?.toolCall?.callId,
						);
						const signal = details?.signal;
						await requireBaseline(binding, signal);
						currentPointer(binding);
						const prior = await readSnapshot(binding.sessionId, signal);
						const shown = presentation.parse(
							(await readView(binding.sessionId, "presentations", frozen.ref, signal)).value,
						);
						if (
							!isDeepStrictEqual(prior.snapshot.presentation_ref, frozen.ref) ||
							prior.snapshot.run_id !== binding.runId ||
							prior.snapshot.revision !== binding.revision
						)
							throw new Error("The bound scheme presentation is no longer current.");
						const decision = {
							presentation_digest: shown.presentation_digest,
							presentation_revision: shown.revision,
							purposes: shown.purposes,
						};
						if (
							!decision.purposes.includes(purpose) ||
							decision.presentation_digest !== frozen.digest ||
							decision.presentation_revision !== frozen.revision
						)
							throw new Error(
								"The requested decision does not match the current Host presentation.",
							);
						currentPointer(binding);
						options.assertCurrentApproval(details?.toolCall?.callId);
						const result = await invoke(
							"scheme_decide",
							{
								session_id: binding.sessionId,
								purpose,
								presentation_digest: frozen.digest,
								...(authorized.length
									? { candidate_id: authorized.map((c) => c.concept_scheme_id) }
									: {}),
								message_text: message,
							},
							signal,
						);
						if (!result.value.ok) return failure(result.value);
						const value = successful(result.value, binding);
						if (
							!["complete", "stage_result"].includes(value.reason ?? "") ||
							value.revision !== binding.revision + 1
						)
							throw new Error("The runner did not return the next committed scheme revision.");
						const {
							snapshot,
							ref: snapshotRef,
							hash,
						} = await readSnapshot(binding.sessionId, signal);
						verifySnapshot(snapshot, value);
						if (!isDeepStrictEqual(snapshot.presentation_ref, frozen.ref))
							throw new Error("The committed purpose changed the frozen presentation.");
						const context = decisionContext.parse(value.decision_context);
						if (
							context.presentation_digest !== frozen.digest ||
							context.presentation_revision !== frozen.revision
						)
							throw new Error("The Host decision context differs from the authorized display.");
						const pairRef = storedReference.parse(snapshot.pair_ref);
						const original = await readView(binding.sessionId, "pairs", pairRef, signal);
						const pair = (purpose === "review" ? reviewPair : selectionPair).parse(original.value);
						verifyDesign(pair.document, binding, value.revision);
						if (
							pair.receipt.artifact_type !== "concept_scheme_set" ||
							pair.receipt.producer_skill !== schemeSkill ||
							pair.receipt.artifact_id !== pair.document.scheme_set_id ||
							pair.receipt.revision !== value.revision ||
							pair.document.confirmation.message_text !== message ||
							pair.document.confirmation.presentation_digest !== frozen.digest ||
							!isDeepStrictEqual(pair.document.confirmation.candidate_refs, authorized) ||
							!isDeepStrictEqual(
								pair.document.authorized_candidate_refs,
								purpose === "selection" ? authorized : [],
							)
						)
							throw new Error("The committed scheme, decision and receipt do not match.");
						const retained = {
							receipt: pair.receipt,
							pairRef,
							snapshotRef,
							presentationDigest: frozen.digest,
							documentFingerprint: documentFingerprint(
								object.parse(parseWithExactNumbers(original.raw)).document,
							),
						};
						const { messageId: _message, ...retainedPresentation } = frozen;
						const next = bindingFor(
							value,
							binding,
							purpose === "review"
								? { kind: "presented", presentation: retainedPresentation, review: retained }
								: {
										kind: "presented",
										presentation: retainedPresentation,
										review: state.review,
										selection: { ...retained, authorized },
									},
						);
						if (next.pointerSha256 !== hash)
							throw new Error("The scheme changed after purpose verification.");
						host.assertActive(signal);
						options.saveBinding(next);
						options.onPresentation(undefined);
						const independent =
							purpose === "review"
								? options.onIndependentReview?.(
										(checkSignal) => perform(checkSignal, () => prepareReview(next, checkSignal)),
										"commit",
										details?.toolCall?.callId,
									)
								: undefined;
						return {
							...value,
							pair,
							...(independent
								? { independent_review: independent }
								: { independent_review: options.independentReviewStatus(next) }),
						};
					}),
			}),
		),
		...(options.onIndependentReview
			? [
					tool({
						name: "scheme_retry_review",
						isEnabled: () => Boolean(schemeReview(options.binding())),
						description:
							"Checks the current version's independent review record and retries an interrupted review.",
						parameters: z.object({}),
						needsApproval: true,
						errorFunction: null,
						execute: (_input, _context, details) =>
							perform(details?.signal, async () => {
								approvedMessage(_context, "scheme_retry_review", details?.toolCall?.callId);
								const binding = bound();
								if (!schemeReview(binding))
									throw new Error("Only a submitted scheme can be reviewed.");
								await requireBaseline(binding, details?.signal);
								currentPointer(binding);
								options.assertCurrentApproval(details?.toolCall?.callId);
								const review = options.onIndependentReview?.(
									(signal) => perform(signal, () => prepareReview(binding, signal)),
									"retry",
									details?.toolCall?.callId,
								);
								return { ok: review?.accepted === true, independent_review: review };
							}),
					}),
				]
			: []),
		tool({
			name: "scheme_export",
			isEnabled: () => Boolean(options.binding()),
			description:
				"Deliver the committed formal scheme JSON after a separate explicit user export request. Verify the actual exported file against the committed review.",
			parameters: z.object({}),
			needsApproval: true,
			errorFunction: null,
			execute: (_input, _context, details) =>
				perform(details?.signal, async () => {
					const message = approvedMessage(_context, "scheme_export", details?.toolCall?.callId);
					const binding = bound();
					const committed = schemeReview(binding);
					if (!committed) throw new Error("Only a committed current review can be delivered.");

					await requireBaseline(binding, details?.signal);
					currentPointer(binding);
					requireWorkflowDependency(host.installed(schemeSkill).root, "json-exporter");
					const original = await readView(
						binding.sessionId,
						"pairs",
						committed.pairRef,
						details?.signal,
					);
					const submitted = reviewPair.parse(original.value);
					if (!isDeepStrictEqual(submitted.receipt, committed.receipt))
						throw new Error("The submitted scheme receipt changed.");
					currentPointer(binding);
					const path = `scheme-outputs/${committed.receipt.artifact_id}-v${committed.receipt.revision}.json`;
					options.assertCurrentApproval(details?.toolCall?.callId);
					const result = await invoke(
						"scheme_export",
						{
							session_id: binding.sessionId,
							json_path: path,
							review_pair_sha256: committed.pairRef.sha256,
							message_text: message,
						},
						details?.signal,
					);
					if (!result.value.ok) return failure(result.value);
					const delivery = z
						.object({
							reason: z.literal("delivered"),
							export_kind: z.literal("data_export"),
							scheme_set_id: z.literal(committed.receipt.artifact_id),
							revision: z.literal(committed.receipt.revision),
							document_schema_version: z.literal("2.2"),
							mode: z.literal("formal"),
							confirmation_purpose: z.literal("review"),
							candidate_eligibility: z.array(candidateEligibility),
							independent_review: z.object({ status: z.literal("unknown") }),
							internal_commit: z.literal(true),
							deliveries: z.tuple([reference.extend({ path: z.literal(path) })]),
						})
						.parse(result.value);
					if (
						!isDeepStrictEqual(
							delivery.candidate_eligibility,
							submitted.document.candidate_eligibility,
						)
					)
						throw new Error("The export summary differs from the submitted scheme.");
					currentPointer(binding);
					return {
						ok: true,
						...delivery,
						independent_review: options.independentReviewStatus(binding),
					};
				}),
		}),
	];
	return { selectionInputs, tools };
}

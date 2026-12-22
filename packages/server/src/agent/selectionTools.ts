import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { UnixLocalSandboxSession } from "@openai/agents/sandbox/local";
import { z } from "zod";
import {
	type SelectionCall,
	type SelectionOperation,
	serviceEntry,
	withSelectionClient,
} from "./designMcp";
import {
	candidateRef,
	type createSchemeWorkflow,
	documentFingerprint,
	formatIndependentReviewStatus,
	type IndependentReviewStatus,
	receipt,
	storedReference,
} from "./schemeTools";
import type { SelectionExecution } from "./selectionExecution";
import type { WorkflowHost, WorkflowReview } from "./workflowHost";
import { requireWorkflowDependencies } from "./workflowInstallation";
import { inlineObject, parseWithExactNumbers } from "./workflowJson";
import { workflowTool as tool } from "./workflowTool";

export const selectionSkill = "scheme-selection-workflow-host";
const sid = z.string().regex(/^session-[a-f0-9]{16}$/);
const runId = z.string().regex(/^selection-[a-f0-9]{32}$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1);
const object = z.looseObject({});
const kind = z.enum(["policy", "recommendation"]);
const intentSchema = z.strictObject({
	designTaskId: z
		.string()
		.regex(/^dt-[a-f0-9]{16}$/)
		.optional(),
	workspaceId: text,
	cwd: text,
	chatId: text,
	inputId: text,
	messageText: text,
	sid,
	key: sha,
	baselineReceipt: receipt,
	schemeReceipt: receipt,
});
export const selectionBindingSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("starting"), startIntent: intentSchema }),
	z.strictObject({
		kind: z.literal("active"),
		sid,
		runId,
		startIntent: intentSchema,
		displayed: z
			.strictObject({
				kind,
				digest,
				messageId: text,
				approvalSummary: text,
			})
			.optional(),
	}),
]);
export type SelectionBinding = z.infer<typeof selectionBindingSchema>;
type StartIntent = z.infer<typeof intentSchema>;
const phase = z.enum([
	"policy_drafting",
	"policy_presented",
	"recommendation_presented",
	"completed",
	"stopped",
]);
const pairRefs = z.strictObject({ document: storedReference, receipt: storedReference });
const artifactRef = z.looseObject({
	artifact_id: id,
	revision: z.number().int().positive(),
	digest,
});
const artifactReceipt = z.strictObject({
	artifact_type: id,
	artifact_id: id,
	revision: z.number().int().positive(),
	schema_version: text,
	producer_skill: id,
	content_digest: digest,
	committed: z.literal(true),
});
const snapshotSchema = z.looseObject({
	format: z.literal(3),
	session_id: sid,
	run: z.strictObject({ run_id: runId, workflow_id: runId }),
	phase,
	messages: z.array(text).min(1),
	start_identity: z.strictObject({ key: sha, input_digest: digest }),
	upstream: z.strictObject({ baseline: pairRefs, scheme_set: pairRefs }),
	context_ref: storedReference.nullable(),
	presentation_ref: storedReference.nullable(),
	evaluation: pairRefs.nullable(),
	selection: pairRefs.nullable(),
	baseline_ref: artifactRef,
});
const basePresentation = z.looseObject({ run_id: runId, presentation_digest: digest });
const policy = basePresentation.extend({
	kind: z.literal("policy"),
	source_summary: z.array(text).min(1),
	decidable: z.boolean(),
	requirement_baseline_ref: artifactRef,
	policy_definition: z.looseObject({
		criteria: z
			.array(
				z.looseObject({
					criterion_id: id,
					name: text,
					direction: text,
					unit_or_scale: text,
					measurement_rule: object,
					basis_refs: z.array(artifactRef.extend({ locator: text })),
				}),
			)
			.min(1),
		policy: object,
	}),
	comparisons: z.array(
		z.looseObject({
			left_criterion_id: id,
			right_criterion_id: id,
			value: z.number(),
			rationale: text,
		}),
	),
	consistency: z.looseObject({ ahp: z.looseObject({ cr: z.number() }) }),
});
const selectionFacts = z.object({
	selection_scope: z.enum(["conditional", "formal"]),
	risks: z.array(text),
});
const recommended = basePresentation.extend({
	...selectionFacts.shape,
	kind: z.literal("selection"),
	evaluation_ref: artifactRef,
	ranking: z.array(z.looseObject({ alternative_id: id, rank: z.number().int().positive() })).min(2),
	candidates: z
		.array(
			z.looseObject({ concept_scheme_id: id, revision: z.number().int().positive(), name: text }),
		)
		.min(2),
	recommendation: z.looseObject({
		preferred_alternative_ids: z.array(id),
		selection_status: z.literal("evaluator_recommendation"),
	}),
});
const presentation = z.discriminatedUnion("kind", [policy, recommended]);
const resultSchema = z.looseObject({
	ok: z.boolean(),
	reason: text.optional(),
	session_id: sid.optional(),
	run_id: runId.optional(),
	phase: phase.optional(),
});
const pageSchema = z.looseObject({
	ok: z.literal(true),
	session_id: sid,
	sha256: sha,
	text: z.string(),
	bytes: z
		.number()
		.int()
		.nonnegative()
		.max(4 * 1024 ** 2),
	offset: z.number().int(),
	next_offset: z.number().int(),
	eof: z.boolean(),
});

const rejectedBeforeCommit = new Set([
	"selection_input_mismatch",
	"invalid_baseline",
	"invalid_scheme_set",
	"baseline_receipt_mismatch",
	"scheme_set_receipt_mismatch",
	"scheme_set_not_formal",
	"baseline_lineage_mismatch",
	"scheme_set_not_authorized_for_selection",
]);
function inputDigest(intent: StartIntent) {
	return documentFingerprint([intent.messageText, intent.baselineReceipt, intent.schemeReceipt]);
}

function refOf(value: z.infer<typeof artifactReceipt>) {
	return { artifact_id: value.artifact_id, revision: value.revision, digest: value.content_digest };
}

const inline = (value: string) =>
	value.replace(/\s+/gu, " ").replace(/[\\`*_{}[\]<>()[\]!|&]/gu, "\\$&");
function approvalSummary(value: z.infer<typeof presentation>) {
	if (value.kind === "policy") return value.source_summary.join("\n");
	return [
		value.selection_scope === "conditional" ? "条件排名，仅记录偏好，不可正式分解。" : "正式排名",
		...value.risks.map((risk) => {
			const candidate = value.candidates.find((row) =>
				risk.startsWith(`${row.concept_scheme_id}@`),
			);
			return candidate ? candidate.name + risk.slice(candidate.concept_scheme_id.length) : risk;
		}),
	].join("\n");
}
function render(value: z.infer<typeof presentation>) {
	if (value.kind === "policy") {
		const { criteria } = value.policy_definition;
		const names = new Map(criteria.map((c) => [c.criterion_id, inline(c.name)]));
		const rows = criteria.map(
			(c) =>
				`- ${inline(c.name)} · ${c.direction === "benefit" ? "越大越好" : "越小越好"} · ${inline(c.unit_or_scale)}`,
		);
		const comparisons = value.comparisons.map(
			(c) =>
				`- ${names.get(c.left_criterion_id)} / ${names.get(c.right_criterion_id)} = ${c.value} · ${inline(c.rationale)}`,
		);
		return [
			"### 方案优选政策",
			...approvalSummary(value).split("\n").map(inline),
			"",
			...rows,
			"",
			...comparisons,
			"",
			`一致性比率 CR = ${value.consistency.ahp.cr}`,
			"",
			value.decidable
				? "请核对评价政策，采用前需在审批卡中确认。"
				: "请请求修订评价政策后重新确认。",
		].join("\n");
	}
	const rows = value.ranking.map((row) => {
		const candidate = value.candidates.find(
			(item) => item.concept_scheme_id === row.alternative_id,
		);
		if (!candidate) throw new Error("Ranking candidate is missing from the frozen display.");
		return `${row.rank}. ${inline(candidate.name)} · 第 ${candidate.revision} 版`;
	});
	return [
		"### 方案优选排序",
		...approvalSummary(value).split("\n").map(inline),
		"",
		...rows,
		"",
		`推荐候选：${value.candidates
			.filter((c) => value.recommendation.preferred_alternative_ids.includes(c.concept_scheme_id))
			.map((c) => inline(c.name))
			.join("、")}`,
		"请指定候选并在审批卡中核对排名。",
	].join("\n");
}

interface Options {
	independentReviewStatus: () => IndependentReviewStatus;
	assertCurrentApproval: (callId: string | undefined) => void;
	host: WorkflowHost;
	sandbox: () => UnixLocalSandboxSession;
	execution: () => SelectionExecution;
	chatId: string;
	inputId: string | undefined;
	binding: () => SelectionBinding | undefined;
	saveBinding: (value: SelectionBinding | undefined) => void;
	selectionInputs: ReturnType<typeof createSchemeWorkflow>["selectionInputs"];
	userText: () => string | undefined;
	priorDisplay: () => string | undefined;
	onPresentation: (review: WorkflowReview | undefined) => void;
}

export const selectionInstructions =
	"Use selection_start only when the user asks to start scheme selection or continue a previously attempted start. " +
	"selection_status reads the current phase. Pass redisplay true only when the user asks to redisplay. " +
	"Use selection_apply to submit a bound policy proposal using the Host view. Wait for a new explicit user reply before selection_decide. " +
	"Use selection_revise only when the user explicitly asks to revise the policy.";

export function createSelectionTools(options: Options) {
	const { host } = options;
	const cwd = () => realpathSync(host.grant.cwd);
	function activeBinding() {
		const binding = options.binding();
		if (!binding) throw new Error("No selection run is bound to this chat.");
		const intent = binding.startIntent;
		if (
			intent.chatId !== options.chatId ||
			intent.workspaceId !== host.grant.workspaceId ||
			intent.cwd !== cwd() ||
			(binding.kind === "active" && binding.sid !== intent.sid)
		)
			throw new Error("The selection run belongs to a different worktree or chat.");
		return binding;
	}

	function pointer(sessionId: string) {
		const file = join(cwd(), ".selection", sessionId, "current.json");
		try {
			const info = lstatSync(file);
			if (!info.isFile() || info.size > 4096 || realpathSync(file) !== file)
				throw new Error("Invalid bound selection pointer.");
			const bytes = readFileSync(file, "utf8");
			return { bytes, ref: storedReference.parse(JSON.parse(bytes)) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	function workflow(call: SelectionCall, afterCleanup: (commit: () => void) => void) {
		async function invoke(name: SelectionOperation, args: Record<string, unknown>) {
			return resultSchema.parse(await call(name, args));
		}

		async function read(
			sessionId: string,
			type: string,
			ref: z.infer<typeof storedReference>,
			signal?: AbortSignal,
		) {
			if (ref.path !== `.selection/${sessionId}/${type}/${ref.sha256.slice(0, 32)}.json`)
				throw new Error("Selection reference is outside the bound session and stage.");
			host.assertActive(signal);
			const parts: string[] = [];
			let offset = 0;
			let size: number | undefined;
			for (;;) {
				const page = pageSchema.parse(
					await invoke("selection_read_view", {
						session_id: sessionId,
						path: ref.path,
						sha256: ref.sha256,
						offset,
					}),
				);
				size ??= page.bytes;
				if (
					page.session_id !== sessionId ||
					page.sha256 !== ref.sha256 ||
					size !== page.bytes ||
					page.offset !== offset ||
					page.next_offset !== offset + Buffer.byteLength(page.text) ||
					page.next_offset <= offset ||
					page.next_offset > size ||
					page.eof !== (page.next_offset === size)
				)
					throw new Error("Selection view paging receipt mismatch.");
				parts.push(page.text);
				offset = page.next_offset;
				if (page.eof) break;
			}
			const raw = parts.join("");
			if (createHash("sha256").update(raw).digest("hex") !== ref.sha256)
				throw new Error("Selection view SHA-256 mismatch.");
			return {
				value: object.parse(JSON.parse(raw)),
				exact: object.parse(parseWithExactNumbers(raw)),
			};
		}

		async function pair(
			sessionId: string,
			refs: z.infer<typeof pairRefs>,
			type: string,
			producer: string,
			signal?: AbortSignal,
		) {
			const doc = await read(sessionId, "artifacts", refs.document, signal);
			const value = artifactReceipt.parse(
				(await read(sessionId, "receipts", refs.receipt, signal)).value,
			);
			if (
				value.artifact_type !== type ||
				value.producer_skill !== producer ||
				value.content_digest !== `sha256:${documentFingerprint(doc.exact)}` ||
				(doc.value.document_type ?? doc.value.artifact_type) !== type ||
				(doc.value.document_schema_version ?? doc.value.artifact_schema_version) !==
					value.schema_version
			)
				throw new Error("Selection registry receipt does not match its document.");
			return { document: doc.value, receipt: value };
		}

		async function recover(binding: SelectionBinding, signal?: AbortSignal) {
			const intent = binding.startIntent;
			const sessionId = intent.sid;
			for (let attempt = 0; attempt < 3; attempt++) {
				const first = pointer(sessionId);
				if (!first) {
					if (binding.kind === "starting") return undefined;
					throw new Error("The active selection pointer is missing.");
				}
				const status = await invoke("selection_status", { session_id: sessionId });
				const state = snapshotSchema.parse(
					(await read(sessionId, "snapshots", first.ref, signal)).value,
				);
				if (pointer(sessionId)?.bytes !== first.bytes) continue;
				const workflow = state.run.run_id;
				if (
					!status.ok ||
					status.session_id !== sessionId ||
					status.run_id !== workflow ||
					status.phase !== state.phase ||
					!isDeepStrictEqual(status.presentation_ref, state.presentation_ref)
				)
					throw new Error("Selection status differs from the current snapshot.");
				if (
					state.session_id !== sessionId ||
					workflow !== state.run.workflow_id ||
					(binding.kind === "active" && binding.runId !== workflow) ||
					state.messages[0] !== intent.messageText ||
					state.start_identity.key !== intent.key ||
					state.start_identity.input_digest !== `sha256:${inputDigest(intent)}`
				)
					throw new Error("Selection snapshot does not match this chat’s startup intent.");
				const baseReceipt = (
					await read(sessionId, "receipts", state.upstream.baseline.receipt, signal)
				).value;
				const schemeReceipt = (
					await read(sessionId, "receipts", state.upstream.scheme_set.receipt, signal)
				).value;
				if (
					!isDeepStrictEqual(baseReceipt, intent.baselineReceipt) ||
					!isDeepStrictEqual(schemeReceipt, intent.schemeReceipt)
				)
					throw new Error("Selection source receipts changed.");
				const { baseline_id: _baselineId, ...baselineArtifact } = state.baseline_ref;
				if (!isDeepStrictEqual(baselineArtifact, refOf(intent.baselineReceipt)))
					throw new Error("Selection baseline reference does not match the startup receipt.");
				let shown: z.infer<typeof presentation> | undefined;
				let view: Record<string, unknown> | undefined;
				let selected: Awaited<ReturnType<typeof pair>> | undefined;
				if (state.phase === "policy_drafting") {
					if (!state.context_ref) throw new Error("Selection policy draft reference missing.");
					view = (await read(sessionId, "contexts", state.context_ref, signal)).value;
					if (digest.parse(view.draft_binding) !== status.draft_binding)
						throw new Error("Selection draft binding changed.");
					if (
						view.run_id !== workflow ||
						!isDeepStrictEqual(view.requirement_baseline_ref, state.baseline_ref)
					)
						throw new Error("Selection model view belongs to another run or baseline.");
				}
				if (state.phase === "policy_presented" || state.phase === "recommendation_presented") {
					if (!state.presentation_ref) throw new Error("Selection presentation reference missing.");
					const data = await read(sessionId, "presentations", state.presentation_ref, signal);
					shown = presentation.parse(data.value);
					const { presentation_digest: frozen, ...contents } = data.exact;
					if (
						shown.run_id !== workflow ||
						shown.presentation_digest !== status.presentation_digest ||
						shown.presentation_digest !== frozen ||
						frozen !== `sha256:${documentFingerprint(contents)}` ||
						shown.kind !== (state.phase === "policy_presented" ? "policy" : "selection")
					)
						throw new Error("Selection presentation identity mismatch.");
					if (
						shown.kind === "policy" &&
						!isDeepStrictEqual(shown.requirement_baseline_ref, state.baseline_ref)
					)
						throw new Error("Selection policy baseline mismatch.");
				}
				if (state.phase === "recommendation_presented" || state.phase === "completed") {
					if (!state.evaluation) throw new Error("Selection evaluation reference is missing.");
					const evaluation = await pair(
						sessionId,
						state.evaluation,
						"design_alternative_evaluation",
						"evaluate-design-alternatives",
						signal,
					);
					if (
						!isDeepStrictEqual(
							selectionFacts.parse(status),
							selectionFacts.parse(evaluation.document),
						) ||
						evaluation.document.evaluation_id !== evaluation.receipt.artifact_id ||
						!isDeepStrictEqual(
							object.parse(evaluation.document.input_refs).scheme_set_ref,
							refOf(intent.schemeReceipt),
						)
					)
						throw new Error("Selection evaluation differs from the authorized scheme set.");
					if (
						shown?.kind === "selection" &&
						(!isDeepStrictEqual(selectionFacts.parse(shown), selectionFacts.parse(status)) ||
							!isDeepStrictEqual(shown.evaluation_ref, refOf(evaluation.receipt)) ||
							!isDeepStrictEqual(shown.ranking, evaluation.document.ranking) ||
							!isDeepStrictEqual(shown.recommendation, evaluation.document.recommendation))
					)
						throw new Error("Selection recommendation differs from the verified evaluation.");
					if (state.phase === "completed") {
						if (!state.selection) throw new Error("Final selection reference is missing.");
						selected = await pair(
							sessionId,
							state.selection,
							"design_selection",
							selectionSkill,
							signal,
						);
						const selection = selected.document;
						const source = object.parse(selection.source);
						candidateRef.parse(selection.candidate_ref);
						if (
							!isDeepStrictEqual(selectionFacts.parse(selection), selectionFacts.parse(status)) ||
							status.selection_gate !==
								(status.selection_scope === "formal" ? "valid" : "conditional") ||
							selection.authority !== "user" ||
							source.run_id !== workflow ||
							selection.selection_id !== selected.receipt.artifact_id ||
							!isDeepStrictEqual(selection.scheme_set_ref, refOf(intent.schemeReceipt)) ||
							!isDeepStrictEqual(selection.evaluation_ref, refOf(evaluation.receipt))
						)
							throw new Error("Final selection receipt does not match the bound run.");
					}
				}
				if (pointer(sessionId)?.bytes !== first.bytes) continue;
				host.assertActive(signal);
				return {
					snapshot: state,
					facts:
						state.phase === "completed" || state.phase === "recommendation_presented"
							? { ...selectionFacts.parse(status), selection_gate: status.selection_gate }
							: {},
					presentation: shown,
					view,
					selection: selected,
					runId: workflow,
					pointer: first.bytes,
				};
			}
			throw new Error("The selection snapshot changed during readback.");
		}

		function fields(result: NonNullable<Awaited<ReturnType<typeof recover>>>) {
			return {
				ok: true,
				phase: result.snapshot.phase,
				...result.facts,
				independent_review: options.independentReviewStatus(),
				run_id: result.runId,
				draft_binding: result.view?.draft_binding,
				view: result.view,
				presentation: result.presentation,
				selection: result.selection,
				detail: result.snapshot.stop,
			};
		}

		function publish(
			binding: SelectionBinding,
			result: NonNullable<Awaited<ReturnType<typeof recover>>>,
			callId?: string,
		) {
			const next = {
				kind: "active",
				sid: binding.startIntent.sid,
				runId: result.runId,
				startIntent: binding.startIntent,
			} as const;
			afterCleanup(() => {
				options.saveBinding(next);
				const show = result.presentation;
				options.onPresentation(
					show && callId
						? {
								workflow: "selection",
								approvalSummary: approvalSummary(show),
								id: show.presentation_digest,
								runId: result.runId,
								kind: show.kind === "policy" ? "policy" : "recommendation",
								markdown: [
									render(show),
									formatIndependentReviewStatus(options.independentReviewStatus()),
								].join("\n\n"),
								applyCallId: callId,
							}
						: undefined,
				);
			});
			return fields(result);
		}

		async function mutate(
			binding: SelectionBinding,
			name: "selection_apply" | "selection_revise" | "selection_decide",
			args: Record<string, unknown>,
			signal: AbortSignal | undefined,
			callId: string | undefined,
			verify?: (result: NonNullable<Awaited<ReturnType<typeof recover>>>) => void,
		) {
			if (name !== "selection_apply") options.assertCurrentApproval(callId);
			const output = await invoke(name, { session_id: binding.startIntent.sid, ...args });
			if (!output.ok || output.reason === "unsupported") return { ...output, isError: true };
			const result = await recover(binding, signal);
			if (
				!result ||
				output.session_id !== binding.startIntent.sid ||
				output.run_id !== result.runId ||
				output.phase !== result.snapshot.phase
			)
				throw new Error("The selection write result does not match the committed snapshot.");
			verify?.(result);
			return { ...publish(binding, result, callId), issues: output.issues };
		}

		return { invoke, recover, mutate, publish, fields };
	}

	type Inputs = Awaited<ReturnType<Options["selectionInputs"]>>;
	function perform<T>(
		name: Exclude<SelectionOperation, "selection_read_view">,
		cancel: AbortSignal | undefined,
		action: (session: ReturnType<typeof workflow>, inputs: Inputs) => Promise<T>,
	) {
		return host.perform(cancel, async () => {
			const signal = cancel ? AbortSignal.any([cancel, host.grant.signal]) : host.grant.signal;
			const prior = options.binding() && activeBinding();
			const inputs = await options.selectionInputs(signal);
			if (
				prior &&
				(prior.startIntent.designTaskId !== inputs.designTaskId ||
					!isDeepStrictEqual(prior.startIntent.baselineReceipt, inputs.baselineReceipt) ||
					!isDeepStrictEqual(prior.startIntent.schemeReceipt, inputs.schemeReceipt))
			)
				throw new Error("The current upstream authorization differs from the selection startup.");
			requireWorkflowDependencies(host.installed(selectionSkill).root, selectionSkill);
			const check = () => host.assertActive(signal);
			let commit: (() => void) | undefined;
			const result = await options.execution().run(
				options.sandbox(),
				serviceEntry(),
				(transport) =>
					withSelectionClient(transport, signal, check, (call) =>
						action(
							workflow(call, (apply) => {
								commit = apply;
							}),
							inputs,
						),
					),
				signal,
				{
					scratch:
						name === "selection_apply" || (name === "selection_start" && prior?.kind !== "active"),
				},
			);
			check();
			if (!isDeepStrictEqual(inputs, await options.selectionInputs(signal)))
				throw new Error("Selection authorization changed during execution.");
			commit?.();
			return result;
		});
	}
	return [
		tool({
			name: "selection_start",
			description: "Start or recover selection using this chat’s authorized scheme set.",
			parameters: z.object({}),
			needsApproval: true,
			errorFunction: null,
			execute: (_input, context, details) => {
				const callId = details?.toolCall?.callId;
				if (!callId || context?.isToolApproved({ toolName: "selection_start", callId }) !== true)
					throw new Error("请在审批卡片中确认本次优选操作。");
				return perform(
					"selection_start",
					details?.signal,
					async ({ invoke, recover, fields, publish }, inputs) => {
						const user = options.userText();
						const prior = options.binding() && activeBinding();
						if (!user?.trim() || !options.inputId) throw new Error("Missing selection request.");
						const signal = details?.signal;

						options.assertCurrentApproval(callId);
						if (prior?.kind === "active") {
							const result = await recover(prior, signal);
							if (!result) throw new Error("Selection run is missing");
							return fields(result);
						}
						const intent = prior?.startIntent ?? {
							designTaskId: inputs.designTaskId,
							workspaceId: host.grant.workspaceId,
							cwd: cwd(),
							chatId: options.chatId,
							inputId: options.inputId,
							messageText: user,
							sid: `session-${randomBytes(8).toString("hex")}`,
							key: randomBytes(32).toString("hex"),
							baselineReceipt: inputs.baselineReceipt,
							schemeReceipt: inputs.schemeReceipt,
						};
						const binding = { kind: "starting", startIntent: intent } as const;
						host.assertActive(signal);
						options.saveBinding(binding);
						const output = await invoke("selection_start", {
							design_task_id: inputs.designTaskId,
							reserved_session_id: intent.sid,
							start_key: intent.key,
							message_text: intent.messageText,
							expected_input_digest: inputDigest(intent),
						});
						const error = z.object({ code: z.string() }).safeParse(output.error);
						const detail = z
							.object({ code: z.literal("insufficient_candidates") })
							.safeParse(output.detail);
						if (!output.ok || output.reason === "return_to_scheme_generation") {
							if (
								!pointer(intent.sid) &&
								((error.success && rejectedBeforeCommit.has(error.data.code)) ||
									(output.reason === "return_to_scheme_generation" && detail.success))
							)
								options.saveBinding(undefined);
							return { ...output, isError: true };
						}
						const result = await recover(binding, signal);
						if (
							!result ||
							output.session_id !== intent.sid ||
							output.run_id !== result.runId ||
							output.phase !== result.snapshot.phase
						)
							throw new Error("Selection startup does not match the committed snapshot.");
						return publish(binding, result);
					},
				);
			},
		}),
		tool({
			name: "selection_status",
			isEnabled: () => Boolean(options.binding()),
			description:
				"Read this chat’s selection phase. Redisplay a frozen policy or recommendation only when explicitly requested.",
			parameters: z.object({ redisplay: z.boolean() }),
			errorFunction: null,
			execute: ({ redisplay }, _context, details) =>
				perform("selection_status", details?.signal, async ({ recover, publish, fields }) => {
					const binding = activeBinding();

					const result = await recover(binding, details?.signal);
					if (!result) return { ok: true, phase: "starting" };
					if (!redisplay) {
						if (binding.kind === "starting") publish(binding, result);
						return fields(result);
					}
					if (!result.presentation || !details?.toolCall?.callId)
						throw new Error("No selection presentation is ready.");
					return publish(binding, result, details.toolCall.callId);
				}),
		}),
		tool({
			name: "selection_apply",
			isEnabled: () => Boolean(options.binding()),
			description: "Submit a policy draft from the current selection model view.",
			parameters: z.object({
				draft_json: z
					.string()
					.min(2)
					.max(2 * 1024 ** 2),
			}),
			errorFunction: null,
			execute: ({ draft_json }, _context, details) =>
				perform("selection_apply", details?.signal, async ({ recover, mutate }) => {
					const binding = activeBinding();
					const signal = details?.signal;

					const result = await recover(binding, signal);
					const draft = z
						.strictObject({ draft_binding: digest, policy: object })
						.parse(JSON.parse(draft_json));
					if (!result?.view || result.view.draft_binding !== draft.draft_binding)
						throw new Error("Use the current selection policy draft binding.");
					return mutate(
						binding,
						"selection_apply",
						{ draft: inlineObject(draft_json) },
						signal,
						details?.toolCall?.callId,
					);
				}),
		}),
		tool({
			name: "selection_decide",
			isEnabled: () => Boolean(options.binding()),
			description:
				"Propose a decision for the immediately preceding frozen display. Pass rank=null for policy approval, or the displayed positive rank for the user's chosen candidate.",
			parameters: z.object({
				purpose: z.enum(["policy", "selection"]),
				presentation_digest: digest,
				rank: z.number().int().positive().nullable(),
			}),
			needsApproval: async (_, input) => {
				const binding = options.binding();
				const displayed = binding?.kind === "active" ? binding.displayed : undefined;
				return Boolean(
					displayed &&
						displayed.messageId === options.priorDisplay() &&
						displayed.digest === input.presentation_digest &&
						(input.purpose === "policy" ? input.rank === null : input.rank !== null) &&
						displayed.kind === (input.purpose === "policy" ? "policy" : "recommendation"),
				);
			},
			errorFunction: null,
			execute: (input, context, details) => {
				const callId = details?.toolCall?.callId;
				if (!callId || context?.isToolApproved({ toolName: "selection_decide", callId }) !== true)
					throw new Error(
						"An explicit decision for the current published selection display is required.",
					);
				return perform("selection_decide", details?.signal, async ({ recover, mutate }) => {
					const binding = activeBinding();
					const signal = details?.signal;
					const user = options.userText();

					const result = await recover(binding, signal);
					const shown = result?.presentation;
					const displayed = binding.kind === "active" ? binding.displayed : undefined;
					if (
						!user ||
						!shown ||
						shown.kind !== input.purpose ||
						input.presentation_digest !== shown.presentation_digest ||
						displayed?.messageId !== options.priorDisplay() ||
						displayed?.digest !== shown.presentation_digest ||
						displayed?.approvalSummary !== approvalSummary(shown) ||
						displayed?.kind !== (shown.kind === "policy" ? "policy" : "recommendation")
					)
						throw new Error(
							"An explicit decision for the current published selection display is required.",
						);
					let candidateId: string | undefined;
					if (shown.kind === "policy") {
						if (!shown.decidable || input.rank !== null)
							throw new Error("Only the current decidable policy may be approved.");
					} else {
						const matches = shown.ranking.filter((item) => item.rank === input.rank);
						if (matches.length !== 1 || !matches[0])
							throw new Error("Choose a unique rank from the current display.");
						candidateId = matches[0].alternative_id;
					}
					return mutate(
						binding,
						"selection_decide",
						{
							purpose: input.purpose,
							presentation_digest: shown.presentation_digest,
							message_text: user,
							...(candidateId ? { candidate_id: candidateId } : {}),
						},
						signal,
						details?.toolCall?.callId,
						(next) => {
							if (
								input.purpose === "selection" &&
								(next.selection?.document.message_text !== user ||
									candidateRef.parse(next.selection.document.candidate_ref).concept_scheme_id !==
										candidateId)
							)
								throw new Error("The final receipt differs from the explicit user choice.");
						},
					);
				});
			},
		}),
		tool({
			name: "selection_revise",
			isEnabled: () => Boolean(options.binding()),
			description:
				"Open a fresh policy draft after an explicit user request to revise the current evaluation policy.",
			parameters: z.object({}),
			needsApproval: true,
			errorFunction: null,
			execute: (_input, context, details) => {
				const callId = details?.toolCall?.callId;
				if (!callId || context?.isToolApproved({ toolName: "selection_revise", callId }) !== true)
					throw new Error("请在审批卡片中确认本次优选操作。");
				return perform("selection_revise", details?.signal, async ({ mutate }) => {
					const user = options.userText();
					if (!user?.trim()) throw new Error("Missing revision request.");
					const binding = activeBinding();

					return mutate(
						binding,
						"selection_revise",
						{ message_text: user },
						details?.signal,
						details?.toolCall?.callId,
					);
				});
			},
		}),
	];
}

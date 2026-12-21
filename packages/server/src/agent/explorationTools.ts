import { z } from "zod";
import type { ExplorationOperation } from "./designMcp";
import type { WorkflowHost, WorkflowReview } from "./workflowHost";
import { inlineObject } from "./workflowJson";
import { workflowTool as tool } from "./workflowTool";

const taskId = z.string().regex(/^dt-[a-f0-9]{16}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const sid = z.string().regex(/^session-[a-f0-9]{16}$/);
export const explorationBindingSchema = z.strictObject({
	designTaskId: taskId,
	previewDigest: digest.nullable(),
	version: z.number().int().positive(),
	generationSessionId: sid.nullable(),
	revision: z.number().int().nonnegative().nullable(),
	messageId: z.string().optional(),
});
export type ExplorationBinding = z.infer<typeof explorationBindingSchema>;
export interface ExplorationOptions {
	host: WorkflowHost;
	exploration: () => ExplorationBinding | undefined;
	saveExploration: (binding: ExplorationBinding) => void;
	requirementsSession: () => string | undefined;
	userText: () => string | undefined;
	priorDisplay: () => string | undefined;
	onPresentation: (review: WorkflowReview | undefined) => void;
}
const generation = z.object({
	session_id: sid,
	revision: z.number().int().nonnegative(),
	mode: z.enum(["exploratory", "formal"]),
});
const task = z.looseObject({
	missing: z.array(z.string()).optional(),
	pending_operation: z
		.object({
			kind: z.string(),
			select_index: z.number().nullable(),
			preview_digest: z.string().nullable(),
			message_text: z.string(),
		})
		.nullable()
		.optional(),
	saved: z.boolean().optional(),
	design_task_id: taskId,
	version: z.number().int().positive(),
	preview_digest: digest.nullable(),
	preview: z
		.looseObject({
			rendered_summary: z.string().min(1),
			design_task_id: taskId,
			preview_digest: digest,
		})
		.nullable()
		.optional(),
	workflows: z.looseObject({ generation: generation.nullable() }),
	preview_decision: z
		.looseObject({
			status: z.string(),
			saved_directions: z
				.array(
					z.looseObject({
						concept_scheme_id: z.string().min(1),
						select_index: z.number().int().positive(),
					}),
				)
				.optional(),
		})
		.nullable()
		.optional(),
});
const impact = z.object({
	findings: z.array(
		z.object({
			status: z.enum(["retained", "invalidated", "review_required"]),
			reason: z.string(),
		}),
	),
	restart_review: z
		.object({ targets: z.array(z.string()), required_basis: z.array(z.string()) })
		.optional(),
});
const skill = "scheme-generation-workflow-host";
const text = z.string().min(1);
const previewInput = z.strictObject({
	title: text,
	known_conditions: z.array(z.strictObject({ item_id: text, statement: text, source_ref: text })),
	assumptions: z.array(z.strictObject({ assumption_id: text, statement: text, impact: text })),
	open_items: z.array(z.strictObject({ item_id: text, statement: text, affects: z.array(text) })),
	directions: z
		.array(
			z.strictObject({
				direction_id: text,
				order: z.number().int().positive(),
				title: text,
				mechanism: text,
				prerequisites: z.array(text),
				tradeoffs: z.array(text),
				limitations: z.array(text),
				change_conditions: z.array(text),
				missing_calculations: z.array(text),
			}),
		)
		.min(1),
	rendered_summary: text.describe(
		"Exact Markdown shown to the user, with numbered directions, evidence, limitations and tradeoffs.",
	),
});
export const previewHint =
	"请将 preview 作为对象提交，填写 title、known_conditions、assumptions、open_items、directions 和 rendered_summary。Markdown 只放在 rendered_summary 中。方向从 1 连续编号，每组标识不得重复。";
export const draftHint =
	"尚未保存。请用当前所选方向补全 draft_json，提供有效的 JSON 对象，candidates 数组只包含一个带 local_key 的完整候选方案。";
const resumeInput = z.strictObject({
	design_task_id: taskId.nullish(),
	redisplay: z.boolean().optional(),
});
// The host encodes validation issues as JSON inside missing[]. Never forward draft values or raw errors.
function draftIssues(missing: unknown) {
	const first = Array.isArray(missing) ? missing[0] : undefined;
	if (typeof first !== "string") return "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(first);
	} catch {
		return "";
	}
	if (!Array.isArray(parsed)) return "";
	const issues = new Set<string>();
	for (const item of parsed) {
		if (
			typeof item?.code !== "string" ||
			!/^[A-Z][A-Z0-9_]{1,63}$/.test(item.code) ||
			typeof item.path !== "string"
		)
			continue;
		const path = item.path
			.split("/")
			.slice(1, 10)
			.map((part: string) => (/^(?:[a-z_]{1,40}|[0-9]{1,5})$/.test(part) ? part : "*"))
			.join("/");
		issues.add(`${item.code} /${path}`);
		if (issues.size === 8) break;
	}
	return [...issues].join("，");
}

export const explorationInstructions =
	"For an open design request, even without an explicit comparison, call scheme_preview if two or more directions are justified. Never preview on extraction-only requests. Do not invent missing quantities. " +
	"Before an explicit save read scheme_draft_contract for the semantic draft fields. Use scheme_save_direction on the displayed direction with a single complete candidate. On invalid_draft fix only the draft and retry for the same selection. On stale_preview ask the user to review the current preview. Never call scheme_start to save previews. For rejection use scheme_reject_decision. " +
	"Use scheme_impact for hypothetical changes or after recording real requirements updates. Only explicit edits call scheme_revise_direction. Inspect via scheme_task_resume with {}. Set redisplay=true only for an explicit redisplay request. Do not present internal keys, IDs or digests. To convert a saved exploration use scheme_revise against this chat's confirmed baseline.";

const exactSave =
	/^(?:请)?(?:只|仅)?(?:把|将)?(?:保存|追加|加入)?第\s*(?:[0-9]+|[一二三四五六七八九十])(?:个|项|种)?(?:方向|方案)?(?:保存下来|保存|存下|追加|加入)?[。！!]?$/u;
const exactReject =
	/^(?:请|我决定|我)?(?:不保存|暂不保存|不要保存|不选|拒绝|取消|放弃|reject|cancel)(?:(?:本次|这次|该|当前|这个)?(?:预览|方案|方向|选择))?[。！!]?$/iu;
function selectedDirection(message: string, index: number) {
	const ordinals = Array.from(
		message.matchAll(/第\s*(\d+|[一二三四五六七八九十]+)/gu),
		([, value]) => Number(value) || "一二三四五六七八九十".indexOf(value ?? "") + 1,
	);
	return ordinals.length > 0 && ordinals.every((n) => n === index);
}
const hypothetical = /如果|假如|假设|要是|\b(?:if|suppose|hypothetical)\b/iu;
function decisionIntent(message: string, action: "save" | "reject") {
	const normalized = message.trim();
	if (/如果|假如|假设|要是|是否|能否|[?？]|\b(?:if|suppose|maybe)\b/iu.test(normalized))
		return "deny";
	if (action === "reject") {
		if (exactReject.test(normalized)) return "explicit";
		if (
			/(?:不要|别|不必|不用|无需).*(?:拒绝|取消|放弃)|(?:保存|追加).*第|\bnot\b/iu.test(normalized)
		)
			return "deny";
		return /拒绝|取消|放弃|不保存|不选|reject|cancel/iu.test(normalized) ? "approve" : "deny";
	}
	if (
		!/保存|追加|存下|加入|存为|\bsave\b/iu.test(normalized) ||
		/不.*(?:存|追加)|取消|拒绝|别|不要|禁止|暂缓|无需|放弃|\b(?:not|cancel)\b/iu.test(normalized)
	)
		return "deny";
	return exactSave.test(normalized) ? "explicit" : "approve";
}

export function createExplorationTools(o: ExplorationOptions) {
	const { host } = o;
	const bound = () => {
		const binding = o.exploration();
		if (!binding) throw new Error("请先恢复当前项目中的设计任务。");
		return binding;
	};
	const target = (b: ExplorationBinding) => ({ design_task_id: b.designTaskId });
	async function execute(
		name: ExplorationOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		host.installed(skill, [3, 5, 0]);
		const { data: response } = await host.exploration(name, args, signal);
		if (!response.ok) {
			const code = z.object({ error: z.object({ code: z.string() }) }).safeParse(response).data
				?.error.code;
			if (code === "invalid_preview" || (name === "scheme_preview" && code === "invalid_arguments"))
				throw new Error(`invalid_preview: ${previewHint}`);
			if (
				code === "stale_preview" ||
				code === "stale_preview_source" ||
				code === "stale_task_version" ||
				code === "stale_revision"
			)
				throw new Error(
					`${code}：当前版本已变化。请通过 scheme_task_resume 设置 redisplay=true 重新展示，等待用户重新选择。`,
				);
			if (code === "direction_mismatch" || code === "direction_already_saved")
				throw new Error(`${code}：请核对当前选择。已保存的方向请用 scheme_revise_direction 修订。`);
			if (code === "operation_pending")
				throw new Error("operation_pending：请恢复任务，完成或拒绝待处理的选择。");
			if (code === "explicit_consent_required")
				throw new Error("explicit_consent_required：请明确指定要保存或修订的方向。");
			if (
				code === "single_candidate_required" ||
				code === "candidate_identity_required" ||
				code === "invalid_design"
			)
				throw new Error(draftHint);
			if (code === "git_ignore_missing")
				throw new Error("请先在项目 .gitignore 中忽略 /.design-tasks/，并确认其中没有已跟踪文件。");
			if (code === "preview_rejected") throw new Error("该预览已拒绝，请先重新展示。");
			if (code === "missing_generation") throw new Error("当前任务尚无可复核的方案。");
			const safeCode = code && /^[a-z][a-z0-9_]{1,63}$/.test(code) ? `${code}：` : "";
			throw new Error(`${safeCode}设计操作未完成，请核对当前项目、所见版本及输入后恢复任务。`);
		}
		if (name === "scheme_preview" && !response.preview) throw new Error("未取得当前预览。");
		if (name === "scheme_revise_direction" && response.saved !== true)
			throw new Error("方案未修订，请核对任务状态和本轮请求。");
		if (name === "scheme_save_direction" && typeof response.saved !== "boolean")
			throw new Error("无法核实保存结果，请先恢复任务。");
		delete response.workspace;
		return response;
	}
	function publish(data: unknown, callId?: string, expected?: string) {
		const value = task.parse(data);
		if (expected && expected !== value.design_task_id) throw new Error("任务归属已改变。");
		if (
			value.preview &&
			(value.preview.design_task_id !== value.design_task_id ||
				value.preview.preview_digest !== value.preview_digest)
		)
			throw new Error("预览与当前任务或摘要不一致。");
		const g = value.workflows.generation;
		const binding: ExplorationBinding = {
			designTaskId: value.design_task_id,
			version: value.version,
			previewDigest: value.preview_digest,
			generationSessionId: g?.session_id ?? null,
			revision: g?.revision ?? null,
		};
		o.saveExploration(binding);
		const mode = g?.mode ?? "preview";
		if (
			callId &&
			value.preview &&
			value.preview_digest &&
			value.preview_decision?.status !== "rejected"
		) {
			const saved = g?.revision
				? `\n\n${g.mode === "formal" ? "正式方案" : "探索方案"} · 第 ${g.revision} 版`
				: "";
			o.onPresentation({
				workflow: "scheme",
				id: value.preview_digest,
				markdown: `### 只读预览\n\n${value.preview.rendered_summary}${saved}`,
				applyCallId: callId,
			});
		}
		return { ...value, mode, revision: g?.revision };
	}
	async function recoverSave(
		previous: ExplorationBinding,
		message: string,
		index: number,
		signal?: AbortSignal,
	) {
		host.assertActive(signal);
		const current = publish(
			await execute("scheme_task_resume", target(previous), signal),
			undefined,
			previous.designTaskId,
		);
		const pending = current.pending_operation;
		const sameSave =
			pending?.kind === "save_direction" &&
			pending.message_text === message &&
			pending.select_index === index &&
			pending.preview_digest === previous.previewDigest;
		if (
			current.preview_digest === previous.previewDigest &&
			current.preview_decision?.status !== "rejected" &&
			(current.version === previous.version || sameSave)
		) {
			o.saveExploration({ ...bound(), messageId: previous.messageId });
			return sameSave;
		}
		return false;
	}
	function decision() {
		const binding = bound();
		const message = o.userText();
		if (
			!message ||
			!binding.previewDigest ||
			!binding.messageId ||
			binding.messageId !== o.priorDisplay()
		)
			throw new Error("请先重新展示当前预览，再明确选择。");
		return {
			binding,
			message,
			args: {
				...target(binding),
				preview_digest: binding.previewDigest,
				expected_task_version: binding.version,
				message_text: message,
			},
		};
	}
	const hasPreview = () => Boolean(o.exploration()?.previewDigest);
	function needsConsent(action: "save" | "reject", index?: number) {
		const current = o.exploration();
		const message = o.userText();
		return Boolean(
			current?.messageId &&
				current.messageId === o.priorDisplay() &&
				message &&
				(index === undefined || selectedDirection(message, index)) &&
				decisionIntent(message, action) === "approve",
		);
	}
	const tools = [
		tool({
			name: "scheme_draft_contract",
			isEnabled: hasPreview,
			description:
				"Read the installed semantic draft schema and example before saving one selected direction. The example only illustrates structure. Do not reuse example facts, IDs or evidence.",
			parameters: z.object({}),
			errorFunction: null,
			execute: async (_, __, d) => {
				host.installed("fbs-transformer");
				const { data: caps } = await host.readDesign("design_capabilities", d?.signal);
				if (!Array.isArray(caps.available) || !caps.available.includes("scheme_draft_contract"))
					throw new Error("请重新安装方案字段契约。");
				const { data } = await host.readDesign("scheme_draft_contract", d?.signal);
				return {
					field_contract: data.field_contract,
					example: data.example,
					rules: data.rules,
					instruction:
						"Use exactly one candidate with its own local_key. Ground it in the selected direction and actual user conditions. Keep unknown quantities unresolved.",
				};
			},
		}),
		tool({
			name: "scheme_preview",
			description:
				"Display an ordered preview recorded in the current project. Use unique IDs within each group and consecutive order starting at 1. Pass the preview object directly. Include a title for the entire preview as well as a title for each direction.",
			parameters: z.strictObject({ preview: previewInput }),
			errorFunction: null,
			execute: ({ preview }, _, d) =>
				host.perform(d?.signal, async () => {
					const prior = o.exploration();
					const message = o.userText() ?? "";
					if (
						hypothetical.test(message) &&
						!/(?:请|同时|并)(?:再)?(?:比较|对比|展示|给出)(?:当前|新的|备选|多个|几个|[一二两三四五六七八九十0-9]+个?)?(?:方向|方案|预览)|\bplease (?:compare|show) (?:the )?(?:directions|options|preview)\b/iu.test(
							message,
						)
					)
						throw new Error("假设问题请直接调用 scheme_impact。");
					const sid = o.requirementsSession();
					const value = await execute(
						"scheme_preview",
						{
							input: preview,
							...(prior ? target(prior) : {}),
							...(sid ? { requirements_session_id: sid } : {}),
						},
						d?.signal,
					);
					return publish(value, d?.toolCall?.callId, prior?.designTaskId);
				}),
		}),
		tool({
			name: "scheme_tasks",
			description: "List project design tasks. Do not guess which task to restore.",
			parameters: z.object({}),
			errorFunction: null,
			execute: (_, __, d) => host.perform(d?.signal, () => execute("scheme_tasks", {}, d?.signal)),
		}),
		tool({
			name: "scheme_task_resume",
			description:
				"Inspect current task with {} without presenting it. Only set redisplay=true for explicit redisplay. For a new chat supply the task chosen by the user.",
			strict: false,
			parameters: {
				type: "object",
				properties: z.toJSONSchema(resumeInput, { target: "draft-7" }).properties ?? {},
				required: [],
				additionalProperties: true,
			},
			errorFunction: null,
			execute: (raw, _, d) =>
				host.perform(d?.signal, async () => {
					const parsed = resumeInput.safeParse(raw);
					if (!parsed.success)
						throw new Error("查询任务请传 {}。明确要求重新展示时传 redisplay=true。");
					const { design_task_id, redisplay } = parsed.data;
					const message = o.userText()?.trim() ?? "";
					if (hypothetical.test(message)) throw new Error("假设问题请直接调用 scheme_impact。");
					let request = message;
					const prior = o.exploration();
					const id = prior?.designTaskId ?? design_task_id;
					if (!id || (design_task_id && id !== design_task_id)) throw new Error("请核对任务归属。");
					if (!prior || (redisplay && /[:：]/u.test(message))) {
						const tasks = z
							.object({ tasks: z.array(z.object({ design_task_id: taskId, title: z.string() })) })
							.parse(await execute("scheme_tasks", {}, d?.signal)).tasks;
						const matches = tasks.filter((t) => o.userText()?.includes(t.title));
						if (matches.length !== 1 || matches[0]?.design_task_id !== id)
							throw new Error("请明确指定唯一的任务名称。");
						if (message.endsWith(matches[0].title))
							request = message
								.slice(0, -matches[0].title.length)
								.trim()
								.replace(/[:：]$/u, "")
								.trim();
					}
					if (
						redisplay &&
						!/^(?:请)?(?:(?:重新|再)(?:展示|显示|查看)(?:当前)?(?:方案|方向)?预览|(?:please )?redisplay (?:the )?(?:current )?preview)[。.!！]?$/iu.test(
							request,
						)
					)
						throw new Error("请明确要求重新展示当前预览。");
					const current = task.parse(
						await execute("scheme_task_resume", { design_task_id: id }, d?.signal),
					);
					if (current.design_task_id !== id) throw new Error("任务归属已改变。");
					if (prior && !redisplay) return current;
					return publish(current, redisplay ? d?.toolCall?.callId : undefined, id);
				}),
		}),
		tool({
			name: "scheme_task_bind",
			isEnabled: () => Boolean(o.exploration() && o.requirementsSession()),
			description: "Associate the current chat's requirements with its existing design task.",
			parameters: z.object({}),
			errorFunction: null,
			execute: (_, __, d) =>
				host.perform(d?.signal, async () => {
					const b = bound();
					const sid = o.requirementsSession();
					if (!sid) throw new Error("当前会话没有已绑定需求。");
					if (hypothetical.test(o.userText() ?? "")) throw new Error("假设问题不得绑定任务。");
					return publish(
						await execute(
							"scheme_task_bind",
							{ ...target(b), requirements_session_id: sid },
							d?.signal,
						),
						undefined,
						b.designTaskId,
					);
				}),
		}),
		tool({
			name: "scheme_save_direction",
			needsApproval: async (_, input) => needsConsent("save", input.select_index),
			isEnabled: hasPreview,
			description:
				"Save the explicitly selected direction. Use its displayed ordinal and a complete one-candidate semantic design draft as JSON. Null draft opens a recoverable draft only.",
			parameters: z.object({
				select_index: z.number().int().positive(),
				draft_json: text.nullable(),
			}),
			errorFunction: null,
			execute: ({ select_index, draft_json }, context, d) =>
				host.perform(d?.signal, async () => {
					const { args, binding, message } = decision();
					const callId = d?.toolCall?.callId;
					if (
						decisionIntent(message, "save") === "approve" &&
						(!callId ||
							context?.isToolApproved({ toolName: "scheme_save_direction", callId }) !== true)
					)
						throw new Error("请先在审批卡片确认当前操作。");
					if (
						decisionIntent(message, "save") === "deny" ||
						!selectedDirection(message, select_index)
					)
						throw new Error("请明确要保存的方向序号。");
					let draft: Record<string, unknown> | undefined;
					if (draft_json !== null) {
						try {
							draft = inlineObject(draft_json);
						} catch {
							throw new Error(draftHint);
						}
						if (
							!z
								.object({ candidates: z.array(z.object({ local_key: text })).length(1) })
								.safeParse(draft).success
						)
							throw new Error(draftHint);
					}
					const data = await execute(
						"scheme_save_direction",
						{ ...args, select_index, ...(draft ? { draft } : {}) },
						d?.signal,
					);
					const result = publish(data, undefined, binding.designTaskId);
					if (result.saved !== true) {
						await recoverSave(binding, message, select_index, d?.signal);
						if (draft_json === null)
							return {
								saved: false,
								design_task_id: result.design_task_id,
								version: result.version,
								missing: ["draft"],
							};
						throw new Error(
							`invalid_draft：${draftIssues(result.missing) || draftHint}。请按 scheme_draft_contract 修正同一候选。`,
						);
					}
					return result;
				}),
		}),
		tool({
			name: "scheme_reject_decision",
			needsApproval: async () => needsConsent("reject"),
			isEnabled: hasPreview,
			description: "Reject this displayed preview only on explicit refusal.",
			parameters: z.object({}),
			errorFunction: null,
			execute: (_, context, d) =>
				host.perform(d?.signal, async () => {
					const { args, binding, message } = decision();
					const callId = d?.toolCall?.callId;
					if (
						decisionIntent(message, "reject") === "approve" &&
						(!callId ||
							context?.isToolApproved({ toolName: "scheme_reject_decision", callId }) !== true)
					)
						throw new Error("请先在审批卡片确认当前操作。");
					if (decisionIntent(message, "reject") === "deny") throw new Error("请明确拒绝本次预览。");
					return publish(
						await execute("scheme_reject_decision", args, d?.signal),
						undefined,
						binding.designTaskId,
					);
				}),
		}),
		tool({
			name: "scheme_impact",
			isEnabled: () => Boolean(o.exploration()?.revision),
			description:
				"Read-only change assessment. For recorded changes supply null. For a hypothetical supply JSON {changes:[{ref,before,after,basis}]}.",
			parameters: z.object({ changes: text.nullable() }),
			errorFunction: null,
			execute: ({ changes }, _, d) =>
				host.perform(d?.signal, async () => {
					const b = bound();
					const sid = o.requirementsSession();
					if (changes === null && hypothetical.test(o.userText() ?? ""))
						throw new Error("假设问题请提供 changes，不得写入任务。");
					if (changes === null && sid)
						publish(
							await execute(
								"scheme_task_bind",
								{ ...target(b), requirements_session_id: sid },
								d?.signal,
							),
							undefined,
							b.designTaskId,
						);
					const result = impact.parse(
						await execute(
							"scheme_impact",
							{ ...target(b), ...(changes === null ? {} : { input: inlineObject(changes) }) },
							d?.signal,
						),
					);
					const labels = { retained: "保留", invalidated: "失效", review_required: "待复核" };
					const rows = result.findings.map((r) => `- ${labels[r.status]}：${r.reason}`);
					if (result.restart_review)
						rows.push(
							`需复核：${result.restart_review.targets.join("、")}`,
							`还需：${result.restart_review.required_basis.join("、")}`,
						);
					o.onPresentation({
						workflow: "impact",
						id: b.designTaskId,
						markdown: ["### 变更影响", "", ...rows].join("\n"),
						applyCallId: d?.toolCall?.callId,
					});
					return result;
				}),
		}),
		tool({
			name: "scheme_revise_direction",
			isEnabled: () => Boolean(o.exploration()?.revision),
			description:
				"Revise one selected exploratory candidate. Supply its ID and JSON {kind,reason,edits}. Only for explicit recalculation include one optional calculation_input (expression, variables, output_unit, conditions, purpose, applicability) or tool_input (capability_id, operation, input, input_bindings, purpose) in that JSON. Host binds the candidate. Use scheme_impact for hypothetical questions.",
			parameters: z.object({ candidate_id: text, revision_input: text }),
			errorFunction: null,
			execute: ({ candidate_id, revision_input }, _, d) =>
				host.perform(d?.signal, async () => {
					const b = bound();
					const message = o.userText();
					if (
						!message ||
						!b.revision ||
						hypothetical.test(message) ||
						/是否|能否|[?？]|(?:不|别|禁止|取消|无需|暂缓|拒绝).*(?:改|调整|修订|更新|替换)|\b(?:not|never|cancel)\b/iu.test(
							message,
						) ||
						!/(?:修改|改为|改成|调整|修订|更改|更新|重算|重新计算|\b(?:change|revise|update|recalculate)\b)/iu.test(
							message,
						)
					)
						throw new Error("请核对当前方案与修订要求。");
					const current = task.parse(await execute("scheme_task_resume", target(b), d?.signal));
					const saved = current.preview_decision?.saved_directions ?? [];
					const selected = saved.find((row) => row.concept_scheme_id === candidate_id);
					const ordinals = Array.from(
						message.matchAll(
							/第\s*(\d+|[一二三四五六七八九十]+)(?![一二三四五六七八九十\d])(?:项|个|种|方向|方案)/gu,
						),
						(m) => Number(m[1]) || "一二三四五六七八九十".indexOf(m[1] ?? "") + 1,
					);
					if (
						!selected ||
						(!ordinals.length && saved.length !== 1) ||
						ordinals.some((n) => n !== selected.select_index)
					)
						throw new Error("请明确要修订的已保存方向。");
					const request = z.record(z.string(), z.unknown()).optional();
					const { calculation_input, tool_input, ...revision } = z
						.looseObject({ calculation_input: request, tool_input: request })
						.parse(inlineObject(revision_input));
					const input = calculation_input ?? tool_input;
					if (
						input &&
						((calculation_input && tool_input) ||
							!/(?:重算|重新计算|recalculate)/iu.test(message) ||
							/(?:不|别|无需|禁止|取消).*(?:重算|重新计算)|(?:not|never).*recalculate/iu.test(
								message,
							))
					)
						throw new Error("请明确是否重算，并提供一种计算依据。");
					return publish(
						await execute(
							"scheme_revise_direction",
							{
								...target(b),
								candidate_id,
								expected_revision: b.revision,
								expected_task_version: b.version,
								message_text: message,
								revision_input: revision,
								...(calculation_input ? { calculation_input } : {}),
								...(tool_input ? { tool_input } : {}),
							},
							d?.signal,
						),
						undefined,
						b.designTaskId,
					);
				}),
		}),
	];

	return tools;
}

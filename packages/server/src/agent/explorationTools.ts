import { isDeepStrictEqual } from "node:util";
import type { RunContext } from "@openai/agents";
import { z } from "zod";
import type { ExplorationOperation } from "./designMcp";
import type { WorkflowHost, WorkflowReview } from "./workflowHost";
import { inlineObject, schemeIssues } from "./workflowJson";
import { workflowTool as tool } from "./workflowTool";

const taskId = z.string().regex(/^dt-[a-f0-9]{16}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const sid = z.string().regex(/^session-[a-f0-9]{16}$/);
const direction = z.object({
	order: z.number().int().positive(),
	direction_id: z.string().min(1),
	title: z.string().min(1),
	mechanism: z.string().min(1),
});
const directions = z
	.array(direction)
	.min(1)
	.refine(
		(rows) =>
			rows.every((row, i) => row.order === i + 1) &&
			new Set(rows.map((row) => row.direction_id)).size === rows.length,
	);
export const explorationBindingSchema = z.strictObject({
	designTaskId: taskId,
	previewDigest: digest.nullable(),
	version: z.number().int().positive(),
	generationSessionId: sid.nullable(),
	revision: z.number().int().nonnegative().nullable(),
	messageId: z.string().optional(),
	directions: directions.optional(),
	hasStaged: z.boolean().optional(),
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
	staged: z.boolean().optional(),
	staged_digest: digest.optional(),
	staged_directions: z
		.array(
			z.object({
				direction_id: z.string().min(1),
				select_index: z.number().int().positive(),
				preview_digest: digest,
				title: z.string().min(1),
				mechanism: z.string().min(1),
				staged_digest: digest,
				draft: z.looseObject({}).optional(),
				missing: z.array(z.string()),
			}),
		)
		.optional(),
	design_task_id: taskId,
	version: z.number().int().positive(),
	preview_digest: digest.nullable(),
	preview: z
		.looseObject({
			rendered_summary: z.string().min(1),
			directions: z.array(z.looseObject(direction.shape)).min(1),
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
});
const skill = "scheme-generation-workflow-host";
const text = z.string().min(1);
const previewInput = z.strictObject({
	title: text,
	known_conditions: z.array(z.strictObject({ statement: text, source_ref: text })),
	assumptions: z.array(z.strictObject({ statement: text, impact: text })),
	open_items: z.array(z.strictObject({ statement: text, affects: z.array(text) })),
	directions: z
		.array(
			z.strictObject({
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
});
export const previewHint =
	"请将 preview 作为对象提交，填写 title、known_conditions、assumptions、open_items、directions。按展示顺序列出方向，编号和摘要由工程服务生成。";
export const draftHint =
	"invalid_draft：请按所见序号保存。可选 draft_json 只含一个候选，不得覆盖 local_key、name 或 operating_principle。";
const saveInput = z.strictObject({
	select_index: z.number().int().positive(),
	draft_json: text.optional(),
});
const resumeInput = z.strictObject({
	design_task_id: taskId.nullish(),
	redisplay: z.boolean().optional(),
});
// The host encodes validation issues as JSON inside missing[]. Never forward draft values or raw errors.
function draftIssues(missing: unknown) {
	const first = Array.isArray(missing) ? missing[0] : undefined;
	const issues = new Set<string>();
	for (const item of schemeIssues(first)) {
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
	"Use scheme_preview when comparing directions serves the user’s request. Respect requests limited to requirements. Do not invent missing quantities. " +
	"Use scheme_save_direction with only select_index to save the displayed direction as an incomplete exploration. Only supply draft_json to add actual design details. A staged direction has no committed candidate or formal authority. Complete it via the same displayed selection before conversion. On invalid_draft fix only the draft and retry for the same selection. On stale_preview ask the user to review the current preview. Never call scheme_start to save previews. For rejection use scheme_reject_decision. " +
	"Use scheme_impact for hypothetical changes or after recording real requirements updates. Only explicit edits call scheme_revise_direction. Inspect via scheme_task_resume with {}. Set redisplay=true only for an explicit redisplay request. Do not present internal keys, IDs or digests. To convert a saved exploration use scheme_revise against this chat's confirmed baseline.";

function requireApproval(
	context: RunContext | undefined,
	toolName: ExplorationOperation,
	callId?: string,
) {
	if (!callId || context?.isToolApproved({ toolName, callId }) !== true)
		throw new Error("请先在审批卡片确认当前操作。");
}

const listedTask = z.object({
	design_task_id: taskId,
	title: z.string().min(1),
	version: z.number().int().positive(),
});
export interface ExplorationTurn {
	restore?: z.infer<typeof listedTask>;
	lastPreview?: { input: unknown; sid: string | undefined; taskId: string; version: number };
}
export function createExplorationTools(
	o: ExplorationOptions & { turn: ExplorationTurn },
	savedCandidates: (
		g: z.infer<typeof generation>,
		workflows: unknown,
		signal?: AbortSignal,
	) => Promise<unknown[]>,
	readDirectionDraft: (
		sid: string,
		ref: unknown,
		signal?: AbortSignal,
	) => Promise<Record<string, unknown>>,
) {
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
		host.installed(skill);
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
	async function lookup(id: string, signal?: AbortSignal) {
		const list = await execute("scheme_tasks", {}, signal);
		const rows = z
			.array(z.looseObject({ design_task_id: taskId }))
			.parse(list.tasks)
			.filter((t) => t.design_task_id === id);
		return rows.length === 1 ? listedTask.safeParse(rows[0]).data : undefined;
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
		for (const row of value.staged_directions ?? []) {
			const source = value.preview?.directions[row.select_index - 1];
			if (
				!source ||
				row.preview_digest !== value.preview_digest ||
				source.direction_id !== row.direction_id ||
				source.title !== row.title ||
				source.mechanism !== row.mechanism ||
				g?.mode !== "exploratory"
			)
				throw new Error("暂存方向与当前预览不一致。");
		}
		const binding: ExplorationBinding = {
			designTaskId: value.design_task_id,
			version: value.version,
			previewDigest: value.preview_digest,
			generationSessionId: g?.session_id ?? null,
			revision: g?.revision ?? null,
			directions: value.preview ? directions.parse(value.preview.directions) : undefined,
			hasStaged: Boolean(value.staged_directions?.length),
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
			const staged = value.staged_directions?.length
				? "\n\n已保存探索草稿，待补全。方向序号：" +
					value.staged_directions.map((row) => row.select_index).join("、")
				: "";
			o.onPresentation({
				workflow: "scheme",
				id: value.preview_digest,
				markdown: `### 只读预览\n\n${value.preview.rendered_summary}${saved}${staged}`,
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
						"For direction saves omit candidate local_key, name and operating_principle. The service binds them to the frozen direction. Reuse a top-level conditions map via condition_ref only for explicitly shared conditions.",
				};
			},
		}),
		tool({
			name: "scheme_preview",
			description:
				"Display an ordered preview recorded in the current project. Supply the structured directions in display order. The service assigns identifiers and renders the preview.",
			parameters: z.strictObject({ preview: previewInput }),
			errorFunction: null,
			execute: ({ preview }, _, d) =>
				host.perform(d?.signal, async () => {
					const prior = o.exploration();
					const sid = o.requirementsSession();
					const last = o.turn.lastPreview;
					if (
						prior &&
						last &&
						last.taskId === prior.designTaskId &&
						last.version === prior.version &&
						last.sid === sid &&
						isDeepStrictEqual(preview, last.input)
					) {
						const current = task.parse(
							await execute("scheme_task_resume", target(prior), d?.signal),
						);
						if (
							current.design_task_id !== last.taskId ||
							current.version !== last.version ||
							current.preview_digest !== prior.previewDigest
						)
							throw new Error("预览已变化，请重新展示。");
						return current;
					}
					const value = await execute(
						"scheme_preview",
						{
							input: { ...preview, prompt: o.userText() },
							...(prior ? target(prior) : {}),
							...(sid ? { requirements_session_id: sid } : {}),
						},
						d?.signal,
					);
					const shown = publish(value, d?.toolCall?.callId, prior?.designTaskId);
					o.turn.lastPreview = {
						input: preview,
						sid,
						taskId: shown.design_task_id,
						version: shown.version,
					};
					return shown;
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
				"Inspect current task and saved exploratory parameters with {} without presenting it. Only set redisplay=true for explicit redisplay. In a new chat propose a listed task ID for approval. Clarify ambiguous choices.",
			strict: false,
			parameters: {
				type: "object",
				properties: z.toJSONSchema(resumeInput, { target: "draft-7" }).properties ?? {},
				required: [],
				additionalProperties: true,
			},
			errorFunction: null,
			needsApproval: async (_, raw) => {
				if (o.exploration()) return false;
				const id = resumeInput.safeParse(raw).data?.design_task_id;
				if (!id) return false;
				if (o.turn.restore?.design_task_id === id) return true;
				return host.perform(undefined, async () => {
					const selected = await lookup(id);
					if (!selected) return false;
					o.turn.restore = selected;
					return true;
				});
			},
			execute: (raw, context, d) =>
				host.perform(d?.signal, async () => {
					const parsed = resumeInput.safeParse(raw);
					if (!parsed.success)
						throw new Error("查询任务请传 {}。明确要求重新展示时传 redisplay=true。");
					const { design_task_id, redisplay } = parsed.data;
					const prior = o.exploration();
					const id = prior?.designTaskId ?? design_task_id;
					if (!id || (design_task_id && id !== design_task_id)) throw new Error("请核对任务归属。");
					if (!prior) {
						requireApproval(context, "scheme_task_resume", d?.toolCall?.callId);
						const approved = o.turn.restore;
						if (
							!approved ||
							approved.design_task_id !== id ||
							!isDeepStrictEqual(approved, await lookup(id, d?.signal))
						)
							throw new Error("任务已变化，请重新选择。");
					}
					const response = await execute("scheme_task_resume", { design_task_id: id }, d?.signal);
					const current = task.parse(response);
					if (current.design_task_id !== id) throw new Error("任务归属已改变。");
					const g = current.workflows.generation;
					if (current.staged_directions?.length) {
						if (g?.mode !== "exploratory") throw new Error("暂存方向没有对应的探索会话。");
						const refs = z
							.array(z.object({ draft_ref: z.unknown().optional() }))
							.parse(response.staged_directions);
						for (const [i, row] of current.staged_directions.entries()) {
							const ref = refs[i]?.draft_ref;
							if (row.draft !== undefined) continue;
							row.draft = await readDirectionDraft(g.session_id, ref, d?.signal);
						}
					}
					if (g?.mode === "exploratory" && g.revision > 0)
						current.saved_candidates = await savedCandidates(g, response.workflows, d?.signal);
					if (prior && !redisplay) return current;
					return publish(current, redisplay ? d?.toolCall?.callId : undefined, id);
				}),
		}),
		tool({
			name: "scheme_task_bind",
			needsApproval: true,
			isEnabled: () => Boolean(o.exploration() && o.requirementsSession()),
			description: "Associate the current chat's requirements with its existing design task.",
			parameters: z.object({}),
			errorFunction: null,
			execute: (_, context, d) =>
				host.perform(d?.signal, async () => {
					requireApproval(context, "scheme_task_bind", d?.toolCall?.callId);
					const b = bound();
					const sid = o.requirementsSession();
					if (!sid) throw new Error("当前会话没有已绑定需求。");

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
			needsApproval: async (_, raw) => {
				const binding = o.exploration();
				const parsed = saveInput.safeParse(raw);
				return Boolean(
					parsed.success &&
						binding?.messageId &&
						binding.messageId === o.priorDisplay() &&
						binding.directions?.[parsed.data.select_index - 1],
				);
			},
			isEnabled: hasPreview,
			description:
				"Save the explicitly selected frozen direction by select_index. Optional draft_json supplies design details for one candidate without local_key, name or operating_principle.",
			strict: false,
			parameters: {
				type: "object",
				properties: z.toJSONSchema(saveInput, { target: "draft-7" }).properties ?? {},
				required: ["select_index"],
				additionalProperties: true,
			},
			errorFunction: null,
			execute: (raw, context, d) =>
				host.perform(d?.signal, async () => {
					const { args, binding, message } = decision();
					const parsed = saveInput.safeParse(raw);
					if (!parsed.success) throw new Error(draftHint);
					const { select_index, draft_json } = parsed.data;
					const selected = binding.directions?.[select_index - 1];
					if (!selected) throw new Error("请重新展示当前预览，并选择其中一项。");
					requireApproval(context, "scheme_save_direction", d?.toolCall?.callId);
					let draft: Record<string, unknown> | undefined;
					if (draft_json !== undefined) {
						try {
							draft = inlineObject(draft_json);
						} catch {
							throw new Error(draftHint);
						}
						const candidate = z
							.object({ candidates: z.array(z.looseObject({})).length(1) })
							.safeParse(draft).data?.candidates[0];
						if (
							!candidate ||
							["local_key", "name", "operating_principle"].some((key) =>
								Object.hasOwn(candidate, key),
							)
						)
							throw new Error(draftHint);
					}
					const data = await execute(
						"scheme_save_direction",
						{
							...args,
							select_index,
							direction_id: selected.direction_id,
							...(draft ? { draft } : {}),
						},
						d?.signal,
					);
					if (data.staged === true) {
						const staged = task.parse(data);
						if (
							!staged.saved ||
							!staged.staged_digest ||
							!staged.staged_directions?.some(
								(row) =>
									row.staged_digest === staged.staged_digest &&
									row.direction_id === selected.direction_id &&
									row.preview_digest === binding.previewDigest &&
									row.select_index === select_index,
							)
						)
							throw new Error("无法核实暂存方向，请恢复任务。");
					}
					const result = publish(
						data,
						data.staged === true ? d?.toolCall?.callId : undefined,
						binding.designTaskId,
					);
					if (result.saved !== true) {
						await recoverSave(binding, message, select_index, d?.signal);
						throw new Error(
							`invalid_draft：${draftIssues(result.missing) || draftHint}。请按 scheme_draft_contract 修正同一候选。`,
						);
					}
					return result;
				}),
		}),
		tool({
			name: "scheme_reject_decision",
			needsApproval: async () =>
				Boolean(o.exploration()?.messageId && o.exploration()?.messageId === o.priorDisplay()),
			isEnabled: hasPreview,
			description:
				"Reject this displayed preview only on explicit refusal. This releases all its staged directions and keeps committed candidates.",
			parameters: z.object({}),
			errorFunction: null,
			execute: (_, context, d) =>
				host.perform(d?.signal, async () => {
					const { args, binding } = decision();
					requireApproval(context, "scheme_reject_decision", d?.toolCall?.callId);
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
				"Read-only change assessment. For recorded changes supply null after linking any new requirements session with scheme_task_bind. For a hypothetical supply JSON {changes:[{ref,before,after,basis}]}.",
			parameters: z.object({ changes: text.nullable() }),
			errorFunction: null,
			execute: ({ changes }, _, d) =>
				host.perform(d?.signal, async () => {
					const b = bound();
					const result = impact.parse(
						await execute(
							"scheme_impact",
							{ ...target(b), ...(changes === null ? {} : { input: inlineObject(changes) }) },
							d?.signal,
						),
					);
					const labels = { retained: "保留", invalidated: "失效", review_required: "待复核" };
					const rows = result.findings.map((r) => `- ${labels[r.status]}：${r.reason}`);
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
			needsApproval: async (_, input) => {
				try {
					inlineObject(input.revision_input);
					return true;
				} catch {
					return false;
				}
			},
			isEnabled: () => Boolean(o.exploration()?.revision),
			description:
				"Revise one selected exploratory candidate. Supply its ID and JSON {kind,reason,edits:[{candidate_id,path,value}]}. Use saved_candidates from scheme_task_resume. Paths are arrays of field names and stable item IDs, not array offsets. Only for explicit recalculation include one optional calculation_input (expression, variables, output_unit, conditions, purpose, applicability) or tool_input (capability_id, operation, input, input_bindings, purpose) in that JSON. Host binds the candidate. Use scheme_impact for hypothetical questions.",
			parameters: z.object({ candidate_id: text, revision_input: text }),
			errorFunction: null,
			execute: ({ candidate_id, revision_input }, context, d) =>
				host.perform(d?.signal, async () => {
					const input = inlineObject(revision_input);
					requireApproval(context, "scheme_revise_direction", d?.toolCall?.callId);
					const b = bound();
					const message = o.userText();
					if (!message || !b.revision) throw new Error("请核对当前方案与修订要求。");
					const current = task.parse(await execute("scheme_task_resume", target(b), d?.signal));
					const saved = current.preview_decision?.saved_directions ?? [];
					const selected = saved.find((row) => row.concept_scheme_id === candidate_id);
					if (!selected) throw new Error("请明确要修订的已保存方向。");
					const request = z.record(z.string(), z.unknown()).optional();
					const { calculation_input, tool_input, ...revision } = z
						.looseObject({ calculation_input: request, tool_input: request })
						.parse(input);
					if (calculation_input && tool_input)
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

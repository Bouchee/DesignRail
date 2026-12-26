import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { readRegularFileBytes, resolveWorktreeFile } from "../fs";
import type { RequirementsOperation } from "./designMcp";
import { checkDesignPath } from "./designProtection";
import type { WorkflowHost, WorkflowReview } from "./workflowHost";
import { requireWorkflowDependencies } from "./workflowInstallation";
import { inlineObject } from "./workflowJson";
import { workflowTool as tool } from "./workflowTool";

export const requirementsSkill = "requirements-workflow-host";

const sessionId = z.string().regex(/^session-[a-f0-9]{16}$/);
const presentationId = z.string().regex(/^presentation-[a-f0-9]{32}$/);
const targetId = z.string().regex(/^[a-z]+-[a-f0-9]{32}$/);
const decisionType = z.enum(["confirm", "reject", "defer"]);
const filePath = z.string().min(1).max(4096);
const prepareInput = z.strictObject({
	sources: z
		.array(
			z.strictObject({
				path: filePath,
				extracted: filePath.optional(),
				revision: z.boolean().optional(),
			}),
		)
		.max(32)
		.optional(),
	include_message: z.boolean().optional(),
	profile: filePath.nullish(),
	segment_start: z.number().int().nonnegative().optional(),
	requirement_ids: z.array(targetId).optional(),
});
const resumeInput = z.strictObject({
	redisplay: z.boolean().optional(),
	resume_draft: z.boolean().optional(),
});
const applyInput = z.strictObject({
	draft_json: z
		.string()
		.min(2)
		.max(2 * 1024 * 1024),
});

// Agents SDK 0.24 requires a JSON schema for non-strict tools. Validate again before invoking the host.
function optionalParameters(schema: z.ZodObject) {
	const json = z.toJSONSchema(schema, { target: "draft-7" });
	return {
		type: "object" as const,
		properties: json.properties ?? {},
		required: json.required ?? [],
		additionalProperties: true as const,
	};
}

const definition = z.looseObject({
	statement: z.string(),
	conditions: z.array(z.string()),
	subject: z.string(),
	modality: z.string(),
	content_role: z.string(),
	parameter: z.looseObject({ label: z.string(), operator: z.string() }),
	value: z.looseObject({
		raw_text: z.string(),
		normalized: z.unknown(),
		unit: z.string().nullable(),
	}),
	authorization_scope: z.string().nullable(),
});
const requirement = z.looseObject({
	requirement_id: targetId,
	status: z.string(),
	definition,
	source_refs: z.array(z.looseObject({ locator: z.string(), quote: z.string() })),
});
const presentation = z.looseObject({
	presentation_id: presentationId,
	baseline_version: z.number().int().nonnegative(),
	requirements: z.array(requirement),
	confirmable_ids: z.array(targetId),
	optional_decision_ids: z.array(targetId).default([]),
	changes: z.array(
		z.looseObject({
			requirement_id: targetId,
			action: z.string(),
			before: requirement.nullable(),
			after: requirement.nullable(),
			reason: z.string().nullish(),
			impact: z.string().nullish(),
		}),
	),
	questions: z.array(
		z.looseObject({
			detail: z.string(),
			question: z.string(),
			next_action: z.string(),
			blocks_handoff: z.boolean(),
		}),
	),
	candidates: z.array(
		z.looseObject({
			candidate_id: targetId,
			status: z.string(),
			statement: z.string(),
			definition: definition.nullish(),
			decision_needed: z.string(),
		}),
	),
	analysis_records: z.array(
		z.looseObject({
			analysis_id: targetId,
			review_status: z.string(),
			conclusion: z.string(),
		}),
	),
	assessment: z.looseObject({
		findings: z.array(
			z.looseObject({
				message: z.string(),
				type: z.string().optional(),
				requirement_ids: z.array(z.string()).optional(),
			}),
		),
		issues: z.array(z.looseObject({ message: z.string() })),
	}),
});
const deliveryProof = z.object({
	status: z.enum(["created", "reused"]),
	path: filePath,
	bytes: z.number().int().positive(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	content_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const blockedResult = z.object({
	reason: z.literal("blocked"),
	error: z.string().regex(/^[a-z0-9_]+$/iu),
	session_id: sessionId.optional(),
	confirmation: z.literal("committed").optional(),
	delivery: z.object({ status: z.literal("failed"), path: filePath }).optional(),
	pair: z
		.object({ artifact_id: z.string(), revision: z.number().int(), content_digest: z.string() })
		.optional(),
	issues: z
		.array(
			z.object({
				code: z.string().regex(/^[a-z0-9_]+$/iu),
				path: z
					.string()
					.regex(/^[a-z0-9_./-]*$/iu)
					.catch(""),
			}),
		)
		.optional(),
});
const toolResult = z.looseObject({
	reason: z
		.enum(["required_user", "semantic_draft", "complete", "input_required", "blocked"])
		.optional(),
	session_id: sessionId.optional(),
	presentation: presentation.optional(),
});
type RunnerResult = z.infer<typeof toolResult>;

export const requirementsBindingSchema = z.strictObject({
	sessionId,
	displayed: z
		.strictObject({
			presentationId,
			targets: z.record(z.string(), targetId),
			messageId: z.string().min(1),
		})
		.optional(),
});
export type RequirementsBinding = z.infer<typeof requirementsBindingSchema>;

function frozenReview(value: z.infer<typeof presentation>): WorkflowReview {
	const inline = (text: string) =>
		text.replace(/\s+/gu, " ").replace(/[\\`*_{}[\]<>()[\]!|&]/gu, "\\$&");
	const targets: Record<string, string> = {};
	const counts = new Map<string, number>();
	function label(group: string, id: string) {
		const n = (counts.get(group) ?? 0) + 1;
		counts.set(group, n);
		const key = `${group + value.baseline_version}.${n}`;
		targets[key] = id;
		return key;
	}
	function describe(d: z.infer<typeof definition>) {
		const parts = [d.statement, ...d.conditions.filter((c) => !d.statement.includes(c))];
		if (d.authorization_scope) parts.push(`授权范围为${d.authorization_scope}`);
		const amount = d.value.normalized;
		if (
			typeof amount === "number" &&
			(!d.statement.includes(String(amount)) ||
				Boolean(d.value.unit && !d.statement.includes(d.value.unit)))
		)
			parts.push(`${d.parameter.label} ${amount} ${d.value.unit ?? ""}`);
		if (
			Array.isArray(amount) &&
			amount.length &&
			amount.every((n) => typeof n === "number") &&
			!amount.every((n) => d.statement.includes(String(n)))
		)
			parts.push([d.parameter.label, amount.join(" 至 "), d.value.unit ?? ""].join(" "));
		return parts;
	}
	const lines = [`### 需求核对（第 ${value.baseline_version} 版）`, ""];
	const changes = new Map(value.changes.map((c) => [c.requirement_id, c]));
	for (const item of value.requirements) {
		const d = item.definition;
		const pending = value.confirmable_ids.includes(item.requirement_id);
		const name = pending
			? label(d.content_role === "assumption" ? "假设" : "需求", item.requirement_id)
			: ({ confirmed: "已确认", rejected: "已拒绝", deferred: "已暂缓" }[item.status] ?? "已记录");
		const parts = describe(d);
		const before = changes.get(item.requirement_id)?.before?.definition.statement;
		if (before && before !== d.statement) parts.push(`原要求为${before}`);
		const sources = item.source_refs
			.filter((r) => !/^chars-\d+-\d+$/.test(r.locator))
			.map((r) => r.locator);
		if (sources.length) parts.push([...new Set(sources)].join("、"));
		lines.push(
			`- **${name}**　${[...new Set(parts.map((part) => inline(part).replace(/。$/u, "")))].join("。")}`,
		);
	}
	for (const change of value.changes)
		if (change.before && !change.after)
			lines.push(`- 撤回　${inline(change.before.definition.statement)}`);
	for (const item of value.candidates) {
		if (!value.optional_decision_ids.includes(item.candidate_id)) continue;
		const parts = item.definition ? describe(item.definition) : [item.statement];
		parts.push(item.decision_needed);
		lines.push(
			`- **${label("候选", item.candidate_id)}**　${parts.map((part) => inline(part).replace(/。$/u, "")).join("。")}`,
		);
	}
	for (const item of value.analysis_records)
		if (value.optional_decision_ids.includes(item.analysis_id))
			lines.push(`- **${label("分析", item.analysis_id)}**　${inline(item.conclusion)}`);
	if (value.questions.length) lines.push("", "### 待补充信息", "");
	for (const q of value.questions)
		lines.push(`- ${q.blocks_handoff ? "优先核实　" : ""}${inline(q.question)}`);
	const notes = new Set(
		[
			...value.assessment.issues,
			...value.assessment.findings.filter((f) => f.type !== "unconfirmed_requirement"),
		].map((f) => f.message),
	);
	let structural = false;
	for (const note of notes) {
		if (note.endsWith("本次只执行结构检查。")) {
			structural = true;
			continue;
		}
		if (value.questions.length && note === "存在尚未回答的具体澄清问题。") continue;
		lines.push(`- 提示　${inline(note)}`);
	}
	if (structural) lines.push("- 提示　本次只执行结构检查。");
	if (Object.keys(targets).length) {
		lines.push(
			"",
			"请在审批卡上核对操作和编号。默认只处理普通需求，候选须明确采纳，假设须单独授权。",
		);
	}
	return {
		workflow: "requirements",
		id: value.presentation_id,
		targets,
		markdown: lines.join("\n"),
	};
}

interface RequirementsOptions {
	host: WorkflowHost;
	binding: () => RequirementsBinding | undefined;
	saveBinding: (binding: RequirementsBinding) => void;
	userText: () => string | undefined;
	priorDisplay: () => string | undefined;
	onPresentation: (review: WorkflowReview | undefined) => void;
}

const decisionInput = z.strictObject({
	presentation_id: presentationId,
	decision: decisionType,
	labels: z.array(z.string()).optional(),
	include_ordinary: z.boolean().optional(),
});

const targetHint =
	"For target_requirement_ids, reference a draft operation that produces a requirement by its zero-based index (operation:0, not 0 or 1 for the first operation). Use context.target_ids for existing requirements. Use [] for a general question.";

export const requirementsInstructions =
	"Use requirements_prepare for new or revised briefs, then requirements_apply with the source-bound draft. For progress inspect with requirements_resume({}). Request redisplay only when the user wants to see the review again. Never expose internal IDs or draft JSON. The host appends pending reviews when the turn finishes. Use only available tools. Only a verified delivery.path is a delivered file.";

// Keep field names and allowed values from the installed contract without repeating JSON Schema metadata.
function draftFields(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const schema = value as Record<string, unknown>;
	if (schema.$ref === "baseline.schema.json#/$defs/value") return "value_fields";
	if (schema.$ref === "#/properties/operations/items/properties/definition/oneOf/0")
		return "operations[].definition";
	if (schema.enum) return schema.enum;
	if (schema.items) return [draftFields(schema.items)];
	if (schema.properties && typeof schema.properties === "object") {
		const required = Array.isArray(schema.required) ? schema.required : [];
		const fields = Object.fromEntries(
			Object.entries(schema.properties).map(([key, field]) => [
				required.includes(key) ? key : `${key}?`,
				draftFields(field),
			]),
		);
		if (schema.$defs && typeof schema.$defs === "object")
			fields.$defs = Object.fromEntries(
				Object.entries(schema.$defs).map(([name, field]) => [name, draftFields(field)]),
			);
		return fields;
	}
	if (Array.isArray(schema.oneOf)) return schema.oneOf.map(draftFields);
	return schema.type ?? schema.$ref ?? value;
}

export function createRequirementsTools(options: RequirementsOptions) {
	const { host } = options;
	const { grant, perform, installed } = host;

	async function run(
		name: RequirementsOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<RunnerResult> {
		const skill = installed(requirementsSkill);
		if (
			name === "requirements_prepare" ||
			name === "requirements_apply" ||
			name === "requirements_decide" ||
			name === "requirements_export"
		)
			requireWorkflowDependencies(skill.root, requirementsSkill);
		const { data } = await host.requirements(name, args, signal);
		const parsed = toolResult.safeParse(data);
		if (!parsed.success || (!parsed.data.reason && name !== "requirements_read_view"))
			throw new Error("Invalid requirements result");
		const result = parsed.data;
		if (
			result.session_id !== undefined &&
			args.session_id !== undefined &&
			result.session_id !== args.session_id
		)
			throw new Error("Requirements result belongs to another session");
		if (result.reason === "blocked") {
			const safe = blockedResult.safeParse(result);
			if (!safe.success) throw new Error("Invalid requirements failure");
			return safe.data;
		}
		if (!result.session_id) throw new Error("Missing requirements session");
		if (result.reason === "required_user" && name !== "requirements_status" && !result.presentation)
			throw new Error("Invalid requirements presentation");
		if (
			name === "requirements_export" ||
			(name === "requirements_decide" && result.reason === "complete")
		) {
			const proof = deliveryProof.safeParse(result.delivery);
			if (
				result.reason !== "complete" ||
				!proof.success ||
				(args.export_path !== undefined && args.export_path !== proof.data.path)
			)
				throw new Error("Invalid requirements delivery");
		}
		delete result.read_command;
		return result;
	}

	async function page(
		sid: string,
		path: string,
		sha256: string,
		offset: number,
		signal?: AbortSignal,
	) {
		const result = await run(
			"requirements_read_view",
			{ session_id: sid, path, sha256, offset },
			signal,
		);
		if (result.reason === "blocked") throw new Error("Requirements view unavailable");
		const chunk = z
			.looseObject({
				text: z.string(),
				offset: z.literal(offset),
				sha256: z.literal(sha256),
				bytes: z.number().int().nonnegative(),
				next_offset: z.number().int().nonnegative(),
				eof: z.boolean(),
			})
			.parse(result);
		if (
			chunk.next_offset !== offset + Buffer.byteLength(chunk.text) ||
			chunk.next_offset > chunk.bytes ||
			chunk.eof !== (chunk.next_offset === chunk.bytes) ||
			(!chunk.eof && offset === chunk.next_offset)
		)
			throw new Error("Invalid requirements page");
		return chunk;
	}

	async function redisplay(status: RunnerResult, sid: string, signal?: AbortSignal) {
		const ref = z
			.object({ path: filePath, sha256: z.string().regex(/^[a-f0-9]{64}$/) })
			.parse(status.presentation_ref);
		if (ref.path !== `.requirements/${sid}/presentations/${ref.sha256.slice(0, 32)}.json`)
			throw new Error("Invalid requirements display reference");
		const parts: string[] = [];
		let offset = 0;
		for (;;) {
			const chunk = await page(sid, ref.path, ref.sha256, offset, signal);
			if (chunk.bytes > 16 * 1024 * 1024) throw new Error("Requirements display too large");
			parts.push(chunk.text);
			if (chunk.eof) break;
			offset = chunk.next_offset;
		}
		const text = parts.join("");
		if (createHash("sha256").update(text).digest("hex") !== ref.sha256)
			throw new Error("Invalid requirements display digest");
		const shown = presentation.parse(JSON.parse(text));
		const latest = await run("requirements_status", { session_id: sid }, signal);
		if (
			shown.presentation_id !== status.presentation_id ||
			latest.presentation_id !== shown.presentation_id ||
			latest.reason !== status.reason ||
			!z
				.object({ path: z.literal(ref.path), sha256: z.literal(ref.sha256) })
				.safeParse(latest.presentation_ref).success
		)
			throw new Error("Requirements display changed");
		return shown;
	}

	function bound() {
		const binding = options.binding();
		if (!binding)
			throw new Error(
				"No requirements workflow is attached to this chat. Start with its design brief here.",
			);
		return binding;
	}

	function publish(result: RunnerResult, applyCallId?: string) {
		const review = result.presentation && frozenReview(result.presentation);
		if (review && result.reason === "required_user") {
			review.applyCallId = applyCallId;
		}
		if (result.reason !== "blocked") options.onPresentation(review);
		return result.reason === "blocked" ? { ...result, isError: true } : result;
	}

	function decisionTargets(input: z.infer<typeof decisionInput>) {
		const shown = options.binding()?.displayed;
		if (
			!shown ||
			shown.presentationId !== input.presentation_id ||
			options.priorDisplay() !== shown.messageId
		)
			return;
		const labels = input.labels?.length
			? input.labels
			: Object.keys(shown.targets).filter((label) => label.startsWith("需求"));
		if (
			input.include_ordinary &&
			(input.decision !== "confirm" || !labels.every((label) => label.startsWith("候选")))
		)
			return;
		if (labels.length > 1 && labels.some((label) => label.startsWith("假设"))) return;
		const targets = labels.map((label) =>
			Object.hasOwn(shown.targets, label) ? shown.targets[label] : undefined,
		);
		if (
			targets.length &&
			targets.every((id) => id !== undefined) &&
			new Set(targets).size === targets.length
		)
			return targets;
		return undefined;
	}

	function inputPath(path: string) {
		if (isAbsolute(path)) throw new Error("Use a path relative to the assigned worktree");
		const absolute = resolveWorktreeFile(grant.workspaceId, path);
		const actual = realpathSync(absolute);
		if (!statSync(actual).isFile()) throw new Error("The requirements source must be a file");
		const root = realpathSync(grant.cwd);
		const rel = relative(grant.cwd, absolute);
		checkDesignPath(absolute);
		if (
			join(root, rel) !== actual ||
			statSync(actual).nlink !== 1 ||
			rel.split(sep)[0]?.toLowerCase() === "requirements-work"
		)
			throw new Error("Use the original source file, outside the requirements working records");
		return rel.split(sep).join("/");
	}

	function userText() {
		const text = options.userText();
		if (!text?.trim()) throw new Error("This operation needs the current user's own message");
		return text;
	}

	return [
		tool({
			name: "requirements_prepare",
			description:
				"Start or update requirements. Call with {} for a design brief or change in the current message. Include sources only for supplied files. Set include_message=false for files alone. Use the returned template and source IDs.",
			strict: false,
			parameters: optionalParameters(prepareInput),
			errorFunction: null,
			execute: (raw, _context, details) =>
				perform(details?.signal, async () => {
					const parsed = prepareInput.safeParse(raw);
					if (!parsed.success) {
						const field = parsed.error.issues[0]?.path.join(".") || "requirements_prepare";
						return {
							isError: true,
							error:
								field +
								" 参数无效。读取当前消息请传 {}。仅在用户提供文件时填写 sources，省略未提供的参数。",
						};
					}
					const input = parsed.data;
					const message = userText();
					const binding = options.binding();
					const sources = input.sources ?? [];
					if (!sources.length && input.include_message === false)
						throw new Error("Provide a source or include the current message");
					const args: Record<string, unknown> = binding
						? { session_id: binding.sessionId }
						: { new_session: true };
					if (input.profile) {
						const file = join(realpathSync(grant.cwd), inputPath(input.profile));
						const profile = z
							.strictObject({
								field_catalog: z.array(z.unknown()),
								assessment_profile: z.looseObject({}).nullable(),
							})
							.safeParse(
								inlineObject(
									new TextDecoder("utf-8", { fatal: true }).decode(
										readRegularFileBytes(file, 1024 * 1024),
									),
								),
							);
						if (!profile.success) throw new Error("Invalid requirements profile");
						args.profile = profile.data;
					}
					if (input.segment_start !== undefined) args.segment_start = input.segment_start;
					if (input.requirement_ids?.length) args.requirement_id = input.requirement_ids;
					if (sources.length)
						args.inputs = [
							...(input.include_message !== false ? [{ message }] : []),
							...sources.map(({ path, extracted, revision }) => ({
								source: inputPath(path),
								...(extracted ? { extracted: inputPath(extracted) } : {}),
								...(revision ? { revision: true } : {}),
							})),
						];
					else args.message_text = message;
					const result = await run("requirements_prepare", args, details?.signal);
					if (result.reason === "semantic_draft" && result.session_id) {
						options.saveBinding({ sessionId: result.session_id });
						publish(result);
						const { draft_contract, value_contract, ...context } = result;
						return {
							...context,
							draft_fields: draftFields(draft_contract),
							value_fields: draftFields(value_contract),
							tool_instruction:
								"按 draft_template 和 operation_example 提交本轮有来源的增量。保留产品和交付物约束，排除仅限本轮的回复指令。字段后缀 ? 表示可省略。sources 使用 segment_id 和原文 quote。原值保留单位，直接数值用 exact。原文未说明的限定条件只列为待澄清项，不要补入需求陈述或参数名。type 为 qualitative 且 normalization_status 为 preserved 时，normalized 必须填写非空原文短语，不能为 null。非派生值不填 transformation_basis。未定设计变量不算用户缺项。除非用户要求建议，否则 candidates 留空。若返回 view，先用 requirements_read_view 读取。",
						};
					}
					return publish(result);
				}),
		}),
		tool({
			name: "requirements_apply",
			description: `Apply the completed JSON draft from requirements_prepare, using exact template IDs and source quotes. ${targetHint} Never invent IDs or use requirement names.`,
			strict: false,
			parameters: optionalParameters(applyInput),
			errorFunction: null,
			execute: (raw, _context, details) =>
				perform(details?.signal, async () => {
					const parsed = applyInput.safeParse(raw);
					if (!parsed.success)
						return {
							isError: true,
							error: "只提交 draft_json 字符串，内容为完整的需求草案 JSON。",
						};
					const { draft_json } = parsed.data;
					const binding = bound();
					const result = await run(
						"requirements_apply",
						{ session_id: binding.sessionId, draft: inlineObject(draft_json) },
						details?.signal,
					);
					if (result.reason !== "blocked") options.saveBinding({ sessionId: binding.sessionId });
					const output = publish(result, details?.toolCall?.callId);
					if (
						result.reason === "blocked" &&
						(result.error === "operation_target_invalid" ||
							result.error === "question_target_invalid")
					)
						return { ...output, tool_instruction: targetHint };
					if (result.reason === "required_user" && result.presentation)
						return {
							reason: result.reason,
							presentation_id: result.presentation.presentation_id,
							baseline_version: result.presentation.baseline_version,
							tool_instruction: "工作台将展示待确认需求和待补充信息，正文无需重复。",
						};
					return output;
				}),
		}),
		tool({
			name: "requirements_resume",
			description:
				"Inspect requirements status with {}. Use resume_draft=true to restore draft content with approval. Set redisplay=true only to append the current review again at the end of this turn.",
			strict: false,
			parameters: optionalParameters(resumeInput),
			needsApproval: async (_, raw) => resumeInput.safeParse(raw).data?.resume_draft === true,
			errorFunction: null,
			execute: (raw, context, details) =>
				perform(details?.signal, async () => {
					const parsed = resumeInput.safeParse(raw);
					if (!parsed.success)
						return {
							isError: true,
							error: "查询进度请传 {}。重新展示需求核对时传布尔值 redisplay=true。",
						};
					const sid = bound().sessionId;
					const result = await run("requirements_status", { session_id: sid }, details?.signal);
					if (result.reason === "semantic_draft" && parsed.data.resume_draft) {
						const callId = details?.toolCall?.callId;
						if (
							!callId ||
							context?.isToolApproved({ toolName: "requirements_resume", callId }) !== true
						)
							throw new Error("请先批准恢复需求草稿。");
						return publish(await run("requirements_resume", { session_id: sid }, details?.signal));
					}
					if (parsed.data.redisplay && result.reason === "required_user") {
						result.presentation = await redisplay(result, sid, details?.signal);
						return publish(result, details?.toolCall?.callId);
					}
					return result.reason === "blocked" ? { ...result, isError: true } : result;
				}),
		}),
		tool({
			name: "requirements_read_view",
			description:
				"Read a page of the semantic draft view when prepare or resume returns an out-of-line view. Use the returned path and sha256 and follow next_offset until eof.",
			parameters: z.object({
				path: filePath,
				sha256: z.string().regex(/^[a-f0-9]{64}$/),
				offset: z.number().int().nonnegative(),
			}),
			errorFunction: null,
			execute: ({ path, sha256, offset }, _context, details) =>
				perform(details?.signal, async () => {
					return page(bound().sessionId, path, sha256, offset, details?.signal);
				}),
		}),
		tool({
			name: "requirements_decide",
			description:
				"Propose a decision on the preceding frozen review for UI approval. Supply its presentation_id. Omit labels for all ordinary pending requirements or pass exact displayed labels. Authorize one assumption separately. Set include_ordinary=true only to confirm all ordinary requirements together with candidate adoption.",
			strict: false,
			parameters: optionalParameters(decisionInput),
			needsApproval: async (_, raw) => {
				const parsed = decisionInput.safeParse(raw);
				return parsed.success && Boolean(decisionTargets(parsed.data));
			},
			errorFunction: null,
			execute: (raw, context, details) =>
				perform(details?.signal, async () => {
					const input = decisionInput.parse(raw);
					const binding = bound();
					const message = userText();
					const targets = decisionTargets(input);
					if (!targets) throw new Error("请核对上一条展示的需求版本和目标编号。");
					const callId = details?.toolCall?.callId;
					if (
						!callId ||
						context?.isToolApproved({ toolName: "requirements_decide", callId }) !== true
					)
						throw new Error("请在审批卡上确认需求决定。");
					const result = await run(
						"requirements_decide",
						{
							session_id: binding.sessionId,
							presentation_id: input.presentation_id,
							decision: input.decision,
							message_text: message,
							[input.include_ordinary ? "include_target" : "target_id"]: targets,
						},
						details?.signal,
					);
					if (result.reason !== "blocked" || result.confirmation === "committed")
						options.saveBinding({ sessionId: binding.sessionId });
					return publish(result, details?.toolCall?.callId);
				}),
		}),
		tool({
			name: "requirements_export",
			description:
				"Re-verify or retry delivery of the already committed requirements baseline in this chat. Use a relative JSON path only when the user asks for another file.",
			parameters: z.object({ path: filePath.nullable() }),
			needsApproval: async () => true,
			errorFunction: null,
			execute: ({ path }, context, details) =>
				perform(details?.signal, async () => {
					const message = userText();
					const callId = details?.toolCall?.callId;
					if (
						!callId ||
						context?.isToolApproved({ toolName: "requirements_export", callId }) !== true
					)
						throw new Error("请先批准导出需求。");
					if (path !== null && !path.endsWith(".json")) throw new Error("Use a JSON destination");
					if (path) {
						if (isAbsolute(path)) throw new Error("Use a path relative to the assigned worktree");
						checkDesignPath(resolveWorktreeFile(grant.workspaceId, path));
					}
					return publish(
						await run(
							"requirements_export",
							{
								session_id: bound().sessionId,
								message_text: message,
								...(path ? { export_path: path } : {}),
							},
							details?.signal,
						),
					);
				}),
		}),
	];
}

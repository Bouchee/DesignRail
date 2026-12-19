import { realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { tool } from "@openai/agents";
import { z } from "zod";
import { resolveWorktreeFile } from "../fs";
import { type WorkflowHost, type WorkflowReview, workflowScratchPrefix } from "./workflowHost";

export const requirementsSkill = "requirements-workflow-host";
const exporterSkill = "json-exporter";
const sessionId = z.string().regex(/^session-[a-f0-9]{16}$/);
const presentationId = z.string().regex(/^presentation-[a-f0-9]{32}$/);
const targetId = z.string().regex(/^[a-z]+-[a-f0-9]{32}$/);
const decisionType = z.enum(["confirm", "reject", "defer"]);
const filePath = z.string().min(1).max(4096);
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
const toolResult = z.looseObject({
	reason: z.string().optional(),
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
			"回复“确认”仅确认本版待确认的普通需求。可按编号确认、拒绝或暂缓单项。候选须明确采纳，假设须单独授权。",
		);
		const verbs: Record<string, string> = {
			需求: "确认",
			候选: "采纳",
			分析: "确认",
			假设: "授权",
		};
		const seen = new Set<string>();
		const examples: string[] = [];
		for (const key of Object.keys(targets)) {
			const group = key.slice(0, 2);
			if (!seen.has(group)) examples.push(`“${verbs[group]}${key}”`);
			seen.add(group);
		}
		lines.push(`例如${examples.join("、")}。`);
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

export function requirementsDecision(
	text: string,
	mapping: Record<string, string> = {},
): { kind: z.infer<typeof decisionType>; targets: string[]; include?: boolean } | undefined {
	const reply = text
		.normalize("NFKC")
		.trim()
		.replace(/[.!。！]+$/u, "")
		.trim()
		.toLowerCase();
	const targeted =
		/^(确认需求并采纳|确认|拒绝|暂缓|采纳|授权)\s*((?:需求|候选|假设|分析)\d+\.\d+(?:[,、 ]+(?:需求|候选|假设|分析)\d+\.\d+)*)$/u.exec(
			reply,
		);
	const command = targeted?.[1] ?? reply;
	const labels = targeted?.[2]?.split(/[,、 ]+/u) ?? [];
	const targets = labels.map((k) => mapping[k] ?? "");
	if (
		targets.some((id) => !targetId.safeParse(id).success) ||
		new Set(targets).size !== targets.length
	)
		return undefined;
	if (targeted) {
		if (command === "采纳" || command === "确认需求并采纳") {
			if (!labels.every((k) => k.startsWith("候选"))) return undefined;
			return { kind: "confirm", targets, ...(command === "采纳" ? {} : { include: true }) };
		}
		if (command === "授权")
			return labels.length === 1 && labels[0]?.startsWith("假设")
				? { kind: "confirm", targets }
				: undefined;
		if (command === "确认" && labels.some((k) => !/^需求|^分析/.test(k))) return undefined;
	}
	if (
		/^(?:确认|我确认|确认需求|确认全部需求|(?:我)?确认(?:当前|本次)(?:展示的)?(?:全部)?需求(?:并导出)?|(?:i )?confirm(?: (?:the )?(?:displayed |current )?requirements)?(?: and export)?)$/u.test(
			command,
		)
	)
		return { kind: "confirm", targets };
	if (
		/^(?:拒绝|拒绝(?:当前|本次)(?:展示的)?需求|(?:i )?reject(?: (?:the )?(?:displayed |current )?requirements)?)$/u.test(
			command,
		)
	)
		return { kind: "reject", targets };
	if (
		/^(?:暂缓|暂缓(?:当前|本次)(?:展示的)?需求|(?:i )?defer(?: (?:the )?(?:displayed |current )?requirements)?)$/u.test(
			command,
		)
	)
		return { kind: "defer", targets };
	return undefined;
}

export const requirementsInstructions =
	"For engineering requirements understanding (需求理解), begin extraction, clarification or revision with requirements_prepare. " +
	"It opens a named workspace brief itself; give it the relative path directly, without listing files or using the shell or a Skill. " +
	"Then send the source-bound draft with requirements_apply. Use the requirements tools for every phase; the shared Skill's CLI examples describe other hosts. " +
	"Use a separate chat for a separate requirements task. " +
	"Use requirements_resume for explanations and progress; do not change the workflow on those turns. " +
	"For revisions or clarifications, use requirements_prepare with the current user message. " +
	"The host displays pending reviews and handles conditional comparisons. Never print internal IDs. Call requirements_decide with the latest presentation_id from tool history for explicit decisions including 采纳 or 授权 (confirm). " +
	"For new requirements or corrections call requirements_prepare immediately, before title, reasoning about the draft, or other tools. Wait for context IDs. Call requirements_apply with compact draft_json. Never write a draft or tool arguments in chat. " +
	"Only delivery.path with verified delivery status is a delivered file. Use requirements_export to retry a failed delivery or supply an existing baseline.";

export function createRequirementsTools(options: RequirementsOptions) {
	const { host } = options;
	const { grant, perform, installed } = host;

	async function run(args: string[], signal?: AbortSignal): Promise<RunnerResult> {
		const output = await host.run(requirementsSkill, "requirements_runner.py", args, signal);
		const result = (
			args[0] === "read-view" && output.ok
				? toolResult.extend({
						text: z.string(),
						next_offset: z.number().int().nonnegative(),
						eof: z.boolean(),
					})
				: toolResult.extend({ reason: z.string() })
		).safeParse(output.data);
		if (!result.success || (!output.ok && result.data.reason !== "blocked"))
			throw new Error("Requirements runner returned an invalid result");
		const existing = options.binding();
		if (result.data.session_id && existing && result.data.session_id !== existing.sessionId)
			throw new Error("Requirements runner returned another session");
		return result.data;
	}

	function bound() {
		const binding = options.binding();
		if (!binding)
			throw new Error(
				"No requirements workflow is attached to this chat. Start with its design brief here.",
			);
		return binding;
	}

	function publish(result: RunnerResult, applyCallId?: string, argsAreApply = false) {
		const review = result.presentation && frozenReview(result.presentation);
		if (review && result.reason === "required_user") {
			review.applyCallId = applyCallId;
			const text = options.userText();
			if (
				review.workflow === "requirements" &&
				argsAreApply &&
				text &&
				/(比较|比选|对比|compare\b)/iu.test(text) &&
				!/(不要|无需|不用|不必|暂不).{0,8}(比较|比选|对比)/u.test(text)
			)
				review.comparisonRequest = text;
		}
		if (result.reason !== "blocked") options.onPresentation(review);
		return result.reason === "blocked" ? { ...result, isError: true } : result;
	}

	function inputPath(path: string) {
		if (isAbsolute(path)) throw new Error("Use a path relative to the assigned worktree");
		const absolute = resolveWorktreeFile(grant.workspaceId, path);
		const actual = realpathSync(absolute);
		if (!statSync(actual).isFile()) throw new Error("The requirements source must be a file");
		const first = relative(realpathSync(grant.cwd), actual).split(sep)[0]?.toLowerCase();
		if (
			[".requirements", "requirements-work"].includes(first ?? "") ||
			first?.startsWith(workflowScratchPrefix)
		)
			throw new Error("Use the original source file, outside the requirements working records");
		return absolute;
	}

	async function withInputFile(text: string, action: (path: string) => Promise<RunnerResult>) {
		return host.withScratch(async (directory) => {
			const input = `${directory}/input.json`;
			writeFileSync(join(grant.cwd, input), text, { flag: "wx", mode: 0o600 });
			return action(input);
		});
	}

	function userText() {
		const text = options.userText();
		if (!text?.trim()) throw new Error("This operation needs the current user's own message");
		return text;
	}

	function exporterRoot() {
		host.script(exporterSkill, "json_exporter.py");
		const { root } = installed(exporterSkill);
		return root;
	}

	return [
		tool({
			name: "requirements_prepare",
			description:
				"Start or revise the engineering requirements workflow from the user's design brief. Use the returned source-bound draft template and contract. Include the current user message when it contains requirements or changes; for a task book alone use its workspace path. Use a separate chat for a separate requirements task.",
			parameters: z.object({
				sources: z
					.array(
						z.object({
							path: filePath,
							extracted: filePath.nullable(),
							revision: z.boolean(),
						}),
					)
					.max(32)
					.nullable(),
				include_message: z.boolean(),
				profile: filePath.nullable(),
				segment_start: z.number().int().nonnegative().nullable(),
				requirement_ids: z.array(targetId).nullable(),
			}),
			errorFunction: null,
			execute: (input, _context, details) =>
				perform(details?.signal, async () => {
					const message = userText();
					if (
						requirementsDecision(message, options.binding()?.displayed?.targets) ||
						/^(确认|采纳|授权|拒绝|暂缓)\s*(需求|假设|分析|候选)\d/u.test(message)
					)
						throw new Error("Use requirements_decide for a requirements decision");
					const binding = options.binding();
					const guidance = installed(requirementsSkill).guidance.replace(
						/```text[\s\S]*?```/gu,
						"",
					);
					const args = binding
						? ["prepare", "--session-id", binding.sessionId]
						: ["prepare", "--new-session", "--exporter-root", exporterRoot()];
					if (input.profile)
						args.push(
							"--profile",
							relative(grant.cwd, inputPath(input.profile)).split(sep).join("/"),
						);
					if (input.segment_start !== null)
						args.push("--segment-start", String(input.segment_start));
					for (const id of input.requirement_ids ?? []) args.push("--requirement-id", id);
					const sources = input.sources ?? [];
					const result = sources.length
						? await withInputFile(
								JSON.stringify([
									...(input.include_message ? [{ message }] : []),
									...sources.map(({ path, extracted, revision }) => ({
										source: inputPath(path),
										...(extracted
											? {
													extracted: relative(grant.cwd, inputPath(extracted)).split(sep).join("/"),
												}
											: {}),
										...(revision ? { revision: true } : {}),
									})),
								]),
								(path) => run([...args, "--inputs", path], details?.signal),
							)
						: await run([...args, `--message-text=${message}`], details?.signal);
					if (result.reason === "semantic_draft" && result.session_id) {
						options.saveBinding({ sessionId: result.session_id });
						return {
							...publish(result),
							guidance,
							tool_instruction:
								"只提交本轮有来源的增量。优先整理用户明确给出的原始条件，不主动补充用户没有提出的候选标准、选型或分析。未定的工程设计变量不要当作用户缺项。按当前问题列出必要的澄清项，影响和下一步各用一句短语。除非用户要求建议或提出暂定条件，否则 candidates 为空。所有非 derived 定义（包括候选）的 transformation_basis 必须为 null。原文直接写明的数值用 exact，单位按原文保留。Use compact JSON without indentation. Preserve original units unless converting; omit source_quantity for preserved values and transformation_basis for non-derived values. Follow the Skill's semantic guidance using the requirements tools. Use requirements_read_view for an out-of-line semantic view and requirements_apply for the completed JSON draft.",
						};
					}
					return publish(result);
				}),
		}),
		tool({
			name: "requirements_apply",
			description:
				"Apply the completed JSON draft from requirements_prepare, using exact template IDs and source quotes. For unresolved_items target_requirement_ids, use operation:N for a zero-based draft operation that produces a requirement, an existing ID from context.target_ids, or [] for a general question. Never invent IDs or use requirement names. DesignRail displays the frozen review and waits for the user's decision.",
			parameters: z.object({
				draft_json: z
					.string()
					.min(2)
					.max(2 * 1024 * 1024),
			}),
			errorFunction: null,
			execute: ({ draft_json }, _context, details) =>
				perform(details?.signal, async () => {
					const binding = bound();
					const result = await withInputFile(draft_json, (path) =>
						run(
							[
								"apply",
								"--session-id",
								binding.sessionId,
								"--draft",
								path,
								"--exporter-root",
								exporterRoot(),
							],
							details?.signal,
						),
					);
					if (result.reason !== "blocked") options.saveBinding({ sessionId: binding.sessionId });
					return publish(result, details?.toolCall?.callId, true);
				}),
		}),
		tool({
			name: "requirements_resume",
			description:
				"Read the requirements workflow attached to this chat, including pending presentation or actual delivery status. Useful for a progress or explanation request.",
			parameters: z.object({}),
			errorFunction: null,
			execute: (_input, _context, details) =>
				perform(details?.signal, async () =>
					publish(
						await run(["resume", "--session-id", bound().sessionId], details?.signal),
						details?.toolCall?.callId,
					),
				),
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
					const result = await run(
						[
							"read-view",
							"--session-id",
							bound().sessionId,
							`--path=${path}`,
							"--sha256",
							sha256,
							"--offset",
							String(offset),
						],
						details?.signal,
					);
					return result.reason === "blocked" ? { ...result, isError: true } : result;
				}),
		}),
		tool({
			name: "requirements_decide",
			description:
				"Record a real user confirmation, rejection or deferral of the requirements previously presented in this chat. Use the literal presentation_id from that reply. Short labels are resolved by the host. The host supplies the current user's text and actual target IDs.",
			parameters: z.object({ presentation_id: presentationId, decision: decisionType }),
			errorFunction: null,
			execute: (input, _context, details) =>
				perform(details?.signal, async () => {
					const binding = bound();
					const message = userText();
					const decision = requirementsDecision(message, binding.displayed?.targets);
					if (decision?.kind !== input.decision)
						throw new Error(
							"An explicit matching decision from the current user is required. Ask them to confirm, reject or defer the displayed requirements directly.",
						);
					if (
						binding.displayed?.presentationId !== input.presentation_id ||
						options.priorDisplay() !== binding.displayed.messageId
					)
						throw new Error(
							"This version was not the requirements presentation shown for this reply. Redisplay the current presentation before asking for a decision.",
						);
					const result = await run(
						[
							"decide",
							"--session-id",
							binding.sessionId,
							"--presentation-id",
							input.presentation_id,
							"--decision",
							decision.kind,
							`--message-text=${message}`,
							"--exporter-root",
							exporterRoot(),
							...decision.targets.flatMap((id) => [
								decision.include ? "--include-target" : "--target-id",
								id,
							]),
						],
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
			errorFunction: null,
			execute: ({ path }, _context, details) =>
				perform(details?.signal, async () => {
					const message = userText();
					if (path) {
						if (isAbsolute(path)) throw new Error("Use a path relative to the assigned worktree");
						resolveWorktreeFile(grant.workspaceId, path);
					}
					return publish(
						await run(
							[
								"export",
								"--session-id",
								bound().sessionId,
								`--message-text=${message}`,
								"--exporter-root",
								exporterRoot(),
								...(path ? [`--export-path=${path}`] : []),
							],
							details?.signal,
						),
					);
				}),
		}),
	];
}

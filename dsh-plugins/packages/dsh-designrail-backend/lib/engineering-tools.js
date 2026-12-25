import { defineTool } from "@deepseek-ai/dsh-tools";
import { proposeDirections } from "./directions.js";
import { decisionTool, explorationTool, proposalTool } from "./engineering-profile.js";
import { explore } from "./exploration.js";
import { reviewPending } from "./pending.js";

const failure = (code) => JSON.stringify({ ok: false, code });

async function runInteractive(ctx, { agent, host, parent }, signal, execute) {
	if (!agent || host || parent?.host) return failure("local_session_required");
	const { session } = agent;
	const { openTurnStartSeq } = ctx.agents.turnBoundaryOf(session);
	if (openTurnStartSeq == null || !session.header.cwd) return failure("project_turn_required");
	const projectPath = ctx.workingDirectory.get(session);
	const writable = (token) =>
		["workspace-write", "danger-full-access"].includes(
			ctx.sandboxPolicy.resolve({ session, parent: token }).mode,
		);
	const inScope = () =>
		!ctx.workingDirectory.host(session) &&
		ctx.workingDirectory.get(session) === projectPath &&
		ctx.agents.turnBoundaryOf(session).openTurnStartSeq === openTurnStartSeq &&
		writable() &&
		(!parent || writable(parent.token));
	if (!inScope() || (await ctx.workingDirectory.ensure(agent, signal)) !== projectPath)
		return failure("local_write_access_required");
	const events = await session.readEvents(openTurnStartSeq);
	const source = events.findLast((e) => e.type === "user/message" && e.data.source.kind === "user");
	const prompt = source?.data.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	if (!prompt?.trim()) return failure("user_text_required");

	async function choose(id, question, detail, labels, formSignal) {
		const questionSignal = formSignal ? AbortSignal.any([signal, formSignal]) : signal;
		signal.throwIfAborted();
		if (!inScope()) return null;
		const { answers } = await ctx.userQuestions.ask({
			agent,
			signal: questionSignal,
			questions: [
				{
					id,
					question,
					// DSH renders detail as Markdown. Keep user and proposal text literal.
					detail: detail
						.split(/\r\n?|\n/)
						.map((line) => `    ${line}`)
						.join("\n"),
					options: labels.map((label) => ({ label })),
				},
			],
		});
		questionSignal.throwIfAborted();
		const answer = answers[0];
		if (
			!inScope() ||
			answers.length !== 1 ||
			answer.id !== id ||
			answer.custom !== undefined ||
			answer.selected.length !== 1
		)
			return null;
		const index = labels.indexOf(answer.selected[0]);
		return index > 0 ? index : null;
	}
	return JSON.stringify(await execute({ inScope, projectPath, prompt, signal, choose, session }));
}

const textField = { type: "string", required: true };
const textList = { type: "array", items: { type: "string" } };
function records(properties) {
	return {
		type: "array",
		items: { type: "object", additionalProperties: false, properties },
	};
}

export function registerEngineeringTools(ctx, controllers, engineeringOnly = false) {
	function register({ name, description, parameters }, run) {
		ctx.tools.register(
			defineTool({
				name,
				description,
				parameters,
				output: {
					schema: { type: "string" },
					render: (_args, value) => [{ type: "text", text: value }],
				},
				async execute(args, exec) {
					if (Object.keys(args).some((key) => !Object.hasOwn(parameters, key)))
						return failure("invalid_arguments");
					const controller = new AbortController();
					controllers.add(controller);
					const signal = AbortSignal.any([exec.signal, controller.signal]);
					try {
						return await runInteractive(ctx, exec, signal, (context) => run(args, context));
					} catch {
						return failure(signal.aborted ? "cancelled" : "engineering_request_failed");
					} finally {
						controllers.delete(controller);
					}
				},
			}),
		);
	}

	register(
		{
			name: proposalTool,
			description:
				"Present engineering design directions for the current local project. The user decides whether to record the preview and which direction to stage. Offer distinct alternatives with assumptions and tradeoffs when feasible. Record available reasoning without inventing missing information. Reuse taskId and version when reconsidering the same task after conditions change.",
			parameters: {
				taskId: {
					type: "string",
					description:
						"When re-exploring, use the existing task ID together with its current version.",
				},
				version: {
					type: "number",
					description: "Required with taskId. Omit both for a new task.",
				},
				title: textField,
				known_conditions: records({
					statement: textField,
					source_ref: textField,
				}),
				assumptions: records({ statement: textField, impact: textField }),
				open_items: records({
					statement: textField,
					affects: { ...textList, required: true },
				}),
				directions: {
					...records({
						title: textField,
						mechanism: textField,
						prerequisites: textList,
						tradeoffs: textList,
						limitations: textList,
						change_conditions: textList,
						missing_calculations: textList,
					}),
					required: true,
				},
			},
		},
		(proposal, context) => {
			const { projectPath, choose } = context;
			return proposeDirections({
				...proposal,
				...context,
				confirmPreview: async (preview) =>
					(await choose("preview", "是否在此项目记录探索预览？", JSON.stringify(preview, null, 2), [
						"取消",
						"记录预览",
					])) === 1,
				chooseDirection: ({ taskId, version, digest, summary, directions: rows }) =>
					choose(
						"stage",
						"暂存哪个方向？此操作不代表正式选定。",
						[projectPath, taskId, `v${version}`, digest, summary].join("\n"),
						["仅保留预览", ...rows.map((_, i) => `暂存第 ${i + 1} 项`)],
					),
			});
		},
	);
	register(
		{
			name: decisionTool,
			description:
				"Present an existing frozen requirements, scheme or selection record for the user to decide in the current local project. Only the user can choose the action and targets. Return the recorded outcome without asking the user to decide again.",
			parameters: {
				host: {
					type: "string",
					required: true,
					enum: ["requirements", "scheme", "selection"],
				},
				session_id: {
					type: "string",
					description:
						"Engineering session identifier, if known. Omit to discover pending sessions.",
				},
			},
		},
		({ host, session_id }, context) =>
			reviewPending({
				...context,
				host,
				sessionId: session_id,
				engineeringOnly,
			}),
	);

	if (engineeringOnly)
		register(
			{
				name: explorationTool,
				description:
					"Continue an existing design task. inspect lists taskId/version and the draft contract. Supply taskId to inspect the staged direction or saved design. Use only the contract structure, never example facts. save records progress on one staged direction. Provide only available fields. A staged receipt is progress, not a complete candidate. Discuss hypotheses without writing. New requirements can be recorded during staging. Inspect the changed basis before continuing only the chosen direction. For explicit known conditions copy user_inputs[].parameter and add parameter_id. Never promote user_input to fact. Only retire when the user chooses to withdraw ALL staged directions. Keep history. Without a baseline, use proposed functions and intermediate behaviors for design intentions. Do not invent source IDs. prepare records the current user requirement and returns its template. If binding failed, retry prepare to link only the prior recorded source. If apply succeeded and impact failed, retry impact only. apply submits the filled requirement draft. impact is read-only. Without a candidate, discuss preview implications without claiming a calculation. revise edits one saved candidate. Use the returned task version. Never invent design data or copy example facts.",
				parameters: {
					action: {
						type: "string",
						required: true,
						enum: ["inspect", "save", "prepare", "apply", "impact", "revise", "retire"],
					},
					directionId: {
						type: "string",
						description:
							"For save, use the staged direction_id from inspect. Required when multiple directions are staged.",
					},
					taskId: {
						type: "string",
						description: "Existing task ID. Required except for inspect.",
					},
					version: {
						type: "number",
						description: "Current task version. Required except for inspect.",
					},
					payload: {
						type: "string",
						description:
							"JSON text. save or apply: draft object. revise: {candidate_id,expected_revision,revision_input:{kind,reason,edits}}. impact: optional {changes:[{ref,before,after,basis}]}. Only for a local design_choice parameter, include candidate_id and use parameter:<id> with its current value. Omit for prepare, retire and inspect. Keep taskId and version outside payload.",
					},
				},
			},
			explore,
		);
}

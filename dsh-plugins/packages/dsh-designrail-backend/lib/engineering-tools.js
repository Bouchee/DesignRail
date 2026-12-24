import { defineTool } from "@deepseek-ai/dsh-tools";
import { proposeDirections } from "./directions.js";
import { decisionTool, proposalTool } from "./engineering-profile.js";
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
	return JSON.stringify(await execute({ inScope, projectPath, prompt, signal, choose }));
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
				"Present engineering design directions for the current local project. The user decides whether to record the preview and which direction to stage. Do not repeat a submitted proposal.",
			parameters: {
				title: { type: "string", required: true },
				directions: {
					type: "array",
					required: true,
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							title: { type: "string", required: true },
							mechanism: { type: "string", required: true },
						},
					},
				},
			},
		},
		({ title, directions }, context) => {
			const { projectPath, prompt, choose } = context;
			return proposeDirections({
				...context,
				title,
				directions,
				confirmPreview: async () =>
					(await choose(
						"preview",
						"是否在此项目记录探索预览？",
						JSON.stringify({ projectPath, prompt, title, directions }, null, 2),
						["取消", "记录预览"],
					)) === 1,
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
				host: { type: "string", required: true, enum: ["requirements", "scheme", "selection"] },
				session_id: {
					type: "string",
					description:
						"Engineering session identifier, if known. Omit to discover pending sessions.",
				},
			},
		},
		({ host, session_id }, context) =>
			reviewPending({ ...context, host, sessionId: session_id, engineeringOnly }),
	);
}

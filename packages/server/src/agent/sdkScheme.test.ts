import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentInputItem, ModelRequest } from "@openai/agents";
import {
	assistantMessage,
	functionCall,
	modelResponder,
	ScriptedModel,
	type ScriptedModelInput,
} from "@openai/agents/testing";
import { z } from "zod";
import { loadProjects, saveProjects, saveWorkspaces } from "../persistence";
import { formatDesignReviewReport } from "./designReviewInput";
import { configureAgentModelFactory } from "./modelConfiguration";
import { documentFingerprint, schemeReview } from "./schemeTools";
import {
	abortSession,
	createSession,
	disposeAllSessions,
	ensureSessionAttached,
	getSessionMessages,
	getSessionState,
	promptSession,
	removeSession,
	resolveExtUi,
	revokeProjectSelection,
	setExtUiPublisher,
	setSessionProjectResolver,
	setSessionPublisher,
	setSessionSandbox,
	settleSessionsForShutdown,
} from "./sdkSessionManager";
import { readSessionRecord, writeSessionRecord } from "./sessionStore";
import { selectionSupervisorPython } from "./workflowInstallation";
import { parseWithExactNumbers } from "./workflowJson";

const environment = {
	THINKRAIL_DATA_DIR: "",
	OPENAI_BASE_URL: "https://opencode.ai/inference/go/openai/v1",
	OPENAI_MODEL: "deepseek-v4.1-flash",
	OPENAI_API_KEY: "fixture",
};
const dist = process.env.DESIGNRAIL_SCHEME_TEST_DIST;
const mcpDist = process.env.DESIGN_MCP_TEST_DATA;
const goal = "设计一个静载导向机构";
const limit = "导向端位移不大于 2 mm";
const accept = "我确认当前展示的方案用于审阅。";
const start = "按已确认的需求生成一个概念方案";
const exportRequest = "请导出当前已审阅方案集的 JSON。";
const prepared = {};
let root: string, cwd: string;
let previous: Record<string, string | undefined>;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "designrail-scheme-"));
	cwd = join(root, "worktree");
	mkdirSync(cwd);
	previous = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));
	Object.assign(process.env, environment, { THINKRAIL_DATA_DIR: join(root, "data") });
	saveProjects([
		{
			id: "project",
			name: "Scheme",
			slug: "scheme",
			path: cwd,
			lastOpened: 1,
			resourceTrust: "granted",
		},
	]);
	saveWorkspaces([
		{
			id: "worktree",
			projectId: "project",
			name: "Scheme",
			worktreePath: cwd,
			branch: "main",
			baseBranch: "main",
		},
	]);
	setSessionProjectResolver(() => "project");
});

const approvals: string[] = [];
const approvalCards: { title: string; message: string }[] = [];
let allow = true;
let denyTitle: string | undefined;
let pauseApproval: (() => void) | undefined;
let onApproval: ((title: string) => void) | undefined;
beforeEach(() => {
	approvals.length = 0;
	pauseApproval = undefined;
	approvalCards.length = 0;
	denyTitle = undefined;
	onApproval = undefined;
	allow = true;
	setExtUiPublisher((request) => {
		if (
			request.kind !== "confirm" ||
			!request.runId ||
			request.revision === undefined ||
			!request.toolCallId
		)
			throw new Error("Missing approval ownership");
		approvals.push(request.title);
		approvalCards.push({ title: request.title, message: request.message });
		if (request.title === "选择候选方案") expect(request.message).toContain("第 2 项");
		onApproval?.(request.title);
		if (pauseApproval) {
			pauseApproval();
			return;
		}
		if (
			request.title === "拒绝预览" &&
			readSessionRecord(request.sessionId)?.exploration?.hasStaged
		)
			expect(request.message).toContain("当前预览的全部暂存方向");
		if (request.title === "保存探索方向") expect(request.message).toContain("任务版本");
		expect(request.message).not.toContain("draft_json");
		expect(readSessionRecord(request.sessionId)?.pendingApproval?.request.id).toBe(request.id);
		resolveExtUi({
			id: request.id,
			sessionId: request.sessionId,
			runId: request.runId,
			revision: request.revision,
			toolCallId: request.toolCallId,
			value: allow && request.title !== denyTitle,
		});
	});
});

afterEach(async () => {
	await settleSessionsForShutdown();
	disposeAllSessions();
	configureAgentModelFactory();
	setSessionProjectResolver(() => null);
	setSessionPublisher(() => {});
	setExtUiPublisher(() => {});
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown> = {}) => [
	functionCall(name, JSON.stringify(args), { callId: crypto.randomUUID() }),
];
const reply = (text: string) => [assistantMessage(text)];
function output(items: string | AgentInputItem[], name: string) {
	if (typeof items === "string") throw new Error("Missing structured history.");
	const item = items.findLast(
		(entry) => entry.type === "function_call_result" && entry.name === name,
	);
	if (item?.type !== "function_call_result") throw new Error(`Missing ${name} result`);
	const first = Array.isArray(item.output) ? item.output[0] : item.output;
	const text =
		typeof first === "string" ? first : first && "text" in first ? first.text : undefined;
	if (typeof text !== "string") throw new Error(`Missing text for ${name}`);
	return JSON.parse(text);
}

function submittedDocument(binding: Parameters<typeof schemeReview>[0]) {
	const review = schemeReview(binding);
	if (!review) throw new Error("Missing submitted version.");
	const raw = readFileSync(join(cwd, review.pairRef.path), "utf8");
	return z.object({ document: z.record(z.string(), z.unknown()) }).parse(parseWithExactNumbers(raw))
		.document;
}

function expectFullReview(request: ModelRequest, report: string) {
	const message = Array.isArray(request.input) ? request.input[0] : undefined;
	if (message?.type !== "message" || typeof message.content !== "string")
		throw new Error("Expected a serialized review request.");
	expect(JSON.parse(message.content).subject.answer).toBe(report);
	expect(request.modelSettings.maxTokens).toBeUndefined();
	expect(request.modelSettings.reasoning?.effort).toBe("low");
}

function toolError(record: Awaited<ReturnType<typeof turn>>, name: string) {
	const result = record.messages.findLast(
		(item) => item.role === "toolResult" && item.toolName === name,
	);
	if (result?.role !== "toolResult" || !result.isError) throw new Error(`Missing ${name} error`);
	return result.content.find((item) => item.type === "text")?.text;
}

async function turn(sessionId: string, text: string, ...script: ScriptedModelInput[]) {
	const model = new ScriptedModel(script);
	configureAgentModelFactory(() => model);
	await promptSession(sessionId, text);
	const record = readSessionRecord(sessionId);
	if (!record) throw new Error("Missing session");
	if (record.state.completion?.outcome !== "succeeded")
		throw new Error(JSON.stringify(record.messages.slice(-4)).slice(-3500));
	model.assertComplete();
	expect(model.calls.filter((call) => call.streamed)).toHaveLength(script.length);
	return record;
}

function proposeRequirements(
	owner: string,
	designGoal: string,
	constraint: string,
	bound: number,
	unit: string,
	criterion: string,
) {
	return turn(
		owner,
		`${designGoal}；${constraint}`,
		call("requirements_prepare", prepared),
		modelResponder(({ request }) => {
			const view = output(request.input, "requirements_prepare");
			const segment = view.segments[0].segment_id;
			const ops = [designGoal, constraint].map((quote, index) => {
				const op = structuredClone(view.operation_example);
				Object.assign(op.definition, {
					statement: quote,
					subject: designGoal,
					content_role: index ? "hard_constraint" : "design_goal",
					raw_requirement_refs: [segment],
				});
				op.definition.parameter.label = index ? constraint : "设计目标";
				op.definition.parameter.operator = index ? "maximum" : "equals";
				op.definition.value = index
					? {
							raw_text: `${bound} ${unit}`,
							type: "number",
							normalized: bound,
							unit,
							normalization_status: "exact",
						}
					: {
							raw_text: designGoal,
							type: "qualitative",
							normalized: designGoal,
							unit: null,
							normalization_status: "preserved",
						};
				if (index)
					Object.assign(op.definition.verification, {
						method: "解析计算与测试核验",
						criterion,
					});
				op.sources = [{ segment_id: segment, quote }];
				return op;
			});
			const draft = JSON.stringify({ ...view.draft_template, operations: ops }).replace(
				`"normalized":${bound},`,
				`"normalized":${bound}.0,`,
			);
			return call("requirements_apply", { draft_json: draft });
		}),
		reply("已处理本轮请求。"),
	);
}

function installEngineeringSkills(...extra: string[]) {
	if (!mcpDist)
		throw new Error("Set DESIGN_MCP_TEST_DATA to an installed design MCP distribution.");
	const skills = join(root, "data", "skills");
	for (const name of [
		"requirements-workflow-host",
		"scheme-generation-workflow-host",
		"fbs-transformer",
		"scheme-constraint-checker",
		"json-exporter",
		...extra,
	])
		cpSync(join(mcpDist, "skills", name), join(skills, name), { recursive: true });
	for (const folder of ["design-mcp", "distribution"])
		cpSync(join(mcpDist, folder), join(root, "data", folder), { recursive: true });
	return skills;
}

function traceEngineeringCalls(
	interrupt:
		| "scheme_start"
		| "scheme_task_bind"
		| "selection_start"
		| "scheme_save_direction" = "scheme_save_direction",
) {
	const server = join(root, "data/design-mcp/server.py");
	const source = readFileSync(server, "utf8");
	const invoke = "result = await operations.call(name, arguments)";
	expect(source).toContain(invoke);
	writeFileSync(
		server,
		source.replace(
			invoke,
			`log=Path(__file__).with_name("calls")
            with log.open("a") as out: print(name,file=out)
            loss=log.with_name("loss")
            phase=loss.read_text() if name=="${interrupt}" and loss.exists() else None
            if name=="selection_status" and loss.exists() and loss.read_text()=="revoke":
                log.with_name("held").write_text(str(__import__("os").getpid()))
                await anyio.sleep(4)
                log.with_name("late").touch()
            if name=="selection_start":
                fingerprint = __import__("hashlib").sha256(json.dumps(arguments,sort_keys=True).encode()).hexdigest()
                with log.with_name("starts").open("a") as out:
                    print(json.dumps([sorted(arguments),arguments.get("design_task_id"),arguments.get("expected_input_digest"),fingerprint]),file=out)
            if phase=="before": __import__("os")._exit(0)
            if phase=="reject":
                result={"ok":True,"reason":"return_to_scheme_generation","detail":{"code":"insufficient_candidates"}}
            else:
                ${invoke}
            if phase=="after": __import__("os")._exit(0)`,
		),
	);
	return () => readFileSync(join(root, "data/design-mcp/calls"), "utf8").trim().split("\n");
}

function projectSnapshot() {
	return readdirSync(cwd, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			return [path, createHash("sha256").update(readFileSync(path)).digest("hex")];
		})
		.sort();
}

test.skipIf(!mcpDist)(
	"formal start requires task persistence before creating a generation session",
	async () => {
		installEngineeringSkills();
		expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
		const calls = traceEngineeringCalls();
		const { sessionId: owner } = await createSession({ cwd, workspaceId: "worktree" });
		const requirements = await proposeRequirements(owner, goal, limit, 2, "mm", "位移不大于 2 mm");
		await turn(
			owner,
			"我确认当前展示的需求。",
			call("requirements_decide", {
				presentation_id: requirements.requirements?.displayed?.presentationId,
				decision: "confirm",
			}),
			reply("Confirmed"),
		);
		const blocked = await turn(
			owner,
			start,
			call("scheme_start", { candidate_count: 1 }),
			reply("请检查任务目录。"),
		);
		expect(toolError(blocked, "scheme_start")).toContain("/.design-tasks/");
		expect(calls()).not.toContain("scheme_start");
		expect(existsSync(join(cwd, ".generation"))).toBe(false);
		expect(existsSync(join(cwd, ".gitignore"))).toBe(false);
		writeFileSync(join(cwd, ".gitignore"), "/.design-tasks/\n");
		const started = await turn(
			owner,
			start,
			call("scheme_start", { candidate_count: 1 }),
			reply("已创建。"),
		);
		expect(started.scheme?.designTaskId).toBeTruthy();
		expect(calls().filter((name) => name === "scheme_start")).toHaveLength(1);
	},
	30000,
);

for (const operation of ["scheme_start", "scheme_task_bind"] as const) {
	test.skipIf(!mcpDist)(
		`real formal start does not replay or bind a session after losing ${operation} response`,
		async () => {
			installEngineeringSkills();
			const calls = traceEngineeringCalls(operation);
			const { sessionId: owner } = await createSession({ cwd, workspaceId: "worktree" });
			const requirements = await proposeRequirements(
				owner,
				goal,
				limit,
				2,
				"mm",
				"位移不大于 2 mm",
			);
			await turn(
				owner,
				"我确认当前展示的需求。",
				call("requirements_decide", {
					presentation_id: requirements.requirements?.displayed?.presentationId,
					decision: "confirm",
				}),
				reply("Confirmed"),
			);
			writeFileSync(join(root, "data/design-mcp/loss"), "after");
			const interrupted = await turn(
				owner,
				start,
				call("scheme_start", { candidate_count: 1 }),
				call("scheme_start", { candidate_count: 1 }),
				reply("核对状态。"),
			);
			expect(toolError(interrupted, "scheme_start")).toContain("不要自动重试");
			expect(interrupted.scheme).toBeUndefined();
			expect(calls().filter((name) => name === "scheme_start")).toHaveLength(1);
			expect(calls().filter((name) => name === "scheme_task_bind")).toHaveLength(
				operation === "scheme_start" ? 0 : 1,
			);
			expect(
				readdirSync(join(cwd, ".generation")).filter((sid) =>
					existsSync(join(cwd, ".generation", sid, "current.json")),
				),
			).toHaveLength(1);
		},
		30_000,
	);
}

function checkInstalledScheme(independent: false | "pass" | "revise") {
	return async () => {
		if (!dist)
			throw new Error("Set DESIGNRAIL_SCHEME_TEST_DIST to a staged design-agent distribution.");
		const skills = installEngineeringSkills();
		const calls = traceEngineeringCalls();
		const { sessionId: owner } = await createSession({ cwd, workspaceId: "worktree" });
		const { sessionId: foreign } = await createSession({ cwd, workspaceId: "worktree" });
		await turn(
			owner,
			start,
			call("scheme_start", { candidate_count: 1 }),
			reply("Needs confirmation"),
		);
		expect(existsSync(join(cwd, ".generation"))).toBe(false);
		const requirements = await proposeRequirements(owner, goal, limit, 2, "mm", "位移不大于 2 mm");
		const requirementsDisplay = requirements.requirements?.displayed?.presentationId;
		expect(requirementsDisplay).toBeTruthy();
		await turn(owner, start, call("scheme_start", { candidate_count: 1 }), reply("Still pending"));
		expect(existsSync(join(cwd, ".generation"))).toBe(false);
		const priorRequirements = projectSnapshot();
		const requirementProgress = await turn(
			owner,
			"查看需求进度",
			call("requirements_resume"),
			reply("等待核对。"),
		);
		expect(output(requirementProgress.history, "requirements_resume")).toMatchObject({
			reason: "required_user",
			presentation_id: requirementsDisplay,
		});
		expect(requirementProgress.requirements?.displayed?.messageId).not.toBe(
			requirementProgress.messages.at(-1)?.id,
		);
		expect(projectSnapshot()).toEqual(priorRequirements);
		allow = true;
		const redisplayed = await turn(
			owner,
			"请再展示需求",
			call("requirements_resume", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		expect(redisplayed.requirements?.displayed?.presentationId).toBe(requirementsDisplay);
		expect(redisplayed.requirements?.displayed?.messageId).toBe(redisplayed.messages.at(-1)?.id);
		expect(projectSnapshot()).toEqual(priorRequirements);
		denyTitle = "生成正式方案";
		const confirmed = await turn(
			owner,
			"我确认当前展示的需求。",
			call("requirements_decide", { presentation_id: requirementsDisplay, decision: "confirm" }),
			call("scheme_start", { candidate_count: 1 }),
			reply("Baseline confirmed"),
		);
		denyTitle = undefined;
		const baseline = output(confirmed.history, "requirements_decide").pair;
		const requirementsPointer = join(
			cwd,
			".requirements",
			confirmed.requirements?.sessionId ?? "",
			"current.json",
		);
		const confirmedRequirementsBytes = readFileSync(requirementsPointer);
		const snapshot = JSON.parse(
			readFileSync(join(cwd, JSON.parse(confirmedRequirementsBytes.toString()).path), "utf8"),
		);
		expect(readFileSync(join(cwd, snapshot.pair_ref.path), "utf8")).toContain('"normalized":2.0');
		expect(baseline.receipt.committed).toBe(true);
		expect(existsSync(join(cwd, ".generation"))).toBe(false);
		if (!independent) {
			onApproval = (title) => {
				if (title === "生成正式方案")
					writeFileSync(
						requirementsPointer,
						Buffer.concat([confirmedRequirementsBytes, Buffer.from(" ")]),
					);
			};
			const changed = await turn(
				owner,
				start,
				call("scheme_start", { candidate_count: 1 }),
				reply("请核对需求版本。"),
			);
			expect(toolError(changed, "scheme_start")).toContain("changed while awaiting approval");
			expect(existsSync(join(cwd, ".generation"))).toBe(false);
			writeFileSync(requirementsPointer, confirmedRequirementsBytes);
			onApproval = undefined;
		}
		const idOf = (role: string) =>
			baseline.document.requirements.find(
				(row: { definition: { content_role: string } }) => row.definition.content_role === role,
			).requirement_id;
		const goalId = idOf("design_goal");
		const limitId = idOf("hard_constraint");
		const example = JSON.parse(
			readFileSync(join(skills, "fbs-transformer/references/semantic-draft.example.json"), "utf8"),
		);
		const draft = structuredClone(example);
		draft.functions[0].source_requirement_ids = [goalId, limitId];
		draft.expected_behaviors[0].source_requirement_ids = [limitId];
		draft.direct_constraints[0].source_requirement_ids = [limitId];
		const candidate = draft.candidates[0];
		candidate.analyses[0].input_refs = ["parameter:span"];
		candidate.analyses[0].result_kind = "qualitative";
		candidate.analyses[0].value = null;
		candidate.analyses[0].result = "载荷尚未绑定，当前未知";
		for (const evidence of candidate.analyses[0].evidence)
			Object.assign(evidence, {
				source_refs: [],
				verification_ref: null,
				evidence_type: "qualitative_reasoning",
				supports: "mechanism",
			});
		for (const item of candidate.requirement_checks)
			Object.assign(item, {
				requirement_ref: limitId,
				status: "unknown",
				rationale: "未取得适用计算结果",
			});
		for (let index = 0; index < 10; index++)
			candidate.unknowns.push({
				unknown_id: `Unverified-${index}`,
				statement: "载荷与导向精度待验证。".repeat(independent ? 3 : 700),
				target_refs: ["B-guidance"],
				affects: ["comparison"],
				next_action: "进行实际测量",
			});
		draft.exit_reason = "external_dependency";
		draft.exit_detail = "等待有来源的载荷与计算复核";
		const invalidFact = structuredClone(draft);
		Object.assign(invalidFact.candidates[0].key_parameters[0], {
			role: "fact",
			source_refs: [`baseline:${limitId}#/definition`],
			value: 3,
		});
		let draftBinding: string;
		const stage = (key: string | null, fields: Record<string, unknown>) =>
			call("scheme_stage", {
				draft_binding: draftBinding,
				candidate_key: key,
				fields_json: JSON.stringify(fields),
			});
		const finalize = (snapshot: string) =>
			call("scheme_apply", {
				draft_json: JSON.stringify({ draft_binding: draftBinding, staged_digest: snapshot }),
			});
		const partial = await turn(
			owner,
			start,
			call("scheme_start", { candidate_count: 1 }),
			modelResponder(({ request }) => {
				const value = output(request.input, "scheme_start");
				expect(value.view.baseline.receipt).toEqual(baseline.receipt);
				expect(value.confirmed_hard_constraints).toEqual([
					{
						requirement_id: limitId,
						direct_constraint_statement: limit,
						baseline_target_criterion: "位移不大于 2 mm",
						baseline_definition_ref: `baseline:${limitId}#/definition`,
					},
				]);
				expect(value.view.task_scope.candidate_count).toBe(1);
				expect(value.tool_instruction).toContain("only functions");
				draftBinding = value.draft_binding;
				return stage(null, { functions: draft.functions });
			}),
			reply("Functions saved."),
		);
		const pendingStage = output(partial.history, "scheme_stage");
		const partialDigest = pendingStage.staged.digest;
		expect(pendingStage).toMatchObject({ reason: "draft_staged", revision: 0 });
		expect(pendingStage.staged.missing).toContain("expected_behaviors");
		expect(pendingStage.tool_instruction).toContain(
			"Next stage expected_behaviors using candidate_key null",
		);
		expect(pendingStage.tool_instruction).toContain("known_condition is operating context only");
		expect(partial.scheme?.designTaskId).toMatch(/^dt-[a-f0-9]{16}$/);
		expect(partial.scheme?.state).toMatchObject({
			kind: "draft",
			staged: { digest: partialDigest },
		});
		const stagedPointer = join(cwd, ".generation", pendingStage.session_id, "current.json");
		const before = readFileSync(stagedPointer);
		await settleSessionsForShutdown();
		disposeAllSessions();
		expect(await ensureSessionAttached(owner, "worktree", cwd)).toBe(true);
		expect(await ensureSessionAttached(foreign, "worktree", cwd)).toBe(true);
		const beforeStatus = projectSnapshot();
		const duplicate = await turn(
			owner,
			start,
			call("scheme_start", { candidate_count: 1 }),
			reply("Already started"),
		);
		expect(toolError(duplicate, "scheme_start")).toContain("already has a formal scheme");
		expect(calls().filter((name) => name === "scheme_start")).toHaveLength(1);
		expect(projectSnapshot()).toEqual(beforeStatus);
		const previousCalls = calls().length;
		const paused = await turn(
			owner,
			"请说明方案进度",
			call("scheme_status"),
			reply("Fields saved."),
		);
		expect(projectSnapshot()).toEqual(beforeStatus);
		const reads = calls().slice(previousCalls);
		expect(reads).toContain("scheme_status");
		expect(reads).not.toContain("requirements_resume");
		expect(reads).not.toContain("scheme_resume");
		expect(output(paused.history, "scheme_status")).toMatchObject({
			state: "draft",
			staged: { digest: partialDigest },
		});
		await turn(
			foreign,
			"请继续方案生成",
			modelResponder(({ request }) => {
				expect(request.tools.some((t) => t.name === "scheme_stage")).toBe(false);
				return reply("No access");
			}),
		);
		expect(readFileSync(stagedPointer)).toEqual(before);
		allow = false;
		await turn(
			owner,
			"请说明方案进度",
			stage("wrong", { name: "not an edit request" }),
			reply("Read only"),
		);
		expect(approvals.at(-1)).toBe("继续方案工作");
		allow = true;
		expect(readFileSync(stagedPointer)).toEqual(before);
		const missing = await turn(
			owner,
			"请继续方案生成",
			finalize(partialDigest),
			reply("Needs a candidate."),
		);
		expect(output(missing.history, "scheme_apply")).toMatchObject({ ok: false });
		expect(readFileSync(stagedPointer)).toEqual(before);
		const { unknowns: candidateUnknowns, ...configuration } = invalidFact.candidates[0];
		const { functions: _functions, candidates: _candidates, ...remainingShared } = draft;
		const first = await turn(
			owner,
			"请继续方案生成：基于已保存的功能，补齐方案。",
			stage(null, remainingShared),
			modelResponder(({ request }) => {
				expect(output(request.input, "scheme_stage").tool_instruction).toContain("stage its name");
				return stage(candidate.local_key, configuration);
			}),
			modelResponder(({ request }) => {
				expect(output(request.input, "scheme_stage").tool_instruction).toContain(
					`Next stage unknowns using candidate_key "${candidate.local_key}"`,
				);
				return stage(candidate.local_key, { unknowns: candidateUnknowns });
			}),
			finalize(partialDigest),
			modelResponder(({ request }) => {
				expect(JSON.stringify(request.input.at(-1))).toContain("latest staged digest");
				const latest = output(request.input, "scheme_stage").staged;
				expect(latest.digest).not.toBe(partialDigest);
				expect(latest.missing).toEqual([]);
				expect(latest.candidates).toEqual([{ local_key: candidate.local_key, missing: [] }]);
				return finalize(latest.digest);
			}),
			modelResponder(({ request }) => {
				const rejected = output(request.input, "scheme_apply");
				expect(rejected).toMatchObject({
					ok: false,
					error: { code: "fact_value_mismatch", message: "span" },
				});
				expect(rejected.tool_instruction).toContain("Repair the rejected key parameter span.");
				expect(rejected.tool_instruction).toContain("correct the unsupported fact");
				expect(rejected.tool_instruction).toContain(
					"operating conditions and all requirement checks",
				);
				return stage(candidate.local_key, { key_parameters: candidate.key_parameters });
			}),
			modelResponder(({ request }) =>
				finalize(output(request.input, "scheme_stage").staged.digest),
			),
			reply("已处理本轮请求。"),
		);
		const actual = output(first.history, "scheme_apply");
		const shown = actual.presentation;
		expect(actual.reason).toBe("required_user");
		expect(shown.design.source_requirement_baseline_ref).toEqual(baseline.receipt);
		const visible = first.messages.at(-1);
		expect(visible?.role).toBe("assistant");
		expect(first.scheme?.state).toMatchObject({
			kind: "presented",
			presentation: { messageId: visible?.id },
		});
		for (const text of [shown.presentation_digest, goalId, limitId])
			expect(JSON.stringify(visible)).not.toContain(text);
		for (const text of ["正式方案", "进行实际测量"])
			expect(JSON.stringify(visible)).toContain(text);
		const pointer = join(cwd, ".generation", actual.session_id, "current.json");
		const frozen = readFileSync(pointer);
		const foreignReview = await turn(
			foreign,
			accept,
			modelResponder(({ request }) => {
				expect(request.tools.some((t) => t.name === "scheme_review")).toBe(false);
				return reply("No access");
			}),
		);
		expect(foreignReview.scheme).toBeUndefined();
		expect(readFileSync(pointer)).toEqual(frozen);
		const premature = await turn(
			owner,
			exportRequest,
			call("scheme_export"),
			reply("No committed review"),
		);
		expect(toolError(premature, "scheme_export")).toContain("committed current review");
		const progress = await turn(
			owner,
			"请只说明当前方案进度。",
			call("scheme_status"),
			reply("Waiting for review"),
		);
		expect(output(progress.history, "scheme_status")).toMatchObject({
			state: "presented",
			upstream_current: true,
		});
		expect(readFileSync(pointer)).toEqual(frozen);
		expect(existsSync(join(cwd, "scheme-outputs"))).toBe(false);

		const previous = shown.design.schemes[0];
		const newName = `${previous.name}（修订）`;
		let openRevisionPointer: string;
		const revisionRecord = await turn(
			owner,
			"请修订当前方案：调整名称。",
			call("scheme_revise"),
			modelResponder(({ request }) => {
				const view = output(request.input, "scheme_revise");
				expect(view.view.revision_template).toBeDefined();
				expect(view.tool_instruction).toContain("revision_template");
				openRevisionPointer = readFileSync(pointer, "utf8");
				return call("scheme_apply", {
					draft_json: JSON.stringify({ draft_binding: view.draft_binding, design: draft }),
				});
			}),
			modelResponder(({ request }) => {
				expect(output(request.input, "scheme_apply")).toMatchObject({
					ok: false,
					error: { code: "invalid_draft" },
				});
				expect(readFileSync(pointer, "utf8")).toBe(openRevisionPointer);
				const view = output(request.input, "scheme_revise");
				return call("scheme_apply", {
					draft_json: JSON.stringify({
						draft_binding: view.draft_binding,
						revision: {
							kind: "structure",
							reason: "区分当前待审议方案",
							edits: [{ candidate_id: previous.concept_scheme_id, path: ["name"], value: newName }],
						},
					}),
				});
			}),
			reply("已处理本轮请求。"),
		);
		const current = output(revisionRecord.history, "scheme_apply").presentation;
		expect(current.presentation_digest).not.toBe(shown.presentation_digest);
		expect(current.design.schemes[0]).toMatchObject({
			concept_scheme_id: previous.concept_scheme_id,
			name: newName,
			analyses: previous.analyses,
			unknowns: previous.unknowns,
		});
		const revisedPointer = readFileSync(pointer);
		const beforeDecision = calls().length;
		const beforeStale = approvals.length;
		await turn(
			owner,
			accept,
			call("scheme_review", { presentation_digest: shown.presentation_digest }),
			reply("Outdated review"),
		);
		expect(approvals).toHaveLength(beforeStale);
		expect(readFileSync(pointer)).toEqual(revisedPointer);
		await turn(
			owner,
			"请再展示当前待审阅的方案及来源。",
			call("scheme_status", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		expect(readFileSync(pointer)).toEqual(revisedPointer);

		await settleSessionsForShutdown();
		disposeAllSessions();
		expect(await ensureSessionAttached(owner, "worktree", cwd)).toBe(true);
		const submit = call("scheme_review", { presentation_digest: current.presentation_digest });
		const reviewRoot = join(root, "data", "design-review-distribution");
		if (independent) {
			for (const file of [
				"design-review/agents-sdk.mjs",
				"design-review/core.mjs",
				"design-review/review.mjs",
				"design-review/review-prompt.txt",
				"distribution/active-skills.json",
			])
				cpSync(join(dist, file), join(reviewRoot, file));
		}
		if (!independent) mkdirSync(reviewRoot, { recursive: true });
		denyTitle = "导出方案";
		const reviewed = independent
			? await turn(owner, accept, submit)
			: await turn(owner, accept, submit, call("scheme_export"), reply("Review saved"));
		denyTitle = undefined;
		if (!independent) {
			expect(approvals.at(-1)).toBe("导出方案");
			expect(reviewed.designReviews ?? []).toHaveLength(0);
			expect(approvalCards.findLast((c) => c.title === "提交审阅")?.message).toContain(
				"本次仅提交审阅",
			);
		}
		const pair = output(reviewed.history, "scheme_review").pair;
		expect(
			calls()
				.slice(beforeDecision)
				.filter((name) => name === "scheme_decide"),
		).toHaveLength(1);
		expect(pair.receipt.committed).toBe(true);
		expect(pair.document.confirmation).toMatchObject({
			purpose: "review",
			message_text: accept,
			presentation_digest: current.presentation_digest,
			candidate_refs: current.candidate_refs,
		});
		expect(pair.document.authorized_candidate_refs).toEqual([]);
		if (independent) {
			expect(reviewed.designReviews?.map((attempt) => attempt.status)).toEqual(["interrupted"]);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const finding = {
				kind: "error",
				location: limitId,
				basis: "同一工况的计算记录为 3 mm",
				difference: "位移超过 2 mm",
				action: "修订导向机构后重新计算",
			};
			const stoppedModel = new ScriptedModel([
				modelResponder(({ request }) => {
					expect(request.systemInstructions).toContain("scheme_retry_review");
					return call("scheme_status");
				}),
				modelResponder(({ request }) => {
					expect(output(request.input, "scheme_status")).toMatchObject({
						state: "presented",
						revision: pair.receipt.revision,
						independent_review: { status: "interrupted", report_available: false },
					});
					return call("scheme_retry_review");
				}),
				modelResponder(async () => {
					started.resolve();
					await release.promise;
					return call("read_evidence", { path: "requirements" });
				}),
			]);
			configureAgentModelFactory(() => stoppedModel);
			const pending = promptSession(owner, "请重试当前方案的独立评审。");
			await Promise.race([
				started.promise,
				pending.then(() => {
					throw new Error("Review finished before Stop");
				}),
			]);
			const snapshotWhileRunning = readSessionRecord(owner);
			expect(snapshotWhileRunning?.designReviews?.at(-1)?.status).toBe("running");
			const stop = abortSession(owner);
			release.resolve();
			await Promise.all([pending, stop]);
			const stopped = readSessionRecord(owner);
			expect(stopped?.state.completion?.outcome).toBe("cancelled");
			expect(stopped?.scheme?.state.kind).toBe("presented");
			expect(stopped?.designReviews?.at(-1)?.status).toBe("interrupted");
			expect(stopped?.designReviews?.at(-1)?.reportPath).toBeUndefined();
			const interrupted = stopped?.designReviews?.at(-1);
			await settleSessionsForShutdown();
			disposeAllSessions();
			if (independent === "revise" && snapshotWhileRunning)
				writeSessionRecord(snapshotWhileRunning);
			const reopened = await getSessionMessages(owner, "worktree", cwd);
			const message = JSON.stringify(reopened.messages.find((item) => item.id === interrupted?.id));
			expect(message).toContain("未完成");
			if (independent === "revise") expect(message).toContain("重启时评审尚未完成");
			expect(message).not.toContain("delivery.md");
			const submittedReport = formatDesignReviewReport(
				pair.document,
				current.check_report,
				submittedDocument(reviewed.scheme),
			);
			const retry = new ScriptedModel([
				call("scheme_retry_review"),
				modelResponder(({ request }) => {
					expectFullReview(request, submittedReport);
					const content = JSON.stringify(request.input);
					expect(content).toContain(newName);
					expect(content).toContain(limitId);
					expect(content).toContain("checker");
					expect(request.tools.map(({ name }) => name)).toContain("submit_review");
					return call("submit_review", {
						status: independent,
						summary: independent === "revise" ? "导向端位移超限。" : "The requirement was checked.",
						findings: independent === "revise" ? [finding] : [],
					});
				}),
			]);
			configureAgentModelFactory(() => retry);
			await promptSession(owner, "请重试当前方案的独立评审");
			retry.assertComplete();
			const result = readSessionRecord(owner);
			expect(result?.designReviews?.map((attempt) => attempt.status)).toEqual([
				"interrupted",
				"interrupted",
				independent,
			]);
			const outcome = result?.designReviews?.at(-1);
			if (independent === "revise") {
				expect(outcome?.reportPath).toBeUndefined();
				expect(outcome?.receiptPath).toBeUndefined();
				expect(JSON.stringify(result?.messages.at(-1))).toContain(finding.difference);
				await turn(
					owner,
					"请重试当前方案的独立评审",
					call("scheme_retry_review"),
					reply("Already reviewed."),
				);
				expect(readSessionRecord(owner)?.designReviews).toHaveLength(3);
				return;
			}
			if (!outcome?.reportPath || !outcome.receiptPath)
				throw new Error("Missing independent review delivery");
			const status = await turn(
				owner,
				"请只说明当前方案独立评审状态。",
				call("scheme_status"),
				reply("Independent review passed."),
			);
			expect(output(status.history, "scheme_status").independent_review).toEqual({
				review_revision: pair.receipt.revision,
				runner_available: true,
				status: "pass",
				report_available: true,
			});
			const report = readFileSync(join(cwd, outcome.reportPath));
			const receipt = JSON.parse(readFileSync(join(cwd, outcome.receiptPath), "utf8"));
			expect(receipt.schemeReceipt).toEqual(pair.receipt);
			expect(receipt.presentationDigest).toBe(current.presentation_digest);
			expect(receipt.reportDigest).toBe(
				`sha256:${createHash("sha256").update(report).digest("hex")}`,
			);
			expect(receipt.evidence.map((entry: { id: string }) => entry.id).sort()).toEqual([
				"checker",
				"requirements",
				"scheme",
			]);
			expect(report.toString()).toContain(newName);
			expect(result?.messages.at(-1)).toMatchObject({
				content: [{ text: expect.stringContaining(outcome.reportPath) }],
			});
			await settleSessionsForShutdown();
			disposeAllSessions();
			expect(await ensureSessionAttached(owner, "worktree", cwd)).toBe(true);
			expect(readSessionRecord(owner)?.designReviews?.at(-1)).toEqual(outcome);
			const reopen = async () => {
				const snapshot = await getSessionMessages(owner, "worktree", cwd);
				return snapshot.messages.find((message) => message.id === outcome.id);
			};
			expect(JSON.stringify(await reopen())).toContain(outcome.reportPath);
			const originalReceipt = readFileSync(join(cwd, outcome.receiptPath));
			for (const [path, original] of [
				[outcome.reportPath, report],
				[outcome.receiptPath, originalReceipt],
			] as const) {
				writeFileSync(join(cwd, path), "changed after approval");
				const reopened = JSON.stringify(await reopen());
				expect(reopened).toContain("报告或回执已缺失或改动");
				expect(reopened).not.toContain(outcome.reportPath);
				expect(reopened).not.toContain(outcome.receiptPath);
				writeFileSync(join(cwd, path), original);
			}
			expect(JSON.stringify(await reopen())).toContain(outcome.reportPath);
			// A changed report invalidates a pending approval. Reject the replacement card.
			const count = approvalCards.length;
			const savedReport = join(cwd, outcome.reportPath);
			onApproval = (title) => {
				if (title !== "导出方案") return;
				if (approvalCards.length === count + 1)
					writeFileSync(savedReport, "changed while awaiting approval");
				else denyTitle = title;
			};
			try {
				await turn(owner, exportRequest, call("scheme_export"), reply("Export withheld."));
				const cards = approvalCards.slice(count);
				expect(cards).toHaveLength(2);
				expect(cards[0]?.message).toContain("报告可核验");
				expect(cards[1]?.message).toContain("无可核验报告");
				expect(calls()).not.toContain("scheme_export");
			} finally {
				writeFileSync(join(cwd, outcome.reportPath), report);
				onApproval = undefined;
				denyTitle = undefined;
			}
			// Reattaching after receipt tampering must not replay the original card.
			const held = Promise.withResolvers<void>();
			pauseApproval = () => held.resolve();
			const model = new ScriptedModel([call("scheme_export"), reply("Declined after reconnect.")]);
			configureAgentModelFactory(() => model);
			const pendingExport = promptSession(owner, exportRequest);
			await held.promise;
			const prior = readSessionRecord(owner)?.pendingApproval?.request;
			if (!prior) throw new Error("Missing pending export");
			await removeSession(owner);
			await pendingExport;
			pauseApproval = undefined;
			writeFileSync(join(cwd, outcome.receiptPath), "changed during disconnect");
			denyTitle = "导出方案";
			try {
				await getSessionMessages(owner, "worktree", cwd);
				const deadline = Date.now() + 5000;
				while (getSessionState(owner).execution !== "idle") {
					if (Date.now() > deadline) throw new Error("Approval did not settle after reconnect");
					await Bun.sleep(5);
				}
				expect(approvalCards.at(-1)?.message).toContain("无可核验报告");
				expect(readSessionRecord(owner)?.decisions[prior.id]).toBeUndefined();
				expect(calls()).not.toContain("scheme_export");
				model.assertComplete();
			} finally {
				writeFileSync(join(cwd, outcome.receiptPath), originalReceipt);
				denyTitle = undefined;
			}
		}
		expect(existsSync(join(cwd, "scheme-outputs"))).toBe(false);
		if (!independent) {
			const metadata = join(skills, "json-exporter/SKILL.md");
			const original = readFileSync(metadata, "utf8");
			writeFileSync(metadata, original.replace('version: "1.1.0"', 'version: "0.0.1"'));
			const denied = await turn(
				owner,
				exportRequest,
				call("scheme_export"),
				reply("Check installation"),
			);
			expect(toolError(denied, "scheme_export")).toContain("json-exporter installed version 0.0.1");
			expect(calls()).not.toContain("scheme_export");
			writeFileSync(metadata, original);
			if (process.platform !== "win32") {
				const script = join(skills, "json-exporter/scripts/json_exporter.py");
				renameSync(script, `${script}.real`);
				symlinkSync(`${script}.real`, script);
				const blocked = await turn(
					owner,
					exportRequest,
					call("scheme_export"),
					reply("Check installation"),
				);
				expect(toolError(blocked, "scheme_export")).toContain("missing trusted json-exporter");
				rmSync(script);
				renameSync(`${script}.real`, script);
			}
			expect(existsSync(join(cwd, "scheme-outputs"))).toBe(false);
		}
		const delivered = await turn(owner, exportRequest, call("scheme_export"), reply("Delivered"));
		const { deliveries } = output(delivered.history, "scheme_export");
		const data = readFileSync(join(cwd, deliveries[0].path));
		expect(data.byteLength).toBe(deliveries[0].bytes);
		expect(createHash("sha256").update(data).digest("hex")).toBe(deliveries[0].sha256);
		expect(JSON.parse(data.toString("utf8"))).toEqual(pair.document);
		expect(readFileSync(requirementsPointer)).toEqual(confirmedRequirementsBytes);

		const retry = await turn(owner, exportRequest, call("scheme_export"), reply("Verified"));
		expect(output(retry.history, "scheme_export").deliveries).toEqual(deliveries);
		expect(readFileSync(join(cwd, deliveries[0].path))).toEqual(data);
		expect(calls().filter((name) => name === "scheme_export")).toHaveLength(2);

		if (!independent) {
			const target = join(cwd, deliveries[0].path);
			writeFileSync(target, "other content");
			const conflict = await turn(owner, exportRequest, call("scheme_export"), reply("Conflict"));
			expect(toolError(conflict, "scheme_export")).toBeTruthy();
			expect(readFileSync(target, "utf8")).toBe("other content");
			if (process.platform !== "win32") {
				const original = join(root, "original.json");
				writeFileSync(original, data);
				rmSync(target);
				symlinkSync(original, target);
				const linked = await turn(
					owner,
					exportRequest,
					call("scheme_export"),
					reply("Link blocked"),
				);
				expect(toolError(linked, "scheme_export")).toBeTruthy();
				expect(realpathSync(target)).toBe(realpathSync(original));
				rmSync(target);
			}
			writeFileSync(target, data);
		}

		const updatedLimit = "导向端位移不大于 1.5 mm";
		const updated = await turn(
			owner,
			updatedLimit,
			call("requirements_prepare", prepared),
			modelResponder(({ request }) => {
				const view = output(request.input, "requirements_prepare");
				const segment = view.segments[0].segment_id;
				const definition = structuredClone(
					baseline.document.requirements.find(
						(row: { requirement_id: string }) => row.requirement_id === limitId,
					).definition,
				);
				definition.parameter = {
					label: definition.parameter.label,
					operator: definition.parameter.operator,
				};
				definition.statement = updatedLimit;
				definition.raw_requirement_refs = [segment];
				definition.value.raw_text = "1.5 mm";
				definition.value.normalized = 1.5;
				definition.verification.criterion = null;
				return call("requirements_apply", {
					draft_json: JSON.stringify({
						...view.draft_template,
						operations: [
							{
								op: "update",
								target_requirement_id: limitId,
								question_id: null,
								definition,
								reason: "用户修改导向端位移上限",
								impact: "重新核对候选方案",
								sources: [{ segment_id: segment, quote: updatedLimit }],
							},
						],
					}),
				});
			}),
			reply("已处理本轮请求。"),
		);
		const replacement = await turn(
			owner,
			"我确认当前展示的需求。",
			call("requirements_decide", {
				presentation_id: updated.requirements?.displayed?.presentationId,
				decision: "confirm",
			}),
			reply("Updated requirements confirmed"),
		);
		const replacementReceipt = output(replacement.history, "requirements_decide").pair.receipt;
		expect(replacementReceipt.revision).toBeGreaterThan(baseline.receipt.revision);
		const reviewedPointer = readFileSync(pointer);
		const staleExport = await turn(
			owner,
			exportRequest,
			call("scheme_export"),
			reply("Review is out of date"),
		);
		expect(toolError(staleExport, "scheme_export")).toContain("requirements baseline has changed");
		allow = false;
		await turn(
			owner,
			"请修订当前方案：不要按新版需求基线，继续按旧版。",
			call("scheme_revise"),
			reply("Rebinding requires a new request"),
		);
		expect(approvals.at(-1)).toBe("修订正式方案");
		allow = true;
		const staleStatus = await turn(
			owner,
			"请只说明当前方案进度。",
			call("scheme_status"),
			reply("Baseline has changed"),
		);
		expect(output(staleStatus.history, "scheme_status")).toMatchObject({
			upstream_current: false,
			independent_review: { status: "outdated" },
		});
		expect(readFileSync(pointer)).toEqual(reviewedPointer);
		const rebound = await turn(
			owner,
			"请按新版需求基线修订当前方案：重新评估导向位移。",
			call("scheme_revise"),
			reply("Started revision with updated baseline"),
		);
		const reboundResult = output(rebound.history, "scheme_revise");
		expect(reboundResult.confirmed_hard_constraints).toEqual([
			{
				requirement_id: limitId,
				direct_constraint_statement: updatedLimit,
				baseline_target_criterion: null,
				baseline_definition_ref: `baseline:${limitId}#/definition`,
			},
		]);
		const reboundView = reboundResult.view;
		expect(reboundView.baseline.receipt).toEqual(replacementReceipt);
		expect(reboundView.reanalysis_required).toBe(true);
		expect(rebound.scheme?.designTaskId).toBe(partial.scheme?.designTaskId);
		expect(rebound.scheme?.state.kind).toBe("draft");
		expect(calls()).toEqual(
			expect.arrayContaining([
				"requirements_status",
				"scheme_start",
				"scheme_stage",
				"scheme_apply",
				"scheme_read_view",
				"scheme_revise",
			]),
		);

		const reboundPointer = readFileSync(pointer);
		const externalPointer = Buffer.concat([reboundPointer, Buffer.from("\n")]);
		writeFileSync(pointer, externalPointer);
		const externallyChanged = await turn(
			owner,
			"请修订当前方案：调整名称。",
			call("scheme_revise"),
			reply("Current scheme is no longer verified"),
		);
		expect(toolError(externallyChanged, "scheme_revise")).toContain("last verified result");
		expect(readFileSync(pointer)).toEqual(externalPointer);

		writeFileSync(pointer, reboundPointer);
		const snapshotFile = JSON.parse(readFileSync(requirementsPointer, "utf8")).path;
		const pairFile = JSON.parse(readFileSync(join(cwd, snapshotFile), "utf8")).pair_ref.path;
		writeFileSync(join(cwd, pairFile), "{}");
		const wrongPair = await turn(
			owner,
			"请修订当前方案：调整名称。",
			call("scheme_revise"),
			reply("The confirmed baseline pair is no longer valid"),
		);
		expect(toolError(wrongPair, "scheme_revise")).toContain("current confirmed baseline");
		expect(readFileSync(pointer)).toEqual(reboundPointer);
	};
}

test.serial.skipIf(!dist)(
	"real installed scheme workflow uses the current confirmed pair, exposes only actual reviews, and verifies formal JSON",
	checkInstalledScheme(false),
	45_000,
);
test.serial.skipIf(!dist)(
	"independent review uses frozen evidence, retries after interruption, and delivers the exact approved report",
	checkInstalledScheme("pass"),
	45_000,
);

test.serial.skipIf(!dist)(
	"restored interrupted review can be retried and a revision verdict blocks delivery",
	checkInstalledScheme("revise"),
	30_000,
);

test.skipIf(!dist || process.platform === "win32")(
	"real estimates support conditional ranking and a second-place choice",
	async () => {
		if (!dist) throw new Error("Missing staged design-agent distribution");
		const skills = installEngineeringSkills(
			"scheme-selection-workflow-host",
			"freeze-evaluation-policy",
			"evaluate-design-alternatives",
			"decompose-solution-structure",
		);

		const calls = traceEngineeringCalls("selection_start");
		const { sessionId: owner } = await createSession({ cwd, workspaceId: "worktree" });
		const { sessionId: foreign } = await createSession({ cwd, workspaceId: "worktree" });
		const power = "稳态输出机械功率不超过 15 W";
		let record = await proposeRequirements(owner, "设计一种旋转驱动机构", power, 15, "W", power);
		record = await turn(
			owner,
			"我确认当前展示的需求。",
			call("requirements_decide", {
				presentation_id: record.requirements?.displayed?.presentationId,
				decision: "confirm",
			}),
			reply("Confirmed baseline."),
		);
		const baseline = output(record.history, "requirements_decide").pair;
		const ids = Object.fromEntries(
			baseline.document.requirements.map(
				(row: { definition: { content_role: string }; requirement_id: string }) => [
					row.definition.content_role,
					row.requirement_id,
				],
			),
		);

		const fixture = Bun.spawnSync([
			selectionSupervisorPython(),
			"-B",
			"-c",
			"import json,sys; sys.path.insert(0,sys.argv[1]); from test_handoff import _design; print(json.dumps(_design(json.loads(sys.argv[2]))))",
			join(skills, "scheme-selection-workflow-host/scripts"),
			JSON.stringify(ids),
		]);
		if (fixture.exitCode !== 0) throw new Error(fixture.stderr.toString());
		const { candidates, ...shared } = JSON.parse(fixture.stdout.toString());
		shared.exit_reason = "completed";
		shared.exit_detail = "两候选已计算稳态功率";
		let draftBinding = "";
		let staged = "";
		let staleBinding = "";
		let staleStaged = "";
		const stage = (candidateKey: string | null, fields: Record<string, unknown>) =>
			call("scheme_stage", {
				draft_binding: draftBinding,
				candidate_key: candidateKey,
				fields_json: JSON.stringify(fields),
			});
		const readStage = (items: string | AgentInputItem[]) => {
			const value = output(items, "scheme_stage");
			expect(value.ok).toBe(true);
			staged = value.staged.digest;
		};
		const calculate = (key: string, condition: unknown, wrongUnit = false, original = false) =>
			call("scheme_calculate", {
				draft_binding: draftBinding,
				request_json: JSON.stringify({
					candidate_key: key,
					staged_digest: staged,
					expression:
						key === first.local_key && !original ? "torque * omega / 2" : "torque * omega",
					variables: {
						torque: {
							source_ref: "candidate",
							source_pointer: "/key_parameters/0",
							unit: wrongUnit ? "W" : "N·m",
						},
						omega: { source_ref: "candidate", source_pointer: "/key_parameters/1", unit: "rad/s" },
					},
					conditions: condition,
					output_unit: "W",
					applicability: "稳态匀速转动功率恒等式",
					purpose: "核对功率硬约束",
				}),
			});
		const [first, second] = candidates;
		first.key_parameters[1].value = 10;
		let uncited = "";

		shared.comparisons = [
			{
				comparison_id: "power-comparison",
				candidate_key: first.local_key,
				reference_candidate_key: second.local_key,
				target_ref: "B-power",
				conditions: first.analyses[0].conditions,
				judgment: "better",
				candidate_analysis_refs: ["A-power"],
				reference_analysis_refs: ["A-power"],
				rationale: "同工况下直接驱动的计算功率更低",
				actions: [
					{
						action: "retain",
						target_refs: [first.local_key],
						reason: "比较支持保留",
						next_action: "进入用户审阅",
					},
				],
			},
		];
		const includeResult = (
			items: string | AgentInputItem[],
			candidate: typeof first,
			watts: number,
			reused = false,
		) => {
			const value = output(items, "scheme_calculate");
			expect(value).toMatchObject({
				ok: true,
				result: { conclusions: [{ value: watts, unit: "W" }] },
			});
			expect(value.reused ?? false).toBe(reused);
			if (!reused) {
				expect(value.draft_binding).not.toBe(draftBinding);
				expect(value.staged.digest).not.toBe(staged);
			}
			draftBinding = value.draft_binding;
			staged = value.staged.digest;
			const analysis = candidate.analyses[0];
			Object.assign(analysis, { result_kind: "quantitative", result: `${watts} W`, value: watts });
			Object.assign(analysis.evidence[0], {
				evidence_type: "analytical_calculation",
				supports: "behavior_result",
				method: "P = T·ω",
				verification_ref: value.result_ref,
				source_refs: [`${value.result_ref}#/conclusions/0`],
			});
			return stage(candidate.local_key, {
				analyses: candidate.analyses,
				requirement_checks: candidate.requirement_checks.map((check: Record<string, unknown>) => ({
					...check,
					status: "satisfied",
					rationale: "实际计算低于限值",
				})),
			});
		};
		record = await turn(
			owner,
			"按已确认的需求生成2个概念方案",
			call("scheme_start", { candidate_count: 2 }),
			modelResponder(({ request }) => {
				draftBinding = output(request.input, "scheme_start").draft_binding;
				return stage(null, shared);
			}),
			modelResponder(({ request }) => {
				readStage(request.input);
				return stage(first.local_key, first);
			}),
			modelResponder(({ request }) => {
				readStage(request.input);
				return stage(second.local_key, second);
			}),
			modelResponder(({ request }) => {
				readStage(request.input);
				return calculate(first.local_key, first.analyses[0].conditions, true);
			}),
			modelResponder(({ request }) => {
				expect(output(request.input, "scheme_calculate")).toMatchObject({
					ok: false,
					error: { code: "calculation_unit_mismatch" },
				});
				return calculate(first.local_key, first.analyses[0].conditions, false, true);
			}),
			modelResponder(({ request }) => {
				const prior = output(request.input, "scheme_calculate");
				expect(prior.result.conclusions[0].value).toBe(20);
				uncited = prior.result_ref;
				draftBinding = prior.draft_binding;
				staged = prior.staged.digest;
				return calculate(first.local_key, first.analyses[0].conditions);
			}),
			modelResponder(({ request }) => {
				const latest = output(request.input, "scheme_calculate");
				expect(latest.result.conclusions[0].value).toBe(10);
				expect(latest.draft_binding).not.toBe(draftBinding);
				expect(latest.staged.digest).not.toBe(staged);
				staleBinding = draftBinding;
				staleStaged = staged;
				draftBinding = latest.draft_binding;
				staged = latest.staged.digest;
				return [
					functionCall(
						"scheme_calculate",
						JSON.stringify({
							draft_binding: staleBinding,
							request_json: JSON.stringify({
								candidate_key: first.local_key,
								staged_digest: staged,
								expression: "torque * omega",
								variables: {
									torque: {
										source_ref: "candidate",
										source_pointer: "/key_parameters/0",
										unit: "N·m",
									},
									omega: {
										source_ref: "candidate",
										source_pointer: "/key_parameters/1",
										unit: "rad/s",
									},
								},
								conditions: first.analyses[0].conditions,
								output_unit: "W",
								applicability: "稳态匀速转动功率恒等式",
								purpose: "核对功率硬约束",
							}),
						}),
						{ callId: "stale-calc-binding" },
					),
				];
			}),
			modelResponder(({ request }) => {
				const items = request.input;
				if (typeof items === "string") throw new Error("Missing structured history.");
				expect(
					JSON.stringify(
						items.find(
							(entry) =>
								entry.type === "function_call_result" && entry.callId === "stale-calc-binding",
						),
					),
				).toContain("latest draft binding");
				return [
					functionCall(
						"scheme_calculate",
						JSON.stringify({
							draft_binding: draftBinding,
							request_json: JSON.stringify({
								candidate_key: first.local_key,
								staged_digest: staleStaged,
								expression: "torque * omega",
								variables: {
									torque: {
										source_ref: "candidate",
										source_pointer: "/key_parameters/0",
										unit: "N·m",
									},
									omega: {
										source_ref: "candidate",
										source_pointer: "/key_parameters/1",
										unit: "rad/s",
									},
								},
								conditions: first.analyses[0].conditions,
								output_unit: "W",
								applicability: "稳态匀速转动功率恒等式",
								purpose: "核对功率硬约束",
							}),
						}),
						{ callId: "stale-calc-digest" },
					),
				];
			}),
			modelResponder(({ request }) => {
				const items = request.input;
				if (typeof items === "string") throw new Error("Missing structured history.");
				expect(
					JSON.stringify(
						items.find(
							(entry) =>
								entry.type === "function_call_result" && entry.callId === "stale-calc-digest",
						),
					),
				).toContain("current staged candidate and digest");
				return [
					functionCall(
						"scheme_stage",
						JSON.stringify({
							draft_binding: staleBinding,
							candidate_key: null,
							fields_json: JSON.stringify({ exit_detail: "stale" }),
						}),
						{ callId: "stale-stage-binding" },
					),
				];
			}),
			modelResponder(({ request }) => {
				const items = request.input;
				if (typeof items === "string") throw new Error("Missing structured history.");
				expect(
					JSON.stringify(
						items.find(
							(entry) =>
								entry.type === "function_call_result" && entry.callId === "stale-stage-binding",
						),
					),
				).toContain("older context");
				return calculate(first.local_key, first.analyses[0].conditions);
			}),
			modelResponder(({ request }) => includeResult(request.input, first, 10, true)),
			modelResponder(({ request }) => {
				readStage(request.input);
				return calculate(second.local_key, second.analyses[0].conditions);
			}),
			modelResponder(({ request }) => includeResult(request.input, second, 12)),
			modelResponder(({ request }) => {
				readStage(request.input);
				return call("scheme_apply", {
					draft_json: JSON.stringify({ draft_binding: draftBinding, staged_digest: staged }),
				});
			}),
			reply("已处理本轮请求。"),
		);
		const shown = output(record.history, "scheme_apply").presentation;
		const chosenIds: string[] = shown.candidate_refs.map(
			(row: { concept_scheme_id: string }) => row.concept_scheme_id,
		);
		expect(shown.design.candidate_eligibility.map((row: { status: string }) => row.status)).toEqual(
			["conditional", "conditional"],
		);
		expect(JSON.stringify(record.messages.at(-1))).toContain("可授权条件比较");
		const reviewRoot = join(root, "data", "design-review-distribution");
		for (const file of [
			"design-review/agents-sdk.mjs",
			"design-review/core.mjs",
			"design-review/review.mjs",
			"design-review/review-prompt.txt",
			"distribution/active-skills.json",
		])
			cpSync(join(dist, file), join(reviewRoot, file));
		record = await turn(
			owner,
			accept,
			call("scheme_review", { presentation_digest: shown.presentation_digest }),
		);
		const review = output(record.history, "scheme_review").pair;
		expect(record.designReviews?.map((attempt) => attempt.status)).toEqual(["interrupted"]);
		const authorization = "我授权候选1、2进入优选";
		record = await turn(
			owner,
			authorization,
			call("scheme_authorize_selection", {
				presentation_digest: shown.presentation_digest,
				candidate_ids: chosenIds,
			}),
			reply("Stale display."),
		);
		expect(toolError(record, "scheme_authorize_selection")).toContain(
			"Confirm the current displayed scheme set",
		);
		setSessionSandbox(owner, true);
		record = await turn(
			owner,
			"开始方案优选",
			call("selection_start"),
			reply("Authorization required."),
		);
		expect(toolError(record, "selection_start")).toContain("Authorize at least two");
		expect(existsSync(join(cwd, ".selection"))).toBe(false);
		setSessionSandbox(owner, false);
		await turn(
			owner,
			"请重新展示当前方案",
			call("scheme_status", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		allow = false;
		record = await turn(
			owner,
			`我授权候选 ${chosenIds[0]} 进入优选`,
			call("scheme_authorize_selection", {
				presentation_digest: shown.presentation_digest,
				candidate_ids: chosenIds,
			}),
			reply("Mismatch."),
		);
		expect(approvals.at(-1)).toBe("授权优选");
		expect(
			record.scheme?.state.kind === "presented" && record.scheme.state.selection,
		).toBeUndefined();
		allow = true;
		await turn(
			owner,
			"请重新展示当前方案",
			call("scheme_status", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		record = await turn(
			owner,
			`我授权候选 ${chosenIds[0]}、${chosenIds[0]} 进入优选`,
			call("scheme_authorize_selection", {
				presentation_digest: shown.presentation_digest,
				candidate_ids: [chosenIds[0], chosenIds[0]],
			}),
			reply("Duplicate."),
		);
		expect(toolError(record, "scheme_authorize_selection")).toContain(
			"Choose distinct eligible candidates",
		);
		await turn(
			owner,
			"请重新展示当前方案",
			call("scheme_status", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		record = await turn(
			owner,
			authorization,
			call("scheme_authorize_selection", {
				presentation_digest: shown.presentation_digest,
				candidate_ids: chosenIds,
			}),
			reply("Authorized."),
		);
		const selected = output(record.history, "scheme_authorize_selection").pair;
		expect(calls()).toContain("scheme_calculate");
		expect(calls()).toContain("scheme_decide");
		expect(selected.receipt.revision).toBe(review.receipt.revision + 1);
		record = await turn(
			owner,
			"请只说明当前方案进度。",
			call("scheme_status"),
			reply("Still interrupted."),
		);
		expect(output(record.history, "scheme_status")).toMatchObject({
			revision: selected.receipt.revision,
			independent_review: { status: "interrupted", report_available: false },
		});
		const submittedReport = formatDesignReviewReport(
			review.document,
			shown.check_report,
			submittedDocument(record.scheme),
		);
		const retryReview = new ScriptedModel([
			call("scheme_retry_review"),
			modelResponder(({ request }) => {
				expectFullReview(request, submittedReport);
				const item = Array.isArray(request.input) ? request.input[0] : undefined;
				if (item?.type !== "message" || typeof item.content !== "string")
					throw new Error("Missing review evidence");
				const evidence = JSON.parse(item.content).subject.evidence;
				const summary = JSON.parse(
					evidence.find((row: { id: string }) => row.id === "uncited-trials").text,
				);
				expect(summary).toMatchObject([
					{
						result_ref: uncited,
						engineering_check_status: "not_checked",
						conclusions: [{ value: 20, unit: "W" }],
					},
				]);
				expect(evidence.find((row: { id: string }) => row.id === uncited).text).toBeUndefined();
				return call("read_evidence", { id: uncited });
			}),
			modelResponder(({ request }) => {
				expect(JSON.stringify(request.input)).toContain("torque * omega");
				return call("submit_review", {
					status: "pass",
					summary: "Review verified across selection purpose switch.",
					findings: [],
				});
			}),
		]);
		configureAgentModelFactory(() => retryReview);
		await promptSession(owner, "请重试当前方案的独立评审");
		retryReview.assertComplete();
		const afterRetry = readSessionRecord(owner);
		const reviewOutcome = afterRetry?.designReviews?.at(-1);
		expect(reviewOutcome?.status).toBe("pass");
		if (!reviewOutcome?.receiptPath) throw new Error("Missing independent review receipt");
		const reviewDeliveryReceipt = JSON.parse(
			readFileSync(join(cwd, reviewOutcome.receiptPath), "utf8"),
		);
		expect(reviewDeliveryReceipt.schemeReceipt).toEqual(review.receipt);
		expect(reviewDeliveryReceipt.evidence.map((row: { id: string }) => row.id)).toEqual(
			expect.arrayContaining(["uncited-trials", uncited]),
		);
		expect(approvalCards.findLast((c) => c.title === "重试独立评审")?.message).toContain(
			`送审版本 ${review.receipt.revision}`,
		);
		record = await turn(
			owner,
			"请只说明当前方案进度。",
			call("scheme_status"),
			reply("Review passed."),
		);
		expect(output(record.history, "scheme_status").independent_review).toEqual({
			review_revision: review.receipt.revision,
			runner_available: true,
			status: "pass",
			report_available: true,
		});
		const generatorSkill = join(skills, "scheme-generation-workflow-host/SKILL.md");
		const generatorMetadata = readFileSync(generatorSkill, "utf8");
		writeFileSync(
			generatorSkill,
			generatorMetadata.replace('version: "6.2.0"', 'version: "3.2.0"'),
		);
		record = await turn(owner, exportRequest, call("scheme_export"), reply("Upgrade required."));
		expect(toolError(record, "scheme_export")).toContain("installed version 3.2.0; requires 6.2.0");
		expect(existsSync(join(cwd, "scheme-outputs"))).toBe(false);
		writeFileSync(generatorSkill, generatorMetadata);
		record = await turn(owner, exportRequest, call("scheme_export"), reply("Exported review."));
		const exported = output(record.history, "scheme_export");
		expect(exported).toMatchObject({
			export_kind: "data_export",
			revision: review.receipt.revision,
			confirmation_purpose: "review",
			independent_review: {
				review_revision: review.receipt.revision,
				status: "pass",
				report_available: true,
			},
		});
		expect(approvalCards.at(-1)?.message).toContain(`送审版本 ${review.receipt.revision}`);
		const file = exported.deliveries[0];
		expect(JSON.parse(readFileSync(join(cwd, file.path), "utf8"))).toEqual(review.document);

		setSessionSandbox(owner, true);
		const selectionTmp = realpathSync(tmpdir());
		const selectionDirs = () =>
			readdirSync(selectionTmp).filter((name) => name.startsWith("designrail-selection-"));
		saveProjects([
			{
				id: "project",
				name: "Scheme",
				slug: "scheme",
				path: cwd,
				lastOpened: 1,
				resourceTrust: "untrusted",
			},
		]);
		const beforeUntrustedDirs = new Set(selectionDirs());
		await turn(
			owner,
			"检查未信任工作树的 Sandbox 工具",
			modelResponder(({ request }) => {
				expect(request.tools.some(({ name }) => name.startsWith("selection_"))).toBe(false);
				expect(request.systemInstructions).not.toContain("selection_start");
				expect(selectionDirs().filter((name) => !beforeUntrustedDirs.has(name))).toEqual([]);
				return reply("Untrusted.");
			}),
		);
		saveProjects([
			{
				id: "project",
				name: "Scheme",
				slug: "scheme",
				path: cwd,
				lastOpened: 1,
				resourceTrust: "granted",
			},
		]);
		const loss = join(root, "data/design-mcp/loss");
		const selectionSkill = join(skills, "scheme-selection-workflow-host/SKILL.md");
		const selectionMetadata = readFileSync(selectionSkill, "utf8");
		writeFileSync(
			selectionSkill,
			selectionMetadata.replace('version: "1.3.0"', 'version: "1.0.2"'),
		);
		record = await turn(owner, "开始方案优选", call("selection_start"), reply("Upgrade required."));
		expect(toolError(record, "selection_start")).toContain(
			"installed version 1.0.2; requires 1.3.0",
		);
		expect(record.selection).toBeUndefined();
		writeFileSync(selectionSkill, selectionMetadata);
		const siblingFile = join(
			skills,
			"freeze-evaluation-policy/scripts/freeze_evaluation_policy.py",
		);
		const siblingBackup = `${siblingFile}.bak`;
		renameSync(siblingFile, siblingBackup);
		try {
			record = await turn(
				owner,
				"开始方案优选",
				call("selection_start"),
				reply("Missing sibling."),
			);
			expect(toolError(record, "selection_start")).toContain(
				"missing trusted freeze-evaluation-policy/scripts/freeze_evaluation_policy.py",
			);
			expect(record.selection).toBeUndefined();
		} finally {
			renameSync(siblingBackup, siblingFile);
		}
		const server = join(root, "data/design-mcp/server.py");
		const guarded = readFileSync(server, "utf8");
		const listing = "return list(operations.tools.values())";
		expect(guarded).toContain(listing);
		writeFileSync(
			server,
			guarded.replace(
				listing,
				`operations.tools["selection_start"].inputSchema["properties"].pop("expected_input_digest")
        ${listing}`,
			),
		);
		try {
			record = await turn(
				owner,
				"开始方案优选",
				call("selection_start"),
				reply("Upgrade required."),
			);
			expect(toolError(record, "selection_start")).toContain("guarded selection startup");
			expect(record.selection).toBeUndefined();
			expect(calls()).not.toContain("selection_start");
			expect(existsSync(join(cwd, ".selection"))).toBe(false);
		} finally {
			writeFileSync(server, guarded);
		}
		writeFileSync(loss, "reject");
		record = await turn(
			owner,
			"开始方案优选",
			call("selection_start"),
			reply("Candidate intake refused."),
		);
		expect(output(record.history, "selection_start").detail.code).toBe("insufficient_candidates");
		expect(record.selection).toBeUndefined();
		expect(existsSync(join(cwd, ".selection"))).toBe(false);
		writeFileSync(loss, "before");
		record = await turn(
			owner,
			"开始方案优选",
			call("selection_start"),
			reply("Start not committed."),
		);
		expect(record.selection?.kind).toBe("starting");
		const reserved = record.selection?.startIntent;
		if (!reserved) throw new Error("Missing reserved selection start");
		expect(calls().filter((name) => name === "selection_start")).toHaveLength(2);
		expect(existsSync(join(cwd, ".selection"))).toBe(false);
		writeFileSync(loss, "after");
		record = await turn(
			owner,
			"开始方案优选",
			call("selection_start"),
			reply("Start result was lost."),
		);
		expect(record.selection?.kind).toBe("starting");
		const intent = record.selection?.startIntent;
		if (!intent) throw new Error("Missing persisted start intent");
		const stateDir = join(cwd, ".selection", intent.sid);
		const pointer = join(stateDir, "current.json");
		const before = readFileSync(pointer);
		expect(calls().filter((name) => name === "selection_start")).toHaveLength(3);
		expect(intent).toEqual(reserved);
		await settleSessionsForShutdown();
		disposeAllSessions();
		expect(await ensureSessionAttached(owner, "worktree", cwd)).toBe(true);
		expect(await ensureSessionAttached(foreign, "worktree", cwd)).toBe(true);
		expect(readSessionRecord(owner)?.selection?.startIntent).toEqual(intent);
		expect(intent).toMatchObject({ designTaskId: record.scheme?.designTaskId });
		writeFileSync(loss, "");
		record = await turn(owner, "继续", call("selection_start"), reply("Policy draft available."));
		expect(record.selection).toMatchObject({ kind: "active", startIntent: intent });
		expect(readFileSync(pointer)).toEqual(before);
		const starts = readFileSync(join(root, "data/design-mcp/starts"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect([3, 4]).toContain(starts.length);
		for (const startCall of starts.slice(1))
			expect(startCall).toEqual([
				[
					"design_task_id",
					"expected_input_digest",
					"message_text",
					"reserved_session_id",
					"start_key",
				],
				record.scheme?.designTaskId,
				documentFingerprint(["开始方案优选", baseline.receipt, selected.receipt]),
				starts[1][3],
			]);
		const state = JSON.parse(readFileSync(join(cwd, JSON.parse(before.toString()).path), "utf8"));
		expect(state.messages[0]).toBe("开始方案优选");
		const modelWork = output(record.history, "selection_start");
		const criterion = (key: string, unit: string, direction: string) => ({
			criterion_id: key,
			name: key,
			direction,
			measurement_kind: "quantitative",
			unit_or_scale: unit,
			measurement_rule: {
				rule_id: `rule-${key}`,
				method: "direct",
				source_semantic_key: key === "power" ? "B-power" : key,
				allowed_source_classes: [key === "power" ? "candidate_estimate" : "candidate_parameter"],
				output_unit_or_scale: unit,
			},
			basis_locators: ["/task/design_goal"],
		});
		const policyDraft = {
			draft_binding: modelWork.draft_binding,
			policy: {
				criterion_order: ["power", "mass"],
				criteria: [criterion("power", "W", "cost"), criterion("mass", "kg", "cost")],
				policy: {
					missing_value_policy: "reject",
					recommendation_count: 1,
					max_consistency_ratio: 0.1,
					reciprocal_tolerance: 0.000001,
				},
				proposed_comparisons: [
					{
						left_criterion_id: "power",
						right_criterion_id: "mass",
						value: 1 / 3,
						rationale: "合成偏好",
					},
				],
			},
		};
		const internalDrafts = join(stateDir, "drafts");
		mkdirSync(internalDrafts, { recursive: true });
		writeFileSync(
			join(internalDrafts, `${modelWork.draft_binding.slice(7, 39)}.json`),
			JSON.stringify(policyDraft),
		);
		const beforeStatus = projectSnapshot();
		const callCount = calls().length;
		await turn(
			owner,
			"查询优选状态",
			call("selection_status", { redisplay: false }),
			reply("Draft phase."),
		);
		expect(readFileSync(pointer)).toEqual(before);

		expect(projectSnapshot()).toEqual(beforeStatus);
		expect(calls().slice(callCount)).toContain("selection_status");
		const projects = loadProjects();
		writeFileSync(loss, "revoke");
		const held = join(root, "data/design-mcp/held");
		configureAgentModelFactory(
			() => new ScriptedModel([call("selection_status", { redisplay: false })]),
		);
		const reading = promptSession(owner, "查询优选状态");
		try {
			const until = Date.now() + 5000;
			while (!existsSync(held) && Date.now() < until) await Bun.sleep(20);
			const pid = Number(readFileSync(held, "utf8"));
			saveProjects(
				projects.map((project) => ({ ...project, resourceTrust: "untrusted" as const })),
			);
			await revokeProjectSelection("project");
			expect(() => process.kill(pid, 0)).toThrow();
			await reading;
			expect(readSessionRecord(owner)?.state.completion?.outcome).toBe("cancelled");
			expect(existsSync(join(root, "data/design-mcp/late"))).toBe(false);
			expect(projectSnapshot()).toEqual(beforeStatus);
		} finally {
			await reading.catch(() => {});
			saveProjects(projects);
			writeFileSync(loss, "");
		}

		let stopped: Promise<void> | undefined;
		setSessionPublisher((envelope) => {
			const event = envelope.event;
			if (
				!stopped &&
				envelope.sessionId === owner &&
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				JSON.stringify(event.message.content).includes("### 方案优选政策")
			)
				stopped = abortSession(owner);
		});
		const policyModel = new ScriptedModel([
			call("selection_apply", { draft_json: JSON.stringify(policyDraft) }),
			reply("已提交评价政策。"),
		]);
		configureAgentModelFactory(() => policyModel);
		try {
			await promptSession(owner, "提交评价政策");
			await stopped;
		} finally {
			setSessionPublisher(() => {});
		}
		const interrupted = readSessionRecord(owner);
		expect(stopped).toBeDefined();
		expect(interrupted?.state.completion?.outcome).toBe("cancelled");
		expect(
			interrupted?.selection?.kind === "active" && interrupted.selection.displayed,
		).toBeUndefined();
		record = await turn(
			owner,
			"请重新展示当前评价政策",
			call("selection_status", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		const policy = output(record.history, "selection_status").presentation;
		expect(record.selection).toMatchObject({
			displayed: {
				kind: "policy",
				digest: policy.presentation_digest,
				messageId: record.messages.at(-1)?.id,
			},
		});
		setSessionSandbox(foreign, true);
		const policyDecision = () =>
			call("selection_decide", {
				purpose: "policy",
				presentation_digest: policy.presentation_digest,
				rank: null,
			});
		await turn(
			foreign,
			"我确认当前评价政策",
			modelResponder(({ request }) => {
				expect(request.tools.some((t) => t.name === "selection_decide")).toBe(false);
				return reply("No access.");
			}),
		);
		allow = false;
		record = await turn(owner, "请说明这个政策", policyDecision(), reply("Awaiting confirmation."));
		expect(approvals.at(-1)).toBe("确认评价政策");
		expect(record.selection?.kind === "active" && record.selection.displayed?.digest).toBe(
			policy.presentation_digest,
		);
		allow = true;
		record = await turn(
			owner,
			"我确认当前评价政策",
			policyDecision(),
			reply("The display is stale."),
		);
		expect(toolError(record, "selection_decide")).toContain("current published");
		record = await turn(
			owner,
			"请修订当前评价政策：提高转矩权重。",
			call("selection_revise"),
			reply("Revising policy."),
		);
		const revisedDraft = output(record.history, "selection_revise");
		expect(revisedDraft.phase).toBe("policy_drafting");
		expect(revisedDraft.draft_binding).not.toBe(modelWork.draft_binding);
		expect(record.selection?.kind === "active" && record.selection.displayed).toBeUndefined();
		record = await turn(
			owner,
			"我确认当前评价政策",
			policyDecision(),
			reply("Old policy invalidated."),
		);
		expect(toolError(record, "selection_decide")).toContain("current published");
		const revisedPolicyDraft = {
			...policyDraft,
			draft_binding: revisedDraft.draft_binding,
		};
		record = await turn(
			owner,
			"提交修订后的评价政策",
			call("selection_apply", { draft_json: JSON.stringify(revisedPolicyDraft) }),
			reply("已处理本轮请求。"),
		);
		const revisedPolicy = output(record.history, "selection_apply").presentation;
		record = await turn(
			owner,
			"我确认当前评价政策",
			call("selection_decide", {
				purpose: "policy",
				presentation_digest: revisedPolicy.presentation_digest,
				rank: null,
			}),
			reply("已处理本轮请求。"),
		);
		expect(calls().filter((name) => name === "selection_decide")).toHaveLength(1);
		const recommendation = output(record.history, "selection_decide").presentation;
		expect(recommendation.ranking).toHaveLength(2);
		expect(recommendation.selection_scope).toBe("conditional");
		expect(recommendation.risks.length).toBeGreaterThan(0);
		expect(JSON.stringify(record.messages.at(-1))).toContain("不可正式分解");
		expect(record.selection).toMatchObject({
			displayed: { kind: "recommendation", digest: recommendation.presentation_digest },
		});
		const evaluated = JSON.parse(
			readFileSync(join(cwd, JSON.parse(readFileSync(pointer, "utf8")).path), "utf8"),
		);
		expect(evaluated.selection).toBeNull();
		const evaluationRequest = readFileSync(join(cwd, evaluated.evaluation_request.path));
		const cli = Bun.spawnSync(
			[
				selectionSupervisorPython(),
				"-B",
				join(skills, "evaluate-design-alternatives/scripts/evaluation_domain_guard.py"),
				join(cwd, evaluated.evaluation_request.path),
			],
			{ cwd },
		);
		expect(cli.exitCode).toBe(0);
		expect(JSON.parse(cli.stdout.toString()).artifact.ranking).toEqual(recommendation.ranking);
		expect(readFileSync(join(cwd, evaluated.evaluation_request.path))).toEqual(evaluationRequest);
		const chosen = recommendation.ranking[1].alternative_id;
		expect(JSON.stringify(record.messages.at(-1))).not.toContain(chosen);
		record = await turn(
			owner,
			"我选择候选 2",
			call("selection_decide", {
				purpose: "selection",
				presentation_digest: recommendation.presentation_digest,
				rank: 2,
			}),
			reply("Final choice committed."),
		);
		expect(output(record.history, "selection_decide")).toMatchObject({
			selection_gate: "conditional",
			selection_scope: "conditional",
			risks: recommendation.risks,
			independent_review: { review_revision: review.receipt.revision, status: "pass" },
		});
		expect(output(record.history, "selection_decide").selection).toMatchObject({
			document: {
				authority: "user",
				candidate_ref: { concept_scheme_id: chosen },
				message_text: "我选择候选 2",
			},
			receipt: { artifact_type: "design_selection", committed: true },
		});
		setSessionSandbox(owner, false);
		record = await turn(
			owner,
			"请修订当前方案：调整名称。",
			call("scheme_revise"),
			reply("Revision opened."),
		);
		expect(record.scheme?.designTaskId).toBe(intent.designTaskId);
		expect(calls().filter((name) => name === "selection_decide")).toHaveLength(2);
		expect(calls()).not.toContain("selection_resume");
		expect(calls()).toEqual(
			expect.arrayContaining(["selection_read_view", "selection_apply", "selection_revise"]),
		);
		expect(record.scheme?.state.kind).toBe("draft");
		expect(record.selection).toBeUndefined();
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"ordinary Sandbox chats without selection skills and untrusted worktrees do not admit selection tools",
	async () => {
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		setSessionSandbox(sessionId, true);
		await turn(
			sessionId,
			"检查普通 Sandbox 聊天工具集合",
			modelResponder(({ request }) => {
				expect(request.tools.some(({ name }) => name.startsWith("selection_"))).toBe(false);
				expect(request.systemInstructions).not.toContain("selection_start");
				return reply("No selection tools.");
			}),
		);
		const skillDir = join(root, "data", "skills", "scheme-selection-workflow-host");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			[
				"---",
				"name: scheme-selection-workflow-host",
				"description: Scheme selection host",
				"metadata:",
				'  version: "1.3.0"',
				"---",
				"",
				"# Selection host",
			].join("\n"),
		);
		saveProjects([
			{
				id: "project",
				name: "Scheme",
				slug: "scheme",
				path: cwd,
				lastOpened: 1,
				resourceTrust: "untrusted",
			},
		]);
		await turn(
			sessionId,
			"检查未信任工作树工具集合",
			modelResponder(({ request }) => {
				expect(request.tools.some(({ name }) => name.startsWith("selection_"))).toBe(false);
				expect(request.systemInstructions).not.toContain("selection_start");
				return reply("Untrusted worktree blocked.");
			}),
		);
		saveProjects([
			{
				id: "project",
				name: "Scheme",
				slug: "scheme",
				path: cwd,
				lastOpened: 1,
				resourceTrust: "granted",
			},
		]);
		await turn(
			sessionId,
			"检查已信任工作树且已安装优选技能的工具集合",
			modelResponder(({ request }) => {
				expect(request.tools.some(({ name }) => name === "selection_start")).toBe(true);
				expect(request.systemInstructions).toContain("selection_start");
				return reply("Selection tools admitted.");
			}),
		);
	},
	30_000,
);

test.skipIf(!dist || process.platform === "win32")(
	"an unverified estimate above the limit remains conditional",
	async () => {
		if (!dist) throw new Error("Missing staged design-agent distribution");
		const skills = installEngineeringSkills(
			"scheme-selection-workflow-host",
			"freeze-evaluation-policy",
			"evaluate-design-alternatives",
			"decompose-solution-structure",
		);

		const { sessionId: owner } = await createSession({ cwd, workspaceId: "worktree" });
		const power = "稳态输出机械功率不超过 15 W";
		let record = await proposeRequirements(owner, "设计一种旋转驱动机构", power, 15, "W", power);
		record = await turn(
			owner,
			"我确认当前展示的需求。",
			call("requirements_decide", {
				presentation_id: record.requirements?.displayed?.presentationId,
				decision: "confirm",
			}),
			reply("Confirmed baseline."),
		);
		const baseline = output(record.history, "requirements_decide").pair;
		const ids = Object.fromEntries(
			baseline.document.requirements.map(
				(row: { definition: { content_role: string }; requirement_id: string }) => [
					row.definition.content_role,
					row.requirement_id,
				],
			),
		);
		const fixture = Bun.spawnSync([
			selectionSupervisorPython(),
			"-B",
			"-c",
			"import json,sys; sys.path.insert(0,sys.argv[1]); from test_handoff import _design; print(json.dumps(_design(json.loads(sys.argv[2]))))",
			join(skills, "scheme-selection-workflow-host/scripts"),
			JSON.stringify(ids),
		]);
		if (fixture.exitCode !== 0) throw new Error(fixture.stderr.toString());
		const { candidates, ...shared } = JSON.parse(fixture.stdout.toString());
		shared.exit_reason = "completed";
		shared.exit_detail = "比较两项功率估算";
		const [first, second] = candidates;
		// Raise candidate 2 torque to 5 N·m (5 * 12 = 60 W > 15 W limit).
		second.key_parameters[0].value = 5;
		shared.comparisons = [
			{
				comparison_id: "power-comparison",
				candidate_key: first.local_key,
				reference_candidate_key: second.local_key,
				target_ref: "B-power",
				conditions: first.analyses[0].conditions,
				judgment: "better",
				candidate_analysis_refs: ["A-power"],
				reference_analysis_refs: ["A-power"],
				rationale: "同工况下直接驱动的估算功率更低",
				actions: [
					{
						action: "retain",
						target_refs: [first.local_key],
						reason: "比较支持保留",
						next_action: "进入用户审阅",
					},
				],
			},
		];
		let draftBinding = "";
		let staged = "";
		const stage = (candidateKey: string | null, fields: Record<string, unknown>) =>
			call("scheme_stage", {
				draft_binding: draftBinding,
				candidate_key: candidateKey,
				fields_json: JSON.stringify(fields),
			});
		const readStage = (items: string | AgentInputItem[]) => {
			const value = output(items, "scheme_stage");
			expect(value.ok).toBe(true);
			staged = value.staged.digest;
		};
		const calculate = (key: string, condition: unknown) =>
			call("scheme_calculate", {
				draft_binding: draftBinding,
				request_json: JSON.stringify({
					candidate_key: key,
					staged_digest: staged,
					expression: "torque * omega",
					variables: {
						torque: { source_ref: "candidate", source_pointer: "/key_parameters/0", unit: "N·m" },
						omega: { source_ref: "candidate", source_pointer: "/key_parameters/1", unit: "rad/s" },
					},
					conditions: condition,
					output_unit: "W",
					applicability: "稳态匀速转动功率恒等式",
					purpose: "核对功率硬约束",
				}),
			});
		const applyCalc = (
			items: string | AgentInputItem[],
			candidate: typeof first,
			watts: number,
			status: "satisfied" | "not_satisfied",
		) => {
			const value = output(items, "scheme_calculate");
			expect(value).toMatchObject({
				ok: true,
				result: { conclusions: [{ value: watts, unit: "W" }] },
			});
			draftBinding = value.draft_binding;
			staged = value.staged.digest;
			const analysis = candidate.analyses[0];
			Object.assign(analysis, { result_kind: "quantitative", result: `${watts} W`, value: watts });
			Object.assign(analysis.evidence[0], {
				evidence_type: "analytical_calculation",
				supports: "behavior_result",
				method: "P = T·ω",
				verification_ref: value.result_ref,
				source_refs: [`${value.result_ref}#/conclusions/0`],
			});
			return stage(candidate.local_key, {
				analyses: candidate.analyses,
				requirement_checks: candidate.requirement_checks.map((check: Record<string, unknown>) => ({
					...check,
					status,
					rationale: status === "satisfied" ? "10 W 低于 15 W 限值" : "60 W 超过 15 W 限值",
				})),
			});
		};
		record = await turn(
			owner,
			"按已确认的需求生成2个概念方案",
			call("scheme_start", { candidate_count: 2 }),
			modelResponder(({ request }) => {
				draftBinding = output(request.input, "scheme_start").draft_binding;
				return stage(null, shared);
			}),
			modelResponder(({ request }) => {
				readStage(request.input);
				return stage(first.local_key, first);
			}),
			modelResponder(({ request }) => {
				readStage(request.input);
				return stage(second.local_key, second);
			}),
			modelResponder(({ request }) => {
				readStage(request.input);
				return calculate(first.local_key, first.analyses[0].conditions);
			}),
			modelResponder(({ request }) => applyCalc(request.input, first, 10, "satisfied")),
			modelResponder(({ request }) => {
				readStage(request.input);
				return calculate(second.local_key, second.analyses[0].conditions);
			}),
			modelResponder(({ request }) => applyCalc(request.input, second, 60, "not_satisfied")),
			modelResponder(({ request }) => {
				readStage(request.input);
				return call("scheme_apply", {
					draft_json: JSON.stringify({ draft_binding: draftBinding, staged_digest: staged }),
				});
			}),
			reply("已处理本轮请求。"),
		);
		const shown = output(record.history, "scheme_apply").presentation;
		expect(shown.design.candidate_eligibility.map((row: { status: string }) => row.status)).toEqual(
			["conditional", "conditional"],
		);
		expect(shown.design.candidate_eligibility[1].reasons.length).toBeGreaterThan(0);
		const displayed = JSON.stringify(record.messages.at(-1));
		expect(displayed).toContain("10 W · 数值满足限值 · 估算，未工程校核");
		expect(displayed).toContain("60 W · 数值未满足限值 · 估算，未工程校核");
		const candidateIds: string[] = shown.candidate_refs.map(
			(row: { concept_scheme_id: string }) => row.concept_scheme_id,
		);
		record = await turn(
			owner,
			`我授权候选 ${candidateIds.join("、")} 进入优选`,
			call("scheme_authorize_selection", {
				presentation_digest: shown.presentation_digest,
				candidate_ids: candidateIds,
			}),
			reply("Conditional comparison authorized."),
		);
		expect(
			output(record.history, "scheme_authorize_selection").pair.document.authorized_candidate_refs,
		).toHaveLength(2);
		setSessionSandbox(owner, true);
		const active = await turn(
			owner,
			"开始优选",
			call("selection_start"),
			reply("Selection started."),
		);
		expect(active.selection?.kind).toBe("active");
		setSessionSandbox(owner, false);
		const submit = () =>
			turn(
				owner,
				accept,
				call("scheme_review", { presentation_digest: shown.presentation_digest }),
				reply("Review requested."),
			);
		const showAgain = () =>
			turn(owner, "重新展示方案", call("scheme_status", { redisplay: true }), reply("Shown."));
		await showAgain();
		denyTitle = "提交审阅";
		const declined = await submit();
		expect(approvalCards.at(-1)?.message).toContain("原优选授权失效");
		expect(approvalCards.at(-1)?.message).toContain("本次仅提交审阅");
		expect(declined.selection).toEqual(active.selection);
		denyTitle = undefined;
		await showAgain();
		const reviewed = await submit();
		expect(reviewed.selection).toBeUndefined();
		const state = output((await showAgain()).history, "scheme_status");
		expect(state.selection_receipt).toBeUndefined();
		expect(state.independent_review).toMatchObject({
			runner_available: false,
			review_revision: state.receipt.revision,
			status: "not_started",
		});
	},
	45_000,
);

function installExploration() {
	if (!mcpDist) throw new Error("Missing distribution");
	installEngineeringSkills();
	const examples = join(mcpDist, "design-mcp/examples");
	const preview = JSON.parse(readFileSync(join(examples, "preview.json"), "utf8"));
	delete preview.prompt;
	const draft = JSON.parse(readFileSync(join(examples, "bench-draft.json"), "utf8"));
	draft.candidates = draft.candidates.slice(1);
	Object.assign(draft.functions[0], { role: "proposed", source_requirement_ids: [] });
	Object.assign(draft.expected_behaviors[0], { role: "intermediate", source_requirement_ids: [] });
	draft.direct_constraints = [];
	draft.candidates[0].requirement_checks = [];
	const calls = traceEngineeringCalls();
	return { preview, draft, calls };
}

test.skipIf(!mcpDist)(
	"real exploration requires approval for exact task identity across chats and rejects stale previews",
	async () => {
		const { preview, draft, calls } = installExploration();
		const chat = async () => (await createSession({ cwd, workspaceId: "worktree" })).sessionId;
		const first = await chat();
		const other = await chat();
		const show = (id: string, value: unknown) =>
			turn(id, "比较两个方向", call("scheme_preview", { preview: value }), reply("请核对。"));
		const firstView = await show(first, preview);
		const design_task_id = firstView.exploration?.designTaskId;
		expect(design_task_id).toBeTruthy();
		const resume = () => call("scheme_task_resume", { design_task_id, redisplay: false });
		const restored = await turn(other, `恢复任务：${preview.title}`, resume(), reply("请核对。"));
		expect(restored.exploration?.designTaskId).toBe(design_task_id);
		await show(other, { ...preview, title: `${preview.title}（更新）` });
		const stale = await turn(
			first,
			"把第二个方向保存下来",
			call("scheme_save_direction", { select_index: 2, draft_json: JSON.stringify(draft) }),
			reply("请重新展示。"),
		);
		expect(toolError(stale, "scheme_save_direction")).toContain("重新展示");
		expect(toolError(stale, "scheme_save_direction")).toContain("current_task_version");
		expect(existsSync(join(cwd, ".generation"))).toBe(false);
		await show(await chat(), preview);
		const fresh = await chat();
		const list = await turn(fresh, "列出设计任务", call("scheme_tasks"), reply("已列出。"));
		expect(output(list.history, "scheme_tasks").tasks).toHaveLength(2);
		const before = calls().length;
		allow = false;
		const ambiguous = await turn(fresh, `恢复任务：${preview.title}`, resume(), reply("请澄清。"));
		expect(ambiguous.exploration).toBeUndefined();
		expect(calls().slice(before)).not.toContain("scheme_task_resume");
		expect(approvals.at(-1)).toBe("恢复设计任务");
		allow = true;
		const chosen = await turn(fresh, "Resume the selected task", resume(), reply("Restored."));
		expect(chosen.exploration?.designTaskId).toBe(design_task_id);
		const count = approvals.length;
		await turn(fresh, "Inspect", call("scheme_task_resume", {}), reply("Inspected."));
		expect(approvals).toHaveLength(count);
	},
	30000,
);

for (const phase of ["before", "after"]) {
	test.skipIf(!mcpDist)(
		`real exploration recovers from MCP disconnect ${phase} saving without replay`,
		async () => {
			const { preview, draft, calls } = installExploration();
			const owner = (await createSession({ cwd, workspaceId: "worktree" })).sessionId;
			const previewed = await turn(
				owner,
				"比较两个方向",
				call("scheme_preview", { preview }),
				reply("请核对。"),
			);
			expect(calls()).toContain("scheme_preview");
			const loss = join(root, "data/design-mcp/loss");
			writeFileSync(loss, phase);
			const choose = () =>
				turn(
					owner,
					"把第二个方向保存下来",
					call("scheme_save_direction", { select_index: 2, draft_json: JSON.stringify(draft) }),
					reply("核对状态。"),
				);
			const interrupted = await choose();
			expect(toolError(interrupted, "scheme_save_direction")).toBeTruthy();
			rmSync(loss);
			const recover = () =>
				turn(
					owner,
					"重新展示当前预览",
					call("scheme_task_resume", { redisplay: true }),
					reply("请核对。"),
				);
			const status = await recover();
			expect(status.exploration?.designTaskId).toBe(previewed.exploration?.designTaskId);
			expect(output(status.history, "scheme_task_resume").operation_records).toHaveLength(
				phase === "before" ? 0 : 1,
			);
			expect(calls().filter((n) => n === "scheme_save_direction")).toHaveLength(1);
			if (phase === "before") await choose();
			const settled = await recover();
			const result = output(settled.history, "scheme_task_resume");
			expect(result.operation_records).toHaveLength(1);
			expect(
				result.preview_decision.saved_directions.map(
					(d: { select_index: number }) => d.select_index,
				),
			).toEqual([2]);
			expect(settled.exploration?.revision).toBe(1);
			expect(calls().filter((n) => n === "scheme_save_direction")).toHaveLength(
				phase === "before" ? 2 : 1,
			);
		},
		30000,
	);
}

test.skipIf(!mcpDist)(
	"real exploration restores a paged direction draft without exposing the storage path",
	async () => {
		const { preview, calls } = installExploration();
		const owner = (await createSession({ cwd, workspaceId: "worktree" })).sessionId;
		await turn(owner, "比较两个方向", call("scheme_preview", { preview }), reply("请核对。"));
		const limitations = Array.from({ length: 10 }, (_, i) => String(i) + "x".repeat(10500));
		const saved = await turn(
			owner,
			"暂存第二项及边界",
			call("scheme_save_direction", {
				select_index: 2,
				draft_json: JSON.stringify({ candidates: [{ limitations }] }),
			}),
			reply("已暂存。"),
		);
		const row = output(saved.history, "scheme_save_direction").staged_directions[0];
		expect(row.draft_ref).toBeUndefined();
		expect(row.draft).toBeUndefined();
		const restored = await turn(
			owner,
			"查看暂存内容",
			call("scheme_task_resume", {}),
			reply("已读取。"),
		);
		const result = output(restored.history, "scheme_task_resume").staged_directions[0];
		expect(result.draft_ref).toBeUndefined();
		expect(result.draft.candidates[0].limitations).toEqual(limitations);
		expect(calls().filter((n) => n === "scheme_read_view").length).toBeGreaterThan(1);
	},
	30000,
);

test.skipIf(!mcpDist)(
	"real exploration binds the settled preview, saves only the selected direction and restores it",
	async () => {
		const { preview, draft, calls } = installExploration();
		const owner = (await createSession({ cwd, workspaceId: "worktree" })).sessionId;
		const markdown = process.env.DESIGNRAIL_PREVIEW_MARKDOWN
			? readFileSync(process.env.DESIGNRAIL_PREVIEW_MARKDOWN, "utf8")
			: "## 需求记录（本轮共 9 条，均待确认）";
		const invalid = await turn(
			owner,
			"设计一台渣浆搅拌罐",
			call("scheme_preview", { preview: markdown }),
			reply("请核对预览。"),
		);
		expect(toolError(invalid, "scheme_preview")).toContain("directions");
		expect(toolError(invalid, "scheme_preview")).toContain("preview → object");
		const injected = await turn(
			owner,
			"比较两项",
			call("scheme_preview", { preview: { ...preview, rendered_summary: "1. 皮带传动" } }),
			reply("请改用结构化方向。"),
		);
		expect(injected.exploration).toBeUndefined();
		expect(toolError(injected, "scheme_preview")).toContain("rendered_summary");
		const missingTitle = await turn(
			owner,
			"设计一台渣浆搅拌罐",
			call("scheme_preview", { preview: { ...preview, title: undefined } }),
			reply("请补充预览标题。"),
		);
		expect(toolError(missingTitle, "scheme_preview")).toContain("preview.title");
		expect(missingTitle.exploration).toBeUndefined();
		expect(invalid.exploration).toBeUndefined();
		expect(existsSync(join(cwd, ".design-tasks"))).toBe(false);
		const previewed = await turn(
			owner,
			"设计一台渣浆搅拌罐",
			call("scheme_preview", { preview }),
			call("scheme_preview", { preview }),
			reply("已处理本轮请求。"),
		);
		expect(output(previewed.history, "scheme_preview").version).toBe(1);
		expect(previewed.exploration?.messageId).toBe(previewed.messages.at(-1)?.id);
		expect(existsSync(join(cwd, ".generation"))).toBe(false);
		const inspection = await turn(
			owner,
			"请列出方案采用的假设",
			call("scheme_task_resume", {}),
			reply("已核对假设。"),
		);
		expect(output(inspection.history, "scheme_task_resume").design_task_id).toBe(
			previewed.exploration?.designTaskId,
		);
		expect(inspection.exploration?.messageId).toBe(previewed.exploration?.messageId);
		await turn(
			owner,
			"重新展示当前预览",
			call("scheme_task_resume", { redisplay: true }),
			reply("请核对。"),
		);
		allow = false;
		const declined = await turn(
			owner,
			"我倾向于第二项，考虑保存第二项。",
			call("scheme_save_direction", { select_index: 2, draft_json: JSON.stringify(draft) }),
			reply("未保存。"),
		);
		expect(approvals).toEqual(["保存探索方向"]);
		expect(declined.exploration?.version).toBe(previewed.exploration?.version);
		expect(existsSync(join(cwd, ".generation"))).toBe(false);
		allow = true;
		const redisplayed = await turn(
			owner,
			"重新展示当前预览",
			call("scheme_task_resume", { redisplay: true }),
			reply("请核对当前预览。"),
		);
		const override = await turn(
			owner,
			"保存方向",
			call("scheme_save_direction", {
				select_index: 2,
				draft_json: JSON.stringify({
					candidates: [{ local_key: "belt", name: "皮带", operating_principle: "皮带传动" }],
				}),
			}),
			reply("请核对。"),
		);
		expect(toolError(override, "scheme_save_direction")).toContain("direction_mismatch");
		expect(toolError(override, "scheme_save_direction")).toContain("operating_principle");
		expect(override.exploration?.version).toBe(redisplayed.exploration?.version);
		expect(calls()).toContain("scheme_save_direction");
		await turn(
			owner,
			"重新展示",
			call("scheme_task_resume", { redisplay: true }),
			reply("请核对。"),
		);
		const partial = await turn(
			owner,
			"保存第二项",
			call("scheme_save_direction", { select_index: 2 }),
			reply("已暂存。"),
		);
		const partialResult = output(partial.history, "scheme_save_direction");
		expect(partialResult).toMatchObject({ saved: true, staged: true });
		expect(partialResult.concept_scheme_id).toBeUndefined();
		expect(partial.exploration).toMatchObject({ revision: 0, hasStaged: true });
		expect(partial.scheme).toBeUndefined();
		expect(JSON.stringify(partial.messages.at(-1))).toContain("待补全");
		await settleSessionsForShutdown();
		disposeAllSessions();
		expect(await ensureSessionAttached(owner, "worktree", cwd)).toBe(true);
		const opened = await turn(
			owner,
			"重新展示当前预览",
			modelResponder(({ request }) => {
				expect(request.tools.some((t) => ["scheme_start", "scheme_revise"].includes(t.name))).toBe(
					false,
				);
				return call("scheme_task_resume", { redisplay: true });
			}),
			reply("已重新展示。"),
		);
		expect(output(opened.history, "scheme_task_resume").staged_directions[0]).toMatchObject({
			select_index: 2,
			title: preview.directions[1].title,
		});
		expect(JSON.stringify(opened.messages.at(-1))).toContain("待补全");
		allow = false;
		const declinedRelease = await turn(
			owner,
			"拒绝当前预览",
			call("scheme_reject_decision"),
			reply("保持原样。"),
		);
		expect(approvals.at(-1)).toBe("拒绝预览");
		expect(declinedRelease.exploration).toEqual(opened.exploration);
		expect(calls()).not.toContain("scheme_reject_decision");
		allow = true;
		await turn(
			owner,
			"重新展示",
			call("scheme_task_resume", { redisplay: true }),
			reply("请核对。"),
		);
		const saved = await turn(
			owner,
			"补全第二项",
			call("scheme_draft_contract"),
			modelResponder(({ request }) => {
				expect(output(request.input, "scheme_draft_contract").mode).toBe("exploratory");
				expect(output(request.input, "scheme_draft_contract").field_contract.required).toContain(
					"candidates",
				);
				return call("scheme_save_direction", {
					select_index: 2,
					draft_json: "## 不完整的草案 dt-0011223344556677",
				});
			}),
			modelResponder(({ request }) => {
				const feedback = JSON.stringify(request.input.at(-1));
				expect(feedback).toContain("invalid_draft");
				expect(feedback).not.toContain("dt-");
				return call("scheme_save_direction", {
					select_index: 2,
					draft_json: JSON.stringify(draft),
				});
			}),
			reply("已保存探索方案。"),
		);
		expect(saved.exploration?.revision).toBe(1);
		expect(saved.scheme).toBeUndefined();
		expect(output(saved.history, "scheme_save_direction").operation.candidate_refs).toHaveLength(1);
		const stale = await turn(
			owner,
			"把第二个方向保存下来",
			call("scheme_save_direction", { select_index: 2, draft_json: JSON.stringify(draft) }),
			reply("请先重新展示。"),
		);
		expect(toolError(stale, "scheme_save_direction")).toContain("重新展示");
		const restored = await turn(
			owner,
			"重新展示当前预览",
			call("scheme_task_resume", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		expect(restored.exploration?.generationSessionId).toBe(saved.exploration?.generationSessionId);
		expect(output(restored.history, "scheme_task_resume").operation_records).toHaveLength(1);
		const cid = output(restored.history, "scheme_task_resume").preview_decision.saved_directions[0]
			.concept_scheme_id;
		expect(
			Object.keys(output(restored.history, "scheme_task_resume").workflows.generation).sort(),
		).toEqual(["mode", "revision", "session_id"]);
		expect(output(restored.history, "scheme_task_resume").saved_candidates[0]).toMatchObject({
			concept_scheme_id: cid,
			name: preview.directions[1].title,
			key_parameters: draft.candidates[0].key_parameters,
			analyses: [expect.objectContaining({ analysis_id: "A-power" })],
		});
		const revision = {
			candidate_id: cid,
			revision_input: JSON.stringify({
				kind: "parameter",
				reason: "转速改为 100 rpm",
				calculation_input: {
					expression: "torque * omega",
					variables: {
						torque: { source_ref: "candidate", source_pointer: "/key_parameters/0", unit: "N·m" },
						omega: { source_ref: "candidate", source_pointer: "/key_parameters/1", unit: "rad/s" },
					},
					output_unit: "W",
					conditions: draft.conditions.rated,
					purpose: "合成台架稳态功率",
					applicability: "台架稳态",
				},
				edits: [
					{
						candidate_id: cid,
						path: ["key_parameters", "omega", "value"],
						value: (100 * Math.PI) / 30,
					},
					{
						candidate_id: cid,
						path: ["analyses", "A-power", "result"],
						value: "100 rpm 台架输入待计算。",
					},
				],
			}),
		};
		const beforeInvalid = approvals.length;
		await turn(
			owner,
			"修订这个方向",
			call("scheme_revise_direction", { candidate_id: cid, revision_input: "{" }),
			reply("参数需要更正。"),
		);
		expect(approvals).toHaveLength(beforeInvalid);
		const priorImpact = projectSnapshot();
		const startImpact = calls().length;
		const hypothesis = await turn(
			owner,
			"如果把第二项转速改为 100 rpm 呢？",
			modelResponder(({ request }) => {
				expect(request.tools.some((t) => t.name === "scheme_impact")).toBe(true);
				return call("scheme_impact", {
					changes: JSON.stringify({
						changes: [{ ref: "omega", before: "90 rpm", after: "100 rpm", basis: "假设转速变化" }],
					}),
				});
			}),
			reply("这是一次假设分析。"),
		);
		expect(output(hypothesis.history, "scheme_impact").findings.length).toBeGreaterThan(0);
		expect(hypothesis.exploration).toEqual(restored.exploration);
		expect(projectSnapshot()).toEqual(priorImpact);
		expect(
			calls()
				.slice(startImpact)
				.filter((n) => n !== "design_capabilities"),
		).toEqual(["scheme_impact"]);
		expect(
			JSON.stringify(
				hypothesis.messages.slice(restored.messages.length).filter((m) => m.role === "assistant"),
			),
		).not.toContain("### 只读预览");
		expect(JSON.stringify(hypothesis.messages.at(-2))).toContain("这是一次假设分析。");
		expect(JSON.stringify(hypothesis.messages.at(-1))).toContain("变更影响");
		allow = false;
		const noPermission = await turn(
			owner,
			"把第二项转速改为 100 rpm",
			modelResponder(({ request }) => {
				expect(request.tools.some((t) => t.name === "scheme_revise_direction")).toBe(true);
				return call("scheme_revise_direction", revision);
			}),
			reply("请确认是否需要重算。"),
		);
		expect(noPermission.exploration?.revision).toBe(1);
		allow = true;
		const wrong = await turn(
			owner,
			"把第一项改为 100 rpm",
			call("scheme_revise_direction", { ...revision, candidate_id: "other" }),
			reply("请核对方向。"),
		);
		expect(toolError(wrong, "scheme_revise_direction")).toContain("已保存方向");
		allow = false;
		const denied = await turn(
			owner,
			"把第二项改为 100 rpm，不要重算",
			call("scheme_revise_direction", revision),
			reply("请核对计算要求。"),
		);
		expect(approvals.at(-1)).toBe("修订探索方向");
		allow = true;
		expect(denied.exploration?.revision).toBe(1);
		const revised = await turn(
			owner,
			"把第二项转速改为 100 rpm 并重算",
			modelResponder(({ request }) => {
				expect(request.tools.some((t) => t.name === "scheme_revise_direction")).toBe(true);
				return call("scheme_revise_direction", revision);
			}),
			reply("已修订。"),
		);
		expect(revised.exploration?.revision).toBe(2);
		expect(output(revised.history, "scheme_revise_direction").recalculation.status).toBe(
			"executed",
		);
		const mixed = await turn(
			owner,
			"请再比较两个方向，并分析转速变化的影响。",
			call("scheme_preview", { preview }),
			call("scheme_impact", {
				changes: JSON.stringify({
					changes: [{ ref: "omega", before: "100 rpm", after: "110 rpm", basis: "假设转速变化" }],
				}),
			}),
			reply("已比较并核对影响。"),
		);
		const displayed = JSON.stringify(
			mixed.messages.slice(revised.messages.length).filter((m) => m.role === "assistant"),
		);
		expect(displayed).toContain("### 只读预览");
		expect(displayed).toContain("### 变更影响");
		expect(mixed.messages.at(-1)).toMatchObject({ workflowReview: true });
		expect(mixed.exploration?.messageId).toBe(mixed.messages.at(-1)?.id);
		expect(mixed.exploration?.previewDigest).toBe(
			output(mixed.history, "scheme_preview").preview_digest,
		);
		await turn(
			owner,
			"重新展示当前预览",
			call("scheme_task_resume", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		allow = false;
		const refused = await turn(
			owner,
			"不要拒绝，保存第二项",
			call("scheme_reject_decision"),
			reply("请确认。"),
		);
		expect(refused.exploration?.version).toBe(mixed.exploration?.version);
		expect(approvals.at(-1)).toBe("拒绝预览");
		await turn(
			owner,
			"重新展示当前预览",
			call("scheme_task_resume", { redisplay: true }),
			reply("已处理本轮请求。"),
		);
		allow = true;
		const rejected = await turn(
			owner,
			"我考虑过了，决定拒绝这次预览。",
			call("scheme_reject_decision"),
			reply("已拒绝。"),
		);
		expect(approvals.at(-1)).toBe("拒绝预览");
		expect(output(rejected.history, "scheme_reject_decision").preview_decision.status).toBe(
			"rejected",
		);
		const replayed = await turn(
			owner,
			"把第二个方向保存下来",
			call("scheme_save_direction", { select_index: 2, draft_json: JSON.stringify(draft) }),
			reply("需要新的预览。"),
		);
		expect(toolError(replayed, "scheme_save_direction")).toContain("重新展示");
		expect(replayed.exploration?.revision).toBe(2);
		const requirements = await proposeRequirements(owner, goal, limit, 2, "mm", "位移不大于 2 mm");
		const presentation_id = requirements.requirements?.displayed?.presentationId;
		expect(presentation_id).toBeTruthy();
		const confirmed = await turn(
			owner,
			"我确认当前展示的需求。",
			call("requirements_decide", { presentation_id, decision: "confirm" }),
			reply("需求已确认。"),
		);
		expect(confirmed.scheme).toBeUndefined();
		const conversion = "将当前探索方案转为正式方案并复核，生成2个概念方案";
		allow = false;
		const beforeConversion = calls().length;
		const declinedConversion = await turn(
			owner,
			conversion,
			call("scheme_revise"),
			reply("未转换。"),
		);
		expect(declinedConversion.scheme).toBeUndefined();
		expect(calls().slice(beforeConversion)).not.toContain("scheme_task_bind");
		expect(calls().slice(beforeConversion)).not.toContain("scheme_revise");
		expect(approvals.at(-1)).toBe("转为正式方案");
		allow = true;
		const formal = await turn(owner, conversion, call("scheme_revise"), reply("已打开正式草稿。"));
		const producer = saved.exploration?.generationSessionId;
		if (!producer) throw new Error("Missing saved generation session");
		expect(formal.scheme?.sessionId).toBe(producer);
		expect(formal.scheme?.designTaskId).toBe(saved.exploration?.designTaskId);
		for (const operation of [
			"scheme_preview",
			"scheme_task_resume",
			"scheme_save_direction",
			"scheme_revise_direction",
			"scheme_impact",
			"scheme_reject_decision",
			"scheme_task_bind",
			"scheme_draft_contract",
		])
			expect(calls()).toContain(operation);
		expect(formal.scheme?.state.kind).toBe("draft");
	},
	30000,
);

test.skipIf(!mcpDist)(
	"real delivery retry uses the committed requirements without reconfirming",
	async () => {
		const skills = installEngineeringSkills();
		const owner = (await createSession({ cwd, workspaceId: "worktree" })).sessionId;
		const shown = await proposeRequirements(owner, goal, limit, 2, "mm", "位移不大于 2 mm");
		const exporter = join(skills, "json-exporter/scripts/json_exporter.py");
		const original = readFileSync(exporter);
		writeFileSync(exporter, "raise SystemExit(1)");
		const failed = await turn(
			owner,
			"我确认当前展示的需求。",
			call("requirements_decide", {
				presentation_id: shown.requirements?.displayed?.presentationId,
				decision: "confirm",
			}),
			reply("仅交付失败"),
		);
		const result = output(failed.history, "requirements_decide");
		expect(result).toMatchObject({
			reason: "blocked",
			confirmation: "committed",
			delivery: { status: "failed" },
		});
		expect(result.retry_command).toBeUndefined();
		expect(failed.requirements?.displayed).toBeUndefined();
		writeFileSync(exporter, original);
		const retry = await turn(
			owner,
			"请再给我刚才确认的基线 JSON。",
			call("requirements_export", { path: null }),
			reply("交付完成"),
		);
		const delivered = output(retry.history, "requirements_export");
		const bytes = readFileSync(join(cwd, delivered.delivery.path));
		expect(createHash("sha256").update(bytes).digest("hex")).toBe(delivered.delivery.sha256);
		expect(JSON.parse(bytes.toString()).provenance.confirmation_receipt_ids).toHaveLength(1);
		expect(delivered.delivery.content_digest).toBe(result.pair.content_digest);
	},
	30000,
);

const specialists = [
	"agitator_calculate",
	"pressure_vessel_design",
	"catalog_query",
	"handbook_query",
];

test.skipIf(!mcpDist || !existsSync(join(mcpDist, "skills/calculate-agitator-design")))(
	"trusted chats can recalculate and query independent specialists without starting a design workflow",
	async () => {
		const skills = installEngineeringSkills(
			"calculate-agitator-design",
			"pressure-vessel-design",
			"design-knowledge-retriever",
		);
		const { sessionId: id } = await createSession({ cwd, workspaceId: "worktree" });
		const vessel = JSON.parse(
			readFileSync(
				join(
					skills,
					"pressure-vessel-design/references/examples/ellipsoidal_head_pressure_capacity.json",
				),
				"utf8",
			),
		);
		async function run(name: string, input: object) {
			let value: unknown;
			await turn(
				id,
				"独立试算或查询",
				call(name, { input_json: JSON.stringify(input) }),
				modelResponder(({ request }) => {
					value = output(request.input, name);
					return reply("已取得返回。");
				}),
			);
			return value;
		}
		const torque = (speed_rpm?: number) => ({
			schema_version: "1.0.0",
			request_id: "d8-torque",
			calculation: "connection_check",
			inputs: {
				connection_type: "split_sleeve_bolted",
				layer_design_power_kw: 21,
				speed_rpm,
				impeller_diameter_mm: 1360,
				through_bolt_present: false,
				clamp_bolt_pair_count: 2,
			},
			policy: { precision: 6 },
		});
		for (const speed of [60, 90]) {
			expect(await run("agitator_calculate", torque(speed))).toMatchObject({
				report: {
					status: "complete",
					result_kind: "numerical_replay",
					result: { torque: { unit: "N*m", value: expect.closeTo((9553 * 21) / speed, 5) } },
				},
			});
		}
		expect(await run("agitator_calculate", torque())).toMatchObject({
			report: {
				status: "needs_input",
				issues: [{ code: "missing_input", target_refs: ["speed_rpm"] }],
			},
		});
		expect(await run("pressure_vessel_design", vessel)).toMatchObject({
			report: {
				status: "complete",
				results: { calculated_thickness_mm: expect.closeTo(4.753013, 5) },
			},
		});
		vessel.parameters.calculation_pressure_mpa = 1.2;
		expect(await run("pressure_vessel_design", vessel)).toMatchObject({
			report: {
				status: "complete",
				results: { calculated_thickness_mm: expect.closeTo(4.072629, 5) },
			},
		});
		vessel.parameters.calculation_pressure_mpa = -1;
		expect(await run("pressure_vessel_design", vessel)).toMatchObject({
			report: { status: "invalid_input" },
		});
		const query = { schema_version: "1.0", query_id: "D8", action: "discover", limit: 1 };
		expect(
			await run("catalog_query", {
				...query,
				query_text: "GB/T 150.2",
				catalog_id: "engineering-catalog",
				catalog_revision: "11",
			}),
		).toMatchObject({ status: "ok", tables: [{ table_id: "gb-t-150-2-2024.table-2" }] });
		expect(await run("handbook_query", { ...query, query_text: "轴承" })).toMatchObject({
			status: "ok",
			tables: [{ caption_no: "表 7.3-6" }],
		});
		expect(
			await run("handbook_query", { ...query, query_text: "D8-no-such-table-529834" }),
		).toMatchObject({ status: "not_found" });
		const unauthorized = await turn(
			id,
			"读取目录",
			call("catalog_query", { input_json: JSON.stringify({ ...query, decision_responses: [{}] }) }),
			reply("未授权。"),
		);
		expect(toolError(unauthorized, "catalog_query")).toContain(
			"Catalog decisions require explicit user authorization",
		);
		const rejected = await turn(
			id,
			"读表",
			call("handbook_query", {
				input_json: JSON.stringify({ ...query, query_text: "轴承", path: "../unauthorized" }),
			}),
			reply("已拒绝。"),
		);
		const error = toolError(rejected, "handbook_query");
		expect(error).toContain("invalid_request");
		expect(error).not.toContain("../unauthorized");
		expect(error).not.toContain(root);
		expect(readdirSync(cwd)).toEqual([]);
		expect(approvals).toEqual([]);
		const preview = JSON.parse(
			readFileSync(join(root, "data/design-mcp/examples/preview.json"), "utf8"),
		);
		delete preview.prompt;
		await turn(id, "比较方向", call("scheme_preview", { preview }), reply("请核对。"));
		await turn(
			id,
			"保存第二个方向",
			call("scheme_save_direction", { select_index: 2 }),
			reply("暂存"),
		);
		expect(existsSync(join(cwd, ".generation"))).toBe(true);
		const before = projectSnapshot();
		expect(await run("agitator_calculate", torque(90))).toMatchObject({
			report: { status: "complete" },
		});
		expect(projectSnapshot()).toEqual(before);
		saveProjects(
			loadProjects().map((project) => ({ ...project, resourceTrust: "untrusted" as const })),
		);
		await turn(
			id,
			"检查未信任工作树",
			modelResponder(({ request }) => {
				expect(request.tools.filter((t) => specialists.includes(t.name))).toEqual([]);
				return reply("未授权。");
			}),
		);
	},
	60000,
);

test.skipIf(!mcpDist)("uninstalled independent specialists are not advertised", async () => {
	installEngineeringSkills();
	const { sessionId: id } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(
		id,
		"检查当前工具",
		modelResponder(({ request }) => {
			expect(request.tools.filter((t) => specialists.includes(t.name))).toEqual([]);
			return reply("已检查。");
		}),
	);
});

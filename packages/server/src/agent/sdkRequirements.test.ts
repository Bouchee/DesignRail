import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assistantMessage,
	functionCall,
	modelResponder,
	modelResponse,
	ScriptedModel,
	type ScriptedModelInput,
} from "@openai/agents/testing";
import { saveProjects, saveWorkspaces } from "../persistence";
import { configureAgentModelFactory } from "./modelConfiguration";
import { requirementsDecision } from "./requirementsTools";
import {
	createSession,
	disposeAllSessions,
	ensureSessionAttached,
	promptSession,
	setSessionProjectResolver,
	settleSessionsForShutdown,
} from "./sdkSessionManager";
import { readSessionRecord } from "./sessionStore";

const sid = "session-0123456789abcdef";
const p1 = `presentation-${"1".repeat(32)}`;
const p2 = `presentation-${"2".repeat(32)}`;
const prepare = {
	sources: null,
	include_message: true,
	profile: null,
	segment_start: null,
	requirement_ids: null,
};

const runner = `
from json import dumps, loads
from pathlib import Path
from sys import argv, exit
command, *args = argv[1:]
def option(key):
    return args[args.index(key) + 1]
with Path("runner-calls.jsonl").open("a", encoding="utf-8") as log:
    log.write(dumps(argv[1:], ensure_ascii=False) + "\\n")
state = Path("runner-fixture-presentation")
presentation = state.read_text() if state.exists() else None
def frozen():
    req = {"requirement_id": "requirement-" + "a" * 32, "status": "provisional",
           "definition": {"statement": "Frozen fixture requirement.", "conditions": ["With a fixed load"],
                          "subject": "Fixture", "modality": "must", "content_role": "design_goal", "parameter": {"label": "capacity", "operator": "equals"},
                          "value": {"raw_text": "Four kilograms", "normalized": 4, "unit": "kg"}, "authorization_scope": None},
           "source_refs": [{"locator": "brief.md line 1", "quote": "Exact fixture quote."}]}
    question = {"detail": "Fixture material unspecified.", "question": "What is the fixture material?",
                "next_action": "Provide the material specification.", "blocks_handoff": True}
    return {"presentation_id": presentation, "baseline_version": 2,
            "requirements": [req], "confirmable_ids": [req["requirement_id"]],
            "changes": [], "questions": [question], "candidates": [], "analysis_records": [],
            "assessment": {"findings": [], "issues": []}}
result = {"session_id": "${sid}"}
if command == "prepare":
    result.update(reason="semantic_draft")
elif command == "apply":
    assert option("--exporter-root").endswith("json-exporter")
    draft = loads(Path(option("--draft")).read_text())
    if draft.get("invalid_target"):
        print(dumps({"reason":"blocked", "error":"question_target_invalid"}))
        exit(3)
    presentation = draft["test_presentation"]
    state.write_text(presentation)
    shown = frozen()
    if draft.get("optional"):
        cid="candidate-"+"b"*32
        aid="analysis-"+"c"*32
        shown.update(optional_decision_ids=[cid,aid],candidates=[dict(candidate_id=cid,status="provisional",statement="椭圆封头",decision_needed="请指定")],analysis_records=[dict(analysis_id=aid,review_status="pending",conclusion="待复核")])
        shown["changes"]=[dict(action="add",requirement_id=req["requirement_id"],before=None,after=req) for req in shown["requirements"]]
        shown["requirements"][0]["source_refs"].append(dict(locator="chars-0-91",quote="正文"))
    if "assessment" in draft:
        shown["assessment"] = draft["assessment"]
    result.update(reason="required_user", presentation=shown)
elif command == "resume":
    result.update(reason="required_user", presentation=frozen())
elif command == "decide":
    assert option("--session-id") == "${sid}" and option("--presentation-id") == presentation
    result.update(reason="complete")
elif command == "read-view":
    result.update(text="fixture page", next_offset=12, eof=True)
else:
    raise AssertionError(command)
print(dumps(result))
`;

let root: string, cwd: string;
const settings = {
	THINKRAIL_DATA_DIR: "",
	OPENAI_BASE_URL: "https://opencode.ai/inference/go/openai/v1",
	OPENAI_MODEL: "deepseek-v4.1-flash",
	OPENAI_API_KEY: "fixture",
};
let previous: Record<string, string | undefined>;
const trustedProject = () => ({
	id: "project",
	name: "Design fixture",
	slug: "design-fixture",
	path: cwd,
	lastOpened: 1,
	resourceTrust: "granted" as const,
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "designrail-requirements-"));
	cwd = join(root, "worktree");
	mkdirSync(cwd);
	previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
	Object.assign(process.env, settings, { THINKRAIL_DATA_DIR: join(root, "data") });
	saveProjects([trustedProject()]);
	saveWorkspaces([
		{
			id: "worktree",
			projectId: "project",
			name: "Design",
			worktreePath: cwd,
			branch: "main",
			baseBranch: "main",
		},
	]);
	setSessionProjectResolver(() => "project");
});

afterEach(async () => {
	await settleSessionsForShutdown();
	disposeAllSessions();
	configureAgentModelFactory();
	setSessionProjectResolver(() => null);
	for (const [name, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

function install(base: string, skill: string, script: string, content: string) {
	const dir = join(base, skill);
	mkdirSync(join(dir, "scripts"), { recursive: true });
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${skill}\ndescription: Test skill\n---\nTest fixture\n`,
	);
	writeFileSync(join(dir, "scripts", script), content);
}

const done = (text: string) => modelResponse([assistantMessage(text)]);
function call(name: string, args: unknown) {
	return modelResponse([
		functionCall(`requirements_${name}`, JSON.stringify(args), {
			callId: `call-${crypto.randomUUID()}`,
		}),
	]);
}
const apply = (id: string) =>
	call("apply", { draft_json: JSON.stringify({ test_presentation: id }) });
const decide = (id: string) => call("decide", { presentation_id: id, decision: "confirm" });
function executionLog(): string[][] {
	const path = join(cwd, "runner-calls.jsonl");
	return existsSync(path)
		? readFileSync(path, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
}
async function turn(sessionId: string, user: string, ...replies: ScriptedModelInput[]) {
	const model = new ScriptedModel(replies);
	configureAgentModelFactory(() => model);
	await promptSession(sessionId, user);
	model.assertComplete();
	expect(model.calls).toHaveLength(replies.length);
	return model.calls[0]?.request.tools.map((tool) => ("name" in tool ? tool.name : ""));
}

test("requirements decisions bind short labels to the current display", () => {
	expect(requirementsDecision("  我确认当前展示的需求。 ")).toEqual({
		kind: "confirm",
		targets: [],
	});
	const id = `requirement-${"a".repeat(32)}`;
	const map = {
		"需求2.1": id,
		"假设2.1": `requirement-${"b".repeat(32)}`,
		"候选2.1": `candidate-${"c".repeat(32)}`,
	};
	expect(requirementsDecision("暂缓需求2.1", map)).toEqual({ kind: "defer", targets: [id] });
	expect(requirementsDecision("拒绝需求2.1", map)?.targets).toEqual([id]);
	expect(requirementsDecision("确认需求并采纳候选2.1", map)?.include).toBe(true);
	expect(requirementsDecision("授权假设2.1", map)?.targets).toEqual([map["假设2.1"]]);
	for (const q of ["确认需求1.1", "确认假设2.1", "采纳需求2.1", "采纳候选2.1、候选2.1"])
		expect(requirementsDecision(q, map)).toBeUndefined();
	expect(requirementsDecision(`采纳 ${id}`)).toBeUndefined();
	for (const input of [
		"Don't confirm.",
		"Translate 'I confirm the displayed requirements.'",
		"确认？",
		"采纳",
		"确认当前展示的需求，但把质量改成 5 kg",
		`confirm ${id} ${id}`,
	]) {
		expect(requirementsDecision(input)).toBeUndefined();
	}
});

test("a project Skill cannot register the executable tool", async () => {
	install(
		join(cwd, ".designrail", "skills"),
		"requirements-workflow-host",
		"requirements_runner.py",
		runner,
	);
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	expect(await turn(sessionId, "Read my brief", done("No tool called"))).not.toContain(
		"requirements_prepare",
	);
	expect(executionLog()).toEqual([]);
});

test.skipIf(!Bun.which(process.platform === "win32" ? "python" : "python3"))(
	"SDK requirements tools enforce user, display, chat and workspace ownership through reattachment",
	async () => {
		const skills = join(root, "data", "skills");
		install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		install(skills, "json-exporter", "json_exporter.py", "");
		const { sessionId: owner } = await createSession({ cwd, workspaceId: "worktree" });
		const { sessionId: foreign } = await createSession({ cwd, workspaceId: "worktree" });
		expect(
			await turn(
				owner,
				"Review the design brief",
				call("prepare", prepare),
				call("apply", { draft_json: '{"invalid_target":true}' }),
				modelResponder(({ request }) => {
					expect(JSON.stringify(request.input)).toContain("question_target_invalid");
					return apply(p1).response;
				}),
			),
		).toContain("requirements_prepare");
		expect(executionLog().map(([name]) => name)).toEqual(["prepare", "apply", "apply"]);
		const shown = readSessionRecord(owner);
		expect(shown?.state.completion?.outcome).toBe("succeeded");
		expect(shown?.requirements?.displayed?.presentationId).toBe(p1);
		expect(
			JSON.stringify(
				shown?.history.findLast(
					(item) => item.type === "function_call_result" && item.name === "requirements_apply",
				),
			),
		).toContain(p1);
		const reply = shown?.messages.find(
			(message) => message.id === shown.requirements?.displayed?.messageId,
		);
		expect(JSON.stringify(reply)).toContain("Frozen fixture requirement.");
		expect(JSON.stringify(reply)).toContain("brief.md line 1");
		expect(JSON.stringify(reply)).toContain("With a fixed load");
		expect(JSON.stringify(reply)).toContain("capacity 4 kg");
		expect(JSON.stringify(reply)).toContain("What is the fixture material?");
		await turn(
			foreign,
			"I confirm the displayed requirements.",
			decide(p1),
			done("Nothing from this chat"),
		);
		await turn(
			owner,
			"Do not confirm the displayed requirements.",
			decide(p1),
			done("No decision"),
		);
		expect(executionLog().map(([name]) => name)).toEqual(["prepare", "apply", "apply"]);

		await turn(owner, "Use the revised brief", call("prepare", prepare), done("No review shown"));
		expect(readSessionRecord(owner)?.requirements?.displayed).toBeUndefined();
		await turn(
			owner,
			"I confirm the displayed requirements.",
			decide(p2),
			done("Need to show this version"),
		);
		await turn(owner, "Finish the revised brief", apply(p2));
		await turn(
			owner,
			"I confirm the displayed requirements.",
			decide(p1),
			done("Outdated presentation"),
		);
		expect(executionLog().map(([name]) => name)).toEqual([
			"prepare",
			"apply",
			"apply",
			"prepare",
			"apply",
		]);
		await turn(owner, "Show the current requirements", call("resume", {}));
		await turn(owner, "An unrelated turn", done("   "));
		await turn(owner, "I confirm the displayed requirements.", decide(p2), done("Show it again"));
		expect(executionLog().filter(([name]) => name === "decide")).toHaveLength(0);

		await turn(owner, "Show the current requirements", call("resume", {}));
		expect(JSON.stringify(readSessionRecord(owner)?.messages.at(-1))).not.toContain(p2);
		await settleSessionsForShutdown();
		disposeAllSessions();
		expect(await ensureSessionAttached(owner, "worktree", cwd)).toBe(true);
		await turn(owner, "我确认当前展示的需求。", decide(p2), done("Delivered"));
		expect(executionLog().at(-1)).toContain("--message-text=我确认当前展示的需求。");
		expect(executionLog().filter(([name]) => name === "decide")).toHaveLength(1);

		saveProjects([{ ...trustedProject(), resourceTrust: "untrusted" }]);
		const count = executionLog().length;
		expect(await turn(owner, "Review a new task", done("No project access"))).not.toContain(
			"requirements_prepare",
		);
		expect(executionLog()).toHaveLength(count);
	},
);

test.skipIf(!Bun.which(process.platform === "win32" ? "python" : "python3"))(
	"frozenReview groups duplicate findings, keeps distinct items and shows Chinese confirmation prompt",
	async () => {
		const skills = join(root, "data", "skills");
		install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		install(skills, "json-exporter", "json_exporter.py", "");
		const r1 = `requirement-${"a".repeat(32)}`;
		const r2 = `requirement-${"b".repeat(32)}`;
		const r3 = `requirement-${"c".repeat(32)}`;
		const message = "该项需求尚待确认。";
		const assessment = {
			issues: [
				{
					code: "brief_context_unavailable",
					message: "未提供可用的任务书上下文，本次只执行结构检查。",
				},
			],
			findings: [
				{ type: "unconfirmed_requirement", requirement_ids: [r1], message },
				{ type: "unconfirmed_requirement", requirement_ids: [r2, r1], message },
				{ type: "unresolved_value", requirement_ids: [r3], message: "存在未解析数值。" },
				{ type: "other_type", requirement_ids: [r3], message },
				{ requirement_ids: [r1], message: "缺少 type 的检查项。" },
				{ type: "unconfirmed_requirement", message: "缺少 requirement_ids 的检查项。" },
			],
		};
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		await turn(
			sessionId,
			"Review the brief",
			call("prepare", prepare),
			call("apply", { draft_json: JSON.stringify({ test_presentation: p1, assessment }) }),
		);
		const record = readSessionRecord(sessionId);
		const reply = record?.messages.find(
			(entry) => entry.id === record.requirements?.displayed?.messageId,
		);
		const text =
			reply?.role === "assistant"
				? reply.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n")
				: "";
		expect(text).toContain("需求2.1");
		expect(text).toContain("存在未解析数值。");
		expect(text).toContain("本次只执行结构检查");
		expect(text).toContain("缺少 type 的检查项。");
		expect(text).not.toMatch(/requirement-|presentation-|provisional|chars-|Pending/);
		expect(text.match(/Frozen fixture requirement/g)).toHaveLength(1);
	},
);

for (const stage of ["toolOutput", "finalOutput"]) {
	test.skipIf(!Bun.which(process.platform === "win32" ? "python" : "python3"))(
		`a ${stage} guardrail prevents publishing or confirming a frozen review`,
		async () => {
			const data = join(root, "data");
			const skills = join(data, "skills");
			install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
			install(skills, "json-exporter", "json_exporter.py", "");
			writeFileSync(
				join(data, "guardrails.json"),
				JSON.stringify({
					version: 1,
					rules: [
						{
							name: "protected-review",
							stages: [stage],
							literal: stage === "toolOutput" ? "Frozen fixture requirement." : "capacity 4 kg",
						},
					],
				}),
			);
			const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
			await turn(
				sessionId,
				"Review the brief",
				call("prepare", prepare),
				apply(p1),
				...(stage === "toolOutput" ? [done(`Review blocked. ${p1}`)] : []),
			);
			const record = readSessionRecord(sessionId);
			expect(record?.requirements?.displayed).toBeUndefined();
			expect(
				JSON.stringify(record?.messages.filter((message) => message.role === "assistant")),
			).not.toContain("### 需求核对");
			expect(record?.state.completion?.outcome).toBe(
				stage === "finalOutput" ? "failed" : "succeeded",
			);
		},
	);
}

test("conditional comparison follows the frozen review and is never a decision target", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(
		sessionId,
		"补充物性，能比较哪些方案？",
		call("prepare", prepare),
		apply(p1),
		done("方案甲与方案乙"),
	);
	const record = readSessionRecord(sessionId);
	const body = JSON.stringify(record?.messages.at(-1));
	expect(body).toContain("条件比较");
	expect(body).toContain("方案甲与方案乙");
	expect(Object.keys(record?.requirements?.displayed?.targets ?? {})).toEqual(["需求2.1"]);
	await turn(sessionId, "确认需求2.1", decide(p1), done("已记录"));
	expect(executionLog().at(-1)).toContain(`requirement-${"a".repeat(32)}`);
});

for (const [reply, option] of [
	["采纳候选2.1", "--target-id"],
	["确认需求并采纳候选2.1", "--include-target"],
] as const) {
	test(`candidate selection ${reply}`, async () => {
		const skills = join(root, "data", "skills");
		install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		install(skills, "json-exporter", "json_exporter.py", "");
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		await turn(
			sessionId,
			"Review the brief",
			call("prepare", prepare),
			call("apply", { draft_json: JSON.stringify({ test_presentation: p1, optional: true }) }),
		);
		const body = JSON.stringify(readSessionRecord(sessionId)?.messages.at(-1));
		expect(body).toContain("候选2.1");
		expect(body).toContain("分析2.1");
		expect(body).not.toMatch(/candidate-|analysis-|chars-0-91/);
		expect(body.match(/Frozen fixture requirement/g)).toHaveLength(1);
		await turn(sessionId, reply, decide(p1), done("已记录"));
		const args = executionLog().at(-1) ?? [];
		expect(args).toContain(option);
		expect(args[args.indexOf(option) + 1]).toBe(`candidate-${"b".repeat(32)}`);
	});
}
for (const reason of [
	"项目资源未获授权",
	"未安装需求理解技能",
	"需求理解技能已停用",
	"需求工具注册失败",
]) {
	test(reason, async () => {
		const skills = join(root, "data", "skills");
		if (reason !== "未安装需求理解技能")
			install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		if (reason === "项目资源未获授权")
			saveProjects([{ ...trustedProject(), resourceTrust: "untrusted" }]);
		if (reason === "需求理解技能已停用")
			saveProjects([{ ...trustedProject(), disabledSkills: ["requirements-workflow-host"] }]);
		if (reason === "需求工具注册失败")
			writeFileSync(join(skills, "requirements-workflow-host", "SKILL.md"), "");
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		const tools = await turn(
			sessionId,
			"梳理设计需求",
			modelResponder(({ request }) => {
				expect(request.systemInstructions).toContain(reason);
				return done(reason).response;
			}),
		);
		expect(tools).not.toContain("requirements_prepare");
		expect(executionLog()).toEqual([]);
	});
}

test("direct brief uses current prepare context without duplicating earlier drafts", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	const tools = await turn(sessionId, "请提取设计需求", call("prepare", prepare), apply(p1));
	expect(tools).toContain("requirements_prepare");
	expect(tools).not.toContain("bash");
	await turn(
		sessionId,
		"补充工况，转速改为 12 rpm",
		modelResponder(({ request }) => {
			const history = JSON.stringify(request.input);
			expect(history).toContain("请提取设计需求");
			expect(history).not.toContain("test_presentation");
			expect(history).toContain("12 rpm");
			return call("prepare", prepare).response;
		}),
		modelResponder(({ request }) => {
			expect(request.modelSettings.toolChoice).toBe("requirements_apply");
			expect(JSON.stringify(request.input).match(/semantic_draft/g)).toHaveLength(2);
			return apply(p2).response;
		}),
	);
	expect(readSessionRecord(sessionId)?.requirements?.displayed?.presentationId).toBe(p2);
});

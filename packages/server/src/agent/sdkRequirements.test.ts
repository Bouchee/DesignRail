import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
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
import { designCatalogVersion } from "./designMcp";
import { configureAgentModelFactory } from "./modelConfiguration";

import {
	createSession,
	disposeAllSessions,
	ensureSessionAttached,
	promptSession,
	resolveExtUi,
	setExtUiPublisher,
	setSessionProjectResolver,
	settleSessionsForShutdown,
} from "./sdkSessionManager";
import { readSessionRecord } from "./sessionStore";

const sid = "session-0123456789abcdef";
const p1 = `presentation-${"1".repeat(32)}`;
const p2 = `presentation-${"2".repeat(32)}`;
const prepare = {};

const service = `#!/usr/bin/env python3
from hashlib import sha256
from json import dumps, loads
from pathlib import Path
from sys import stdin
state = Path("fixture-presentation")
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
def run(command,args):
    global presentation
    with Path("mcp-calls.jsonl").open("a", encoding="utf-8") as log:
        print(dumps([command,args], ensure_ascii=False),file=log)
    if command.startswith("scheme_"):
        tid="dt-0123456789abcdef"
        other="dt-1111111111111111"
        if command=="scheme_tasks":
            ids=[tid,other] if Path("duplicate-title").exists() else [tid]
            return dict(persistence_ready=True, tasks=[dict(design_task_id=i,title="渣浆搅拌罐",version=2 if Path("task-changed").exists() else 1,workflows={}) for i in ids])
        if command=="scheme_preview" and Path("preview-failure").exists():
            return dict(ok=False,error=dict(code="invalid_preview",message="/private/fixture-secret"))
        digest="sha256:"+"a"*64
        base=dict(design_task_id=tid,version=1,preview_digest=digest,preview_decision=dict(status="pending",saved_directions=[]),workflows=dict(requirements=None,generation=None,selection=None))
        if command=="scheme_preview":
            directions=[dict(row,order=i,direction_id=f"dir-{i}") for i,row in enumerate(args["input"]["directions"],1)]
            base["preview"]=dict(args["input"],directions=directions,rendered_summary="、".join(d["title"] for d in directions),preview_digest=digest,design_task_id=tid)
        elif command=="scheme_task_resume" and Path("pending-save").exists():
            base.update(saved=False,workspace=dict(read_command="/private/scratch"),missing=["draft"])
        elif command=="scheme_task_resume" and Path("wrong-task").exists():
            base["design_task_id"]=other
        elif command in ("scheme_save_direction","scheme_task_bind"):
            base.update(saved=True, version=2)
            base["workflows"]["generation"]=dict(session_id="session-1111111111111111",revision=1,mode="exploratory")
        elif command=="scheme_impact":
            base.update(impact="complete",confirmation="pending",delivery="none",findings=[dict(status="review_required",reason="需要重算")])
        return base
    raw = state.read_bytes() if state.exists() else b""
    presentation = loads(raw)["presentation_id"] if raw else None
    digest = sha256(raw).hexdigest()
    ref = dict(path=f".requirements/${sid}/presentations/{digest[:32]}.json",sha256=digest)
    result = {"session_id": "${sid}"}
    if command in ("prepare","resume"):
        if Path("lost-start").exists(): raise SystemExit(0)
        result.update(reason="semantic_draft", draft_contract={
            "properties":{"sources":{"$ref":"#/$defs/sourceClaims"},"value":{"$ref":"baseline.schema.json#/$defs/value"}},
            "$defs":{"sourceClaims":{"type":"array","items":{"type":"object","properties":{"quote":{"type":"string"}}}}}},
            value_contract={"type":"object","properties":{"unit":{"type":"string"}}})
    elif command == "apply":
        assert "exporter_root" not in args
        draft = args["draft"]
        if draft.get("invalid_sources"):
            return dict(ok=False,error=dict(code="invalid_arguments",path="/draft/unresolved_items/5/sources",rule="minItems",message="/private/secret"))
        if draft.get("invalid_target"):
            return dict(ok=False, reason="blocked", error="question_target_invalid")
        presentation = draft["test_presentation"]
        shown = frozen()
        if draft.get("optional"):
            cid="candidate-"+"b"*32
            aid="analysis-"+"c"*32
            shown.update(optional_decision_ids=[cid,aid],candidates=[dict(candidate_id=cid,status="provisional",statement="椭圆封头",decision_needed="请指定")],analysis_records=[dict(analysis_id=aid,review_status="pending",conclusion="待复核")])
            shown["changes"]=[dict(action="add",requirement_id=req["requirement_id"],before=None,after=req) for req in shown["requirements"]]
            shown["requirements"][0]["source_refs"].append(dict(locator="chars-0-91",quote="正文"))
        if "assessment" in draft:
            shown["assessment"] = draft["assessment"]
        state.write_text(dumps(shown,ensure_ascii=False))
        result.update(reason="required_user", presentation=shown)
    elif command == "status":
        if not presentation: return dict(result,reason="semantic_draft")
        if Path("committed").exists(): return dict(result,reason="complete",has_pair=True)
        result.update(reason="required_user",presentation_id=presentation,has_presentation=True,presentation_ref=ref)
    elif command == "read_view":
        assert args["path"]==ref["path"] and args["sha256"]==digest
        offset=args["offset"]
        if Path("corrupt-page").exists(): raw=raw.replace(b"Frozen",b"Broken")
        end=offset+len(raw[offset:].decode()[:350].encode())
        result.update(text=raw[offset:end].decode(),offset=offset,next_offset=end,eof=end==len(raw),bytes=len(raw),sha256=digest)
    elif command == "decide":
        assert args["session_id"] == "${sid}" and args["presentation_id"] == presentation
        if Path("lost-decision").exists():
            Path("committed").touch()
            raise SystemExit(0)
        if Path("bad-complete").exists(): return dict(result,reason="complete")
        result.update(reason="complete",confirmation="committed",delivery=dict(status="created",path="baseline.json",bytes=2,sha256="c"*64,content_digest="sha256:"+"a"*64))
        if Path("delivery-fails").exists():
            result.update(ok=False,reason="blocked",error="delivery_failed",delivery=dict(status="failed",path="baseline.json"),message="private-value",retry_command="/secret/runner.py")
    elif command == "export":
        result.update(reason="complete",delivery=dict(status="created",path=args["export_path"],bytes=2,sha256="c"*64,content_digest="sha256:"+"a"*64))
    else:
        raise AssertionError(command)
    return result

names=["design_capabilities"]+["requirements_"+n for n in ("prepare","apply","resume","read_view","status","decide","export")]
names+=["scheme_"+n for n in ("preview","tasks","task_resume","task_bind","save_direction","reject_decision","impact","revise_direction")]
for line in stdin:
    msg=loads(line)
    if "id" not in msg: continue
    params=msg.get("params",{})
    if msg["method"]=="initialize":
        reply=dict(protocolVersion=params["protocolVersion"],capabilities=dict(tools={}),serverInfo=dict(name="test",version="1"))
    elif msg["method"]=="tools/list":
        reply=dict(tools=[dict(name=n,inputSchema=dict(type="object"),annotations=dict(readOnlyHint=n in ["design_capabilities","requirements_status","requirements_read_view","scheme_tasks","scheme_impact"])) for n in names])
    else:
        name=params["name"]
        data=dict(catalog_version="${designCatalogVersion}",available=names,missing=[]) if name=="design_capabilities" else run(name.removeprefix("requirements_"),params["arguments"])
        data.setdefault("ok",True)
        data["outcome_kind"]="failed" if not data["ok"] and (name.startswith("scheme_") or isinstance(data.get("error"),dict)) else "blocked" if not data["ok"] else "needs_user" if data.get("reason")=="required_user" else "ok"
        reply=dict(content=[dict(type="text",text=dumps(data))],structuredContent=data,isError=not data["ok"])
    print(dumps(dict(jsonrpc="2.0",id=msg["id"],result=reply)),flush=True)
`;
const runner = 'from pathlib import Path\nPath("unexpected-cli").touch()';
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
	setExtUiPublisher(() => {});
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
		`---\nname: ${skill}\ndescription: Test skill\nmetadata:\n  version: "${skill === "requirements-workflow-host" ? "3.0.5" : skill === "json-exporter" ? "1.1.0" : "5.0.0"}"\n---\nTest fixture\n`,
	);
	writeFileSync(join(dir, "scripts", script), content);
	if (content === runner && base === join(root, "data", "skills")) {
		const mcp = join(root, "data", "design-mcp");
		mkdirSync(mcp, { recursive: true });
		writeFileSync(join(mcp, "design-mcp"), service, { mode: 0o700 });
	}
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
function executionLog(): [string, Record<string, unknown>][] {
	const path = join(cwd, "mcp-calls.jsonl");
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

test("stale, duplicate and mismatched labels cannot obtain approval or submit a decision", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	const approvals = respondToApproval(true);
	await turn(sessionId, "整理需求", call("prepare", {}), apply(p1), done("核对"));
	await turn(
		sessionId,
		"确认",
		...[
			{ labels: ["需求1.1"] },
			{ labels: ["需求2.1", "需求2.1"] },
			{ labels: ["需求2.1"], include_ordinary: true },
			{ labels: ["constructor"] },
		].map((input) => call("decide", { presentation_id: p1, decision: "confirm", ...input })),
		done("未提交"),
	);
	expect(approvals()).toBe(0);
	expect(executionLog().map(([name]) => name)).toEqual(["prepare", "apply"]);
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
					const feedback = JSON.stringify(request.input.at(-1));
					expect(feedback).toContain("question_target_invalid");
					expect(feedback).toContain("operation:0");
					return apply(p1).response;
				}),
				done("请核对。"),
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
		respondToApproval(false);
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
		await turn(owner, "Finish the revised brief", apply(p2), done("请核对修订。"));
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
		await turn(
			owner,
			"Show the current requirements",
			call("resume", { redisplay: true }),
			done("当前审查如下。"),
		);
		await turn(owner, "An unrelated turn", done("   "));
		await turn(owner, "I confirm the displayed requirements.", decide(p2), done("Show it again"));
		expect(executionLog().filter(([name]) => name === "decide")).toHaveLength(0);

		await turn(
			owner,
			"Show the current requirements",
			call("resume", { redisplay: true }),
			done("当前审查如下。"),
		);
		expect(JSON.stringify(readSessionRecord(owner)?.messages.at(-1))).not.toContain(p2);
		await settleSessionsForShutdown();
		disposeAllSessions();
		expect(await ensureSessionAttached(owner, "worktree", cwd)).toBe(true);
		respondToApproval(true);
		await turn(owner, "我确认当前展示的需求。", decide(p2), done("Delivered"));
		expect(executionLog().at(-1)?.[1].message_text).toBe("我确认当前展示的需求。");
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
			call("apply", {
				draft_json: JSON.stringify({ test_presentation: p1, assessment }),
			}),
			done("需要核对。"),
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
							literal: stage === "toolOutput" ? p1 : "capacity 4 kg",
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
				done("核对完成。"),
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

for (const [reply, option] of [
	["采纳候选2.1", "target_id"],
	["确认需求并采纳候选2.1", "include_target"],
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
			call("apply", {
				draft_json: JSON.stringify({ test_presentation: p1, optional: true }),
			}),
			done("请核对候选。"),
		);
		const body = JSON.stringify(readSessionRecord(sessionId)?.messages.at(-1));
		expect(body).toContain("候选2.1");
		expect(body).toContain("分析2.1");
		expect(body).not.toMatch(/candidate-|analysis-|chars-0-91/);
		expect(body.match(/Frozen fixture requirement/g)).toHaveLength(1);
		respondToApproval(true);
		await turn(
			sessionId,
			reply,
			call("decide", {
				presentation_id: p1,
				decision: "confirm",
				labels: ["候选2.1"],
				include_ordinary: option === "include_target",
			}),
			done("已记录"),
		);
		expect(executionLog().at(-1)?.[1][option]).toEqual([`candidate-${"b".repeat(32)}`]);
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

test("an incompatible exporter blocks preparation before an engineering write", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const metadata = join(skills, "json-exporter", "SKILL.md");
	writeFileSync(metadata, readFileSync(metadata, "utf8").replace("1.1.0", "0.0.1"));
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(sessionId, "请提取设计需求", call("prepare", prepare), done("请检查安装。"));
	expect(executionLog()).toEqual([]);
	expect(JSON.stringify(readSessionRecord(sessionId)?.messages)).toContain(
		"json-exporter installed version 0.0.1",
	);
});

test("brief retains prior prepare context and lets the SDK choose tools", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	const tools = await turn(
		sessionId,
		"请提取设计需求",
		call("prepare", { segment_start: "0" }),
		call("prepare", prepare),
		apply(p1),
		done("请核对。"),
	);
	expect(tools).toContain("requirements_prepare");

	expect(tools).toContain("requirements_resume");
	await turn(
		sessionId,
		"补充工况，转速改为 12 rpm",
		modelResponder(({ request }) => {
			const history = JSON.stringify(request.input);
			expect(history).toContain("请提取设计需求");
			expect(history).toContain("semantic_draft");
			expect(history).toContain("qualitative");
			expect(history).toContain("preserved");
			expect(history).toContain("sourceClaims");
			expect(history).toContain("quote?");
			expect(history).toContain("value_fields");
			expect(history).not.toContain("baseline.schema.json");
			expect(history).not.toContain("draft_contract");
			expect(request.modelSettings.toolChoice ?? "auto").toBe("auto");
			expect(history).toContain("12 rpm");
			return call("prepare", prepare).response;
		}),
		modelResponder(({ request }) => {
			expect(request.modelSettings.toolChoice ?? "auto").toBe("auto");
			expect(JSON.stringify(request.input)).toContain("semantic_draft");
			return apply(p2).response;
		}),
		done("已补充。"),
	);
	expect(readSessionRecord(sessionId)?.requirements?.displayed?.presentationId).toBe(p2);
});

test("requirements reject task records and linked private attachments before starting the runner", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	mkdirSync(join(cwd, ".design-tasks"));
	writeFileSync(join(cwd, ".design-tasks", "index.json"), "{bad");
	writeFileSync(join(cwd, "brief.md"), "设计搅拌罐");
	mkdirSync(join(cwd, "nested/.mcp-cache"), { recursive: true });
	writeFileSync(join(cwd, "nested/.mcp-cache/input.json"), "{bad");
	const paths = [".design-tasks/index.json", "nested/.mcp-cache/input.json"];
	if (process.platform !== "win32") {
		symlinkSync(join(cwd, "nested/.mcp-cache"), join(cwd, "linked"), "dir");
		paths.push("linked/input.json");
	}
	if (process.platform !== "win32") {
		symlinkSync(join(cwd, ".design-tasks", "index.json"), join(cwd, "alias.txt"));
		paths.push("alias.txt");
	}
	for (const path of paths) {
		for (const source of [{ path }, { path: "brief.md", extracted: path, revision: false }]) {
			await turn(
				sessionId,
				"读取任务书",
				call("prepare", { ...prepare, include_message: false, sources: [source] }),
				done("请提供原始文件"),
			);
			expect(executionLog()).toEqual([]);
		}
	}
	await turn(
		sessionId,
		"读取任务书",
		call("prepare", {
			...prepare,
			include_message: false,
			sources: [{ path: "brief.md" }],
		}),
		done("已读取"),
	);
	expect(executionLog()).toEqual([
		["prepare", { new_session: true, inputs: [{ source: "brief.md" }] }],
	]);
});

const preview = {
	title: "渣浆搅拌罐",
	known_conditions: [],
	assumptions: [],
	open_items: [],
	directions: ["轴流循环", "径向剪切"].map((title) => ({
		title,
		mechanism: title,
		prerequisites: ["需要校核流变性"],
		tradeoffs: ["循环和剪切"],
		limitations: ["功率待定"],
		change_conditions: ["黏度变化"],
		missing_calculations: ["电机功率"],
	})),
};
function explore(action: string, args: Record<string, unknown>) {
	return modelResponse([
		functionCall(`scheme_${action}`, JSON.stringify(args), { callId: crypto.randomUUID() }),
	]);
}

test("cross-chat recovery requires approval for a listed ID and rejects mismatched results", async () => {
	install(
		join(root, "data", "skills"),
		"scheme-generation-workflow-host",
		"scheme_runner.py",
		runner,
	);
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	const resume = () => explore("task_resume", { design_task_id: "dt-0123456789abcdef" });
	const denied = respondToApproval(false);
	writeFileSync(join(cwd, "duplicate-title"), "");
	await turn(sessionId, "恢复渣浆搅拌罐", resume(), done("请明确任务。"));
	expect(denied()).toBe(1);
	expect(executionLog().map(([name]) => name)).toEqual(["scheme_tasks"]);
	expect(readSessionRecord(sessionId)?.exploration).toBeUndefined();
	const allowed = respondToApproval(true);
	await turn(
		sessionId,
		"restore",
		explore("task_resume", { design_task_id: "dt-aaaaaaaaaaaaaaaa" }),
		done("Unknown task."),
	);
	expect(allowed()).toBe(0);
	expect(readSessionRecord(sessionId)?.exploration).toBeUndefined();
	const moved = respondToApproval(true, (message) => {
		expect(message).toContain("渣浆搅拌罐");
		expect(message).toContain("dt-0123456789abcdef");
		expect(message).toContain("版本 1");
		writeFileSync(join(cwd, "task-changed"), "");
	});
	await turn(sessionId, "Restore this project", resume(), done("Changed."));
	expect(moved()).toBe(1);
	expect(executionLog().map(([name]) => name)).not.toContain("scheme_task_resume");
	expect(readSessionRecord(sessionId)?.exploration).toBeUndefined();
	rmSync(join(cwd, "task-changed"));
	respondToApproval(true);
	writeFileSync(join(cwd, "wrong-task"), "");
	await turn(sessionId, "恢复渣浆搅拌罐", resume(), done("任务不符。"));
	expect(executionLog().at(-1)?.[0]).toBe("scheme_task_resume");
	expect(readSessionRecord(sessionId)?.exploration).toBeUndefined();
	expect(existsSync(join(cwd, "unexpected-cli"))).toBe(false);
});

test("a task recovery never exposes a pending workspace", async () => {
	install(
		join(root, "data", "skills"),
		"scheme-generation-workflow-host",
		"scheme_runner.py",
		runner,
	);
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	respondToApproval(true);
	writeFileSync(join(cwd, "pending-save"), "");
	await turn(
		sessionId,
		"恢复渣浆搅拌罐",
		explore("task_resume", { design_task_id: "dt-0123456789abcdef" }),
		modelResponder(({ request }) => {
			const text = JSON.stringify(request.input.at(-1));
			expect(text).toContain("draft");
			expect(text).not.toContain("/private/scratch");
			return done("待补正。").response;
		}),
	);
	expect(JSON.stringify(readSessionRecord(sessionId)?.messages)).not.toContain("/private/scratch");
});

test("a missing engineering entry cannot fall back to the scheme CLI", async () => {
	install(
		join(root, "data", "skills"),
		"scheme-generation-workflow-host",
		"scheme_runner.py",
		runner,
	);
	rmSync(join(root, "data", "design-mcp", "design-mcp"));
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	const tools = await turn(
		sessionId,
		"比较方向",
		explore("preview", { preview }),
		done("请核对安装。"),
	);
	expect(tools).toContain("scheme_preview");
	expect(existsSync(join(cwd, "unexpected-cli"))).toBe(false);
	expect(readSessionRecord(sessionId)?.exploration).toBeUndefined();
});

test("denied direction approval never submits a save", async () => {
	install(
		join(root, "data", "skills"),
		"scheme-generation-workflow-host",
		"scheme_runner.py",
		runner,
	);
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(sessionId, "比较方向", explore("preview", { preview }), done("请核对。"));
	const approvals = respondToApproval(false, (message) => {
		expect(message).toContain("第 2 项");
		expect(message).toContain('名称 "径向剪切"');
		expect(message).toContain('机制 "径向剪切"');
	});
	await turn(
		sessionId,
		"我倾向于第二项，考虑保存第二项。",
		explore("save_direction", { select_index: 2 }),
		done("未保存。"),
	);
	expect(approvals()).toBe(1);
	expect(executionLog().map(([name]) => name)).toEqual(["scheme_preview"]);
	expect(executionLog()[0]?.[1].input).toMatchObject({ prompt: "比较方向" });
});

for (const text of [
	"梳理搅拌设备的设计需求，并比较可选方向。",
	"Compare design options for the mixer and summarize its requirements.",
]) {
	test(`explicit comparison binds the preview and requirements to one message: ${text}`, async () => {
		const skills = join(root, "data", "skills");
		install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		install(skills, "json-exporter", "json_exporter.py", "");
		install(skills, "scheme-generation-workflow-host", "scheme_runner.py", runner);
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		const tools = await turn(
			sessionId,
			text,
			call("prepare", prepare),
			apply(p1),
			modelResponder(({ request }) => {
				expect(request.modelSettings.toolChoice ?? "auto").toBe("auto");
				expect(JSON.stringify(request.input.at(-1))).toContain("required_user");
				return modelResponse([
					functionCall("scheme_preview", JSON.stringify({ preview: {} }), {
						callId: "bad-preview",
					}),
				]).response;
			}),
			modelResponder(({ request }) => {
				expect(request.modelSettings.toolChoice ?? "auto").toBe("auto");
				expect(JSON.stringify(request.input.at(-1))).toContain("preview.title → string");
				return modelResponse([
					functionCall("scheme_preview", JSON.stringify({ preview }), {
						callId: "call-preview",
					}),
				]).response;
			}),
			done("已比较两个方向。"),
		);
		expect(tools).toContain("scheme_preview");

		const record = readSessionRecord(sessionId);
		const body = JSON.stringify(record?.messages.at(-1));
		expect(JSON.stringify(record?.messages).match(/Frozen fixture requirement\./g)).toHaveLength(1);
		expect(record?.messages.at(-1)).toMatchObject({ workflowReview: true });
		expect(body.match(/只读预览/g)).toHaveLength(1);
		for (const direction of preview.directions) expect(body).toContain(direction.title);
		expect(body).not.toContain("dt-0123456789abcdef");
		expect(record?.exploration?.messageId).toBe(record?.requirements?.displayed?.messageId);

		expect(Object.keys(record?.requirements?.displayed?.targets ?? {})).toEqual(["需求2.1"]);
		respondToApproval(true);
		await turn(
			sessionId,
			"只保存第二个方向",
			modelResponse([
				functionCall(
					"scheme_save_direction",
					JSON.stringify({
						select_index: 2,
						draft_json: '{"candidates":[{"n":9007199254740993,"ratio":2.0}]}',
					}),
					{ callId: "call-save" },
				),
			]),
			done("已保存。"),
		);

		expect(readSessionRecord(sessionId)?.exploration?.revision).toBe(1);
		expect(executionLog().at(-1)).toMatchObject([
			"scheme_save_direction",
			{
				select_index: 2,
				expected_task_version: 1,
				preview_digest: `sha256:${"a".repeat(64)}`,
				message_text: "只保存第二个方向",
			},
		]);
		expect(readFileSync(join(cwd, "mcp-calls.jsonl"), "utf8")).toContain(
			'"n": 9007199254740993, "ratio": 2.0',
		);
		const prior = executionLog().length;
		const changes = [{ ref: "speed", before: 90, after: 100, basis: "假设" }];
		await turn(
			sessionId,
			"假如转速变为100，会影响方案吗？",
			explore("impact", { changes: JSON.stringify({ changes }) }),
			done("仅分析。"),
		);
		expect(executionLog().slice(prior)).toEqual([
			["scheme_impact", { design_task_id: "dt-0123456789abcdef", input: { changes } }],
		]);
		expect(existsSync(join(cwd, "unexpected-cli"))).toBe(false);
		await turn(
			sessionId,
			"补充工况，停机 30 分钟后需要带沉积物重启，会影响当前方案吗？",
			call("prepare", prepare),
			call("apply", {
				draft_json: JSON.stringify({ test_presentation: p2 }),
			}),
			modelResponder(({ request }) => {
				expect(request.modelSettings.toolChoice ?? "auto").toBe("auto");
				expect(request.tools.some((t) => t.name === "scheme_impact")).toBe(true);
				return modelResponse([
					functionCall("scheme_impact", JSON.stringify({ changes: null }), {
						callId: "call-impact",
					}),
				]).response;
			}),
			done("已核对变更。"),
		);
		expect(
			executionLog()
				.slice(-2)
				.map(([name]) => name),
		).toEqual(["apply", "scheme_impact"]);
		const updated = readSessionRecord(sessionId);
		expect(JSON.stringify(updated?.messages.at(-1))).toContain("待复核：需要重算");
		expect(updated?.requirements?.displayed?.presentationId).toBe(p2);
		await turn(sessionId, "确认需求2.1", decide(p2), done("已记录"));
		expect(executionLog().at(-1)?.[1].target_id).toContain(`requirement-${"a".repeat(32)}`);
	});
}

for (const brief of [
	"梳理升降平台的设计需求，额定载荷为 2 t。",
	"请只提取输送机的设计需求。不得采用皮带传动。本轮不讨论方案。",
]) {
	test(`requirements can finish without preview when generation is available: ${brief}`, async () => {
		const skills = join(root, "data", "skills");
		install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		install(skills, "json-exporter", "json_exporter.py", "");
		install(skills, "scheme-generation-workflow-host", "scheme_runner.py", runner);
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		const tools = await turn(
			sessionId,
			brief,
			call("prepare", prepare),
			apply(p1),
			modelResponder(({ request }) => {
				expect(request.modelSettings.toolChoice ?? "auto").toBe("auto");
				const receipt = JSON.stringify(request.input.at(-1));
				expect(receipt).toContain("required_user");
				expect(receipt).not.toContain("scheme_preview");
				return done("请核对。").response;
			}),
		);
		expect(tools).toContain("scheme_preview");
		expect(executionLog().map(([name]) => name)).toEqual(["prepare", "apply"]);
		expect(executionLog()[0]?.[1].message_text).toBe(brief);
		const record = readSessionRecord(sessionId);
		expect(record?.exploration).toBeUndefined();
		expect(record?.requirements?.displayed?.presentationId).toBe(p1);
		expect(record?.messages.filter((m) => m.role === "assistant" && m.workflowReview)).toHaveLength(
			1,
		);
	});
}

test("failed preview preserves frozen requirements and grants no display consent", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	install(skills, "scheme-generation-workflow-host", "scheme_runner.py", runner);
	writeFileSync(join(cwd, "preview-failure"), "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(
		sessionId,
		"梳理设计需求，并比较两个可选方向。",
		call("prepare", prepare),
		call("apply", {
			draft_json: JSON.stringify({ test_presentation: p1 }),
		}),
		modelResponse([
			functionCall("scheme_preview", JSON.stringify({ preview }), {
				callId: "call-failed-preview",
			}),
		]),
		modelResponder(({ request }) => {
			expect(JSON.stringify(request.input.at(-1))).not.toContain("fixture-secret");
			return done("预览未完成。").response;
		}),
	);
	const record = readSessionRecord(sessionId);
	expect(JSON.stringify(record?.messages.at(-1))).toContain("Frozen fixture requirement.");
	expect(record?.requirements?.displayed?.presentationId).toBe(p1);
	expect(record?.exploration).toBeUndefined();
	expect(JSON.stringify(record?.messages)).not.toContain("fixture-secret");
	expect(executionLog().at(-1)?.[0]).toBe("scheme_preview");
	expect(existsSync(join(cwd, "unexpected-cli"))).toBe(false);
});

test("draft correction keeps the same context and omits private MCP diagnostics", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(
		sessionId,
		"梳理需求",
		call("prepare", prepare),
		call("apply", { draft_json: '{"invalid_sources":true}' }),
		modelResponder(({ request }) => {
			const feedback = JSON.stringify(request.input.at(-1));
			expect(feedback).toContain("/draft/unresolved_items/5/sources");
			expect(feedback).toContain("minItems");
			expect(feedback).toContain("draft_fields");
			expect(feedback).not.toContain("secret");
			return apply(p1).response;
		}),
		done("请核对。"),
	);
	expect(executionLog().map(([name]) => name)).toEqual(["prepare", "apply", "apply"]);
	expect(readSessionRecord(sessionId)?.requirements?.displayed?.presentationId).toBe(p1);
});

test("omitted parameters use message text while invalid arguments never reach the runner", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	for (const invalid of [
		{ segment_start: "0" },
		{ include_message: false },
		{ sources: "null" },
		{ sources: [{ path: "brief.md", revision: "false" }] },
		{ unknown: true },
	]) {
		await turn(sessionId, "读取任务书", call("prepare", invalid), done("请核对参数"));
		expect(executionLog()).toEqual([]);
	}
	await turn(sessionId, "设计搅拌罐", call("prepare", {}), done("已读取"));
	expect(executionLog()[0]?.[1].message_text).toBe("设计搅拌罐");
	expect(executionLog()[0]?.[1]).not.toHaveProperty("segment_start");
	for (const next_action of ["null", "none", "scheme_save_direction", false]) {
		await turn(
			sessionId,
			"提交草案",
			call("apply", { draft_json: JSON.stringify({ test_presentation: p1 }), next_action }),
			done("请核对参数"),
		);
		expect(executionLog()).toHaveLength(1);
	}
	await turn(sessionId, "提交草案", apply(p1), done("已提交。"));
	expect(readSessionRecord(sessionId)?.requirements?.displayed?.presentationId).toBe(p1);
});

function respondToApproval(approved: boolean, inspect?: (message: string) => void) {
	let approvals = 0;
	setExtUiPublisher((request) => {
		if (
			request.kind !== "confirm" ||
			!request.runId ||
			request.revision === undefined ||
			!request.toolCallId
		)
			return;
		inspect?.(request.message);
		approvals++;
		resolveExtUi({
			id: request.id,
			sessionId: request.sessionId,
			runId: request.runId,
			revision: request.revision,
			toolCallId: request.toolCallId,
			value: approved,
		});
	});
	return () => approvals;
}
for (const approved of [false, true])
	test(`ambiguous approval applies only ordinary displayed requirements: ${approved}`, async () => {
		const skills = join(root, "data", "skills");
		install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		install(skills, "json-exporter", "json_exporter.py", "");
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		await turn(
			sessionId,
			"梳理需求",
			call("prepare", {}),
			call("apply", { draft_json: JSON.stringify({ test_presentation: p1, optional: true }) }),
			done("请核对。"),
		);
		const approvals = respondToApproval(approved);
		await turn(sessionId, "行", decide(p1), done(approved ? "已确认。" : "未确认。"));
		expect(approvals()).toBe(1);
		const decisions = executionLog().filter(([name]) => name === "decide");
		expect(decisions).toHaveLength(approved ? 1 : 0);
		if (approved) {
			expect(decisions[0]?.[1].message_text).toBe("行");
			expect(decisions[0]?.[1].target_id).toContain(`requirement-${"a".repeat(32)}`);
			expect(JSON.stringify(decisions[0])).not.toContain("candidate-");
		}
	});

test("new preparation clears an earlier unshown review in the same turn", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(
		sessionId,
		"请提取设计需求",
		call("prepare", {}),
		apply(p1),
		call("prepare", {}),
		done("等待补充"),
	);
	expect(executionLog().map(([name]) => name)).toEqual(["prepare", "apply", "prepare"]);
	const record = readSessionRecord(sessionId);
	expect(record?.requirements?.displayed).toBeUndefined();
	expect(record?.messages.at(-1)).not.toHaveProperty("workflowReview");
});

test("draft recovery requires approval even with a direct request and status never resumes", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(sessionId, "整理需求", call("prepare", {}), done("已准备"));
	await turn(sessionId, "恢复需求草稿", call("resume", {}), done("状态"));
	for (const approved of [false, true]) {
		const approvals = respondToApproval(approved);
		await turn(sessionId, "恢复需求草稿", call("resume", { resume_draft: true }), done("处理完毕"));
		expect(approvals()).toBe(1);
		expect(executionLog().filter(([name]) => name === "resume")).toHaveLength(approved ? 1 : 0);
	}
});

for (const decision of ["reject", "defer"]) {
	test(`approval binds ${decision} to displayed labels`, async () => {
		const skills = join(root, "data", "skills");
		install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
		install(skills, "json-exporter", "json_exporter.py", "");
		const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
		await turn(sessionId, "整理需求", call("prepare", {}), apply(p1), done("核对"));
		const approvals = respondToApproval(true);
		await turn(
			sessionId,
			"请按刚才讨论的处理这项",
			call("decide", { presentation_id: p1, decision, labels: ["需求2.1"] }),
			done("已记录"),
		);
		expect(approvals()).toBe(1);
		expect(executionLog().at(-1)).toMatchObject([
			"decide",
			{ decision, target_id: [`requirement-${"a".repeat(32)}`] },
		]);
	});
}

test("inspection never republishes or replaces a review, explicit redisplay binds a new message", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(
		sessionId,
		"梳理需求",
		call("prepare", {}),
		apply(p1),
		call("resume", {}),
		done("请核对。"),
	);
	const initial = readSessionRecord(sessionId)?.requirements?.displayed;
	expect(initial?.presentationId).toBe(p1);
	await turn(sessionId, "进展如何？", call("resume", {}), done("待确认。"));
	const inspected = readSessionRecord(sessionId);
	expect(inspected?.requirements?.displayed).toEqual(initial);
	expect(JSON.stringify(inspected?.messages.at(-1))).not.toContain("### 需求核对");
	await turn(sessionId, "再看一下", call("resume", { redisplay: "true" }), done("参数需修正。"));
	expect(readSessionRecord(sessionId)?.requirements?.displayed).toEqual(initial);
	expect(executionLog().filter(([cmd]) => cmd === "status")).toHaveLength(2);
	expect(executionLog().some(([cmd]) => cmd === "resume")).toBe(false);
	await turn(sessionId, "重新展示", call("resume", { redisplay: true }), done("请再次核对。"));
	const shown = readSessionRecord(sessionId);
	expect(executionLog().filter(([cmd]) => cmd === "read_view").length).toBeGreaterThan(1);
	expect(shown?.requirements?.displayed?.presentationId).toBe(p1);
	expect(shown?.requirements?.displayed?.messageId).not.toBe(initial?.messageId);
	expect(JSON.stringify(shown?.messages.at(-1))).toContain("### 需求核对");
});

test("read-view validation identifies fields without reflecting sensitive input", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(
		sessionId,
		"查看当前需求",
		call("read_view", { path: "secret-source", offset: "sensitive-value", private_field: 1 }),
		modelResponder(({ request }) => {
			const feedback = JSON.stringify(request.input.at(-1));
			expect(feedback).toContain("offset → number");
			expect(feedback).toContain("sha256 → string");
			expect(feedback).not.toMatch(/sensitive-value|secret-source|private_field/);
			return done("请核对参数").response;
		}),
	);
	expect(executionLog()).toEqual([]);
});

test("delivery failure clears the approval and retries only the requested export", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(sessionId, "需求分析", call("prepare", {}), apply(p1), done("请确认。"));
	writeFileSync(join(cwd, "delivery-fails"), "");
	respondToApproval(true);
	await turn(
		sessionId,
		"我确认当前展示的需求。",
		decide(p1),
		modelResponder(({ request }) => {
			const feedback = JSON.stringify(request.input.at(-1));
			expect(feedback).toContain("committed");
			expect(feedback).toContain("delivery_failed");
			expect(feedback).not.toMatch(/private-value|secret|retry_command/);
			return done("交付未完成").response;
		}),
	);
	expect(readSessionRecord(sessionId)?.requirements?.displayed).toBeUndefined();
	respondToApproval(false);
	await turn(sessionId, "进展如何？", call("export", { path: "other.json" }), done("尚未交付"));
	respondToApproval(true);
	await turn(
		sessionId,
		"请重新导出 baseline.json",
		call("export", { path: "baseline.json" }),
		done("完成"),
	);
	expect(executionLog().map(([name]) => name)).toEqual(["prepare", "apply", "decide", "export"]);
	expect(executionLog().at(-1)?.[1]).toEqual({
		message_text: "请重新导出 baseline.json",
		session_id: sid,
		export_path: "baseline.json",
	});
	expect(existsSync(join(cwd, "unexpected-cli"))).toBe(false);
});

test("missing MCP entry does not execute a local requirements runner", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	rmSync(join(root, "data", "design-mcp", "design-mcp"));
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(sessionId, "梳理需求", call("prepare", {}), done("请检查安装"));
	expect(executionLog()).toEqual([]);
	expect(readSessionRecord(sessionId)?.requirements).toBeUndefined();
	expect(existsSync(join(cwd, "unexpected-cli"))).toBe(false);
});

test("profile input and draft precision checks run before any MCP mutation", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	const profile = "profile.json";
	writeFileSync(join(cwd, profile), '{"secret":0.1234567890123456789}');
	await turn(sessionId, "提取任务书", call("prepare", { profile }), done("请检查文件"));
	expect(executionLog()).toEqual([]);
	writeFileSync(join(cwd, profile), '{"field_catalog":[],"assessment_profile":null}');
	await turn(sessionId, "提取任务书", call("prepare", { profile }), done("已读取"));
	expect(executionLog()).toEqual([
		[
			"prepare",
			{
				profile: { field_catalog: [], assessment_profile: null },
				new_session: true,
				message_text: "提取任务书",
			},
		],
	]);

	await turn(
		sessionId,
		"记录变化",
		call("apply", {
			draft_json: '{"operations":[{"definition":{"private-note":true},{"op":"add"}]}',
		}),
		modelResponder(({ request }) => {
			const feedback = JSON.stringify(request.input.at(-1));
			expect(feedback).toContain("Invalid JSON syntax");
			expect(feedback).not.toMatch(/private-note|losslessly/);
			return call("apply", { draft_json: '{"power":0.1234567890123456789}' }).response;
		}),
		modelResponder(({ request }) => {
			expect(JSON.stringify(request.input.at(-1))).toContain("losslessly transferable numbers");
			return done("请检查数值").response;
		}),
	);
	expect(executionLog()).toHaveLength(1);
	await turn(
		sessionId,
		"记录变化",
		call("apply", { draft_json: `{"test_presentation":"${p1}","power":15.0}` }),
		done("请核对。"),
	);
	expect(readFileSync(join(cwd, "mcp-calls.jsonl"), "utf8")).toContain('"power": 15.0');
});

test("corrupt frozen view cannot renew approval", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(sessionId, "提取需求", call("prepare", {}), apply(p1), done("请核对。"));
	const prior = readSessionRecord(sessionId)?.requirements?.displayed;
	expect(prior?.presentationId).toBe(p1);
	writeFileSync(join(cwd, "corrupt-page"), "");
	await turn(sessionId, "重新展示", call("resume", { redisplay: true }), done("无法显示。"));
	expect(executionLog().some(([name]) => name === "read_view")).toBe(true);
	expect(readSessionRecord(sessionId)?.requirements?.displayed).toEqual(prior);
	await turn(sessionId, "我确认当前展示的需求。", decide(p1), done("需要重新展示。"));
	expect(executionLog().some(([name]) => name === "decide")).toBe(false);
});

test("requirements disconnect never repeats a write or guesses a session", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	const flag = join(cwd, "lost-start");
	writeFileSync(flag, "");
	await turn(sessionId, "需求分析", call("prepare", {}), done("未收到结果"));
	expect(readSessionRecord(sessionId)?.requirements).toBeUndefined();
	expect(executionLog().map(([op]) => op)).toEqual(["prepare"]);
	rmSync(flag);
	await turn(sessionId, "新建需求", call("prepare", {}), apply(p1), done("请确认。"));
	writeFileSync(join(cwd, "lost-decision"), "");
	respondToApproval(true);
	await turn(sessionId, "我确认当前展示的需求。", decide(p1), done("核实状态"));
	await turn(sessionId, "查看进度", call("resume", {}), done("完成"));
	expect(executionLog().map(([op]) => op)).toEqual([
		"prepare",
		"prepare",
		"apply",
		"decide",
		"status",
	]);
	expect(existsSync(join(cwd, "committed"))).toBe(true);
});

test("incomplete results never replace the previous requirements binding", async () => {
	const skills = join(root, "data", "skills");
	install(skills, "requirements-workflow-host", "requirements_runner.py", runner);
	install(skills, "json-exporter", "json_exporter.py", "");
	const { sessionId } = await createSession({ cwd, workspaceId: "worktree" });
	await turn(sessionId, "需求分析", call("prepare", {}), apply(p1), done("请确认。"));
	const prior = readSessionRecord(sessionId)?.requirements;
	writeFileSync(join(cwd, "bad-complete"), "");
	respondToApproval(true);
	await turn(
		sessionId,
		"我确认当前展示的需求。",
		decide(p1),
		modelResponder(({ request }) => {
			expect(JSON.stringify(request.input.at(-1))).toContain("Invalid requirements");
			return done("核对状态").response;
		}),
	);
	expect(readSessionRecord(sessionId)?.requirements).toEqual(prior);
});

import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { resetApp } from "./fixtures/app";
import { E2E_DATA_DIR, E2E_FIXTURE_REPO } from "./fixtures/paths";
import { E2eWire } from "./fixtures/wire";

const skillNames = [
	"requirements-workflow-host",
	"scheme-generation-workflow-host",
	"fbs-transformer",
	"scheme-constraint-checker",
	"json-exporter",
	"scheme-selection-workflow-host",
	"freeze-evaluation-policy",
	"evaluate-design-alternatives",
	"decompose-solution-structure",
];
const digest = /^sha256:[a-f0-9]{64}$/;

test("a fresh chat calculates two candidates and commits a user choice through Sandbox", {
	tag: "@agent",
}, async () => {
	test.setTimeout(600_000);
	const distribution = process.env.DESIGNRAIL_SCHEME_TEST_DIST;
	if (!distribution)
		throw new Error("Set DESIGNRAIL_SCHEME_TEST_DIST to the staged design-agent distribution.");
	await resetApp();
	const skills = join(E2E_DATA_DIR, "skills");
	const installed: string[] = [];
	mkdirSync(skills, { recursive: true });
	const wire = await E2eWire.connect();
	try {
		for (const name of skillNames) {
			const path = join(skills, name);
			mkdirSync(path);
			installed.push(path);
			cpSync(join(distribution, "skills", name), path, { recursive: true });
		}
		const project = await wire.request("project.open", { path: E2E_FIXTURE_REPO });
		await wire.request("project.setTrust", { id: project.id, trusted: true, resources: true });
		const workspace = await wire.request("workspace.create", { projectId: project.id }, 30_000);
		const { sessionId } = await wire.request("session.create", { workspaceId: workspace.id });
		const query = { sessionId, workspaceId: workspace.id };
		async function send(message: string) {
			const previous = (await wire.request("session.getMessages", query)).summary.state?.completion
				?.completionId;
			await wire.request(
				"session.prompt",
				{ sessionId, messageId: crypto.randomUUID(), text: message },
				180_000,
			);
			await expect
				.poll(
					async () => {
						const { summary } = await wire.request("session.getMessages", query);
						const completion = summary.state?.completion;
						return !summary.isStreaming && !!completion && completion.completionId !== previous;
					},
					{ timeout: 180_000 },
				)
				.toBe(true);
			const state = await wire.request("session.getMessages", query);
			expect(state.summary.state?.completion?.outcome).toBe("succeeded");
			const user = state.messages.findLastIndex((item) => item.role === "user");
			expect(user).toBeGreaterThanOrEqual(0);
			return state.messages.slice(user + 1);
		}
		function result(messages: Awaited<ReturnType<typeof send>>, name: string) {
			const tool = messages.findLast(
				(item) => item.role === "toolResult" && item.toolName === name,
			);
			if (tool?.role !== "toolResult" || tool.isError)
				throw new Error(`Missing successful ${name}`);
			const content = tool.content.find((item) => item.type === "text");
			if (content?.type !== "text") throw new Error(`Missing ${name} text result`);
			return JSON.parse(content.text) as unknown;
		}

		await send(
			"设计一种旋转驱动机构。稳态输出机械功率不超过 15 W。请准备并展示需求基线，供我确认。将功率上限记录为可核验的数值硬约束，单位 W，判据为“稳态输出机械功率不超过 15 W”。",
		);
		result(await send("我确认当前展示的需求。"), "requirements_decide");
		const designed = await send(
			"请生成2个正式概念方案：电机直接驱动采用 2 N·m、5 rad/s、3 kg。电机经齿轮减速驱动采用 1 N·m、12 rad/s、2 kg。用 torque、omega、mass 作为语义键。对每个暂存候选用 scheme_calculate 计算稳态输出功率，把真实 result_ref 绑定到对应分析，并提交冻结展示。",
		);
		const { presentation: frozen } = result(designed, "scheme_apply") as {
			presentation: {
				presentation_digest: string;
				candidate_refs: { concept_scheme_id: string }[];
				design: { candidate_eligibility: { eligible: boolean }[] };
			};
		};
		expect(frozen.presentation_digest).toMatch(digest);
		expect(frozen.candidate_refs).toHaveLength(2);
		expect(frozen.design.candidate_eligibility.map(({ eligible }) => eligible)).toEqual([
			true,
			true,
		]);
		expect(
			designed.filter(
				(item) =>
					item.role === "toolResult" && item.toolName === "scheme_calculate" && !item.isError,
			).length,
		).toBeGreaterThanOrEqual(2);
		const ids = frozen.candidate_refs.map((row) => row.concept_scheme_id);
		result(await send("我确认当前展示的方案用于审阅。"), "scheme_review");
		await send("请重新展示当前方案");
		result(await send(`我授权候选 ${ids.join("、")} 进入优选`), "scheme_authorize_selection");
		await wire.request("session.setSandbox", { sessionId, enabled: true });
		result(await send("开始方案优选"), "selection_start");
		const proposed = await send(
			"请提交评价政策。用 torque（N·m，效益型）和 mass（kg，成本型）作指标。以用户已确认的设计目标为来源。给出成对比较提议并展示政策供我确认。",
		);
		const { presentation: policy } = result(proposed, "selection_apply") as {
			presentation: { presentation_digest: string; kind: string };
		};
		expect(policy.kind).toBe("policy");
		expect(policy.presentation_digest).toMatch(digest);
		expect(JSON.stringify(proposed.at(-1))).toContain(policy.presentation_digest);
		const ranked = await send("我确认当前评价政策");
		const { presentation: recommendation } = result(ranked, "selection_decide") as {
			presentation: {
				presentation_digest: string;
				ranking: { alternative_id: string }[];
			};
		};
		expect(recommendation.presentation_digest).toMatch(digest);
		expect(recommendation.ranking).toHaveLength(2);
		expect(JSON.stringify(ranked.at(-1))).toContain(recommendation.presentation_digest);
		const choice = recommendation.ranking.at(-1)?.alternative_id;
		if (!choice) throw new Error("Missing ranked candidate");
		const complete = await send(`我选择候选 ${choice}`);
		expect(result(complete, "selection_decide")).toMatchObject({
			phase: "completed",
			selection: {
				document: { candidate_ref: { concept_scheme_id: choice } },
				receipt: { committed: true },
			},
		});
		const chat = JSON.parse(
			readFileSync(join(E2E_DATA_DIR, "sessions", `${sessionId}.json`), "utf8"),
		);
		expect(chat.selection?.kind).toBe("active");
	} finally {
		wire.close();
		await resetApp();
		for (const path of installed) rmSync(path, { recursive: true, force: true });
	}
});

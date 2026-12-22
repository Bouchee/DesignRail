import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { resetApp } from "./fixtures/app";
import { assertDesignSkillsReady, installDesignMcp, seedDesignProject } from "./fixtures/designMcp";
import { E2E_DATA_DIR } from "./fixtures/paths";
import { E2eWire } from "./fixtures/wire";
import { allowOnce, driveTurn, openSeededSession, type TurnOptions } from "./workflows/harness";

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

test("a fresh chat keeps estimates out of selection and admits only qualified choices through Sandbox", {
	tag: "@agent",
}, async ({ page }) => {
	test.setTimeout(600_000);
	const distribution = process.env.DESIGNRAIL_E2E_DESIGN_AGENT_DIST;
	if (!distribution)
		throw new Error(
			"Set DESIGNRAIL_E2E_DESIGN_AGENT_DIST to the installed design-agent MCP distribution.",
		);
	const installed: string[] = [];

	const wire = await E2eWire.connect();
	try {
		installDesignMcp(distribution, skillNames, installed);
		const { workspaceId, sessionId, cwd } = await openSeededSession(page, wire, seedDesignProject);
		const skillsState = await wire.request("skills.state", { workspaceId });
		assertDesignSkillsReady(skillsState, [
			"requirements-workflow-host",
			"scheme-generation-workflow-host",
			"scheme-selection-workflow-host",
		]);
		const query = { sessionId, workspaceId };
		async function send(message: string, allowConfirm?: TurnOptions["allowConfirm"]) {
			const { snapshot: state, failure } = await driveTurn(
				wire,
				query,
				message,
				allowConfirm ? { allowConfirm } : {},
			);
			expect(failure).toBeNull();
			const user = state.messages.findLastIndex((item) => item.role === "user");
			expect(user).toBeGreaterThanOrEqual(0);
			return state.messages.slice(user + 1);
		}
		function review(messages: Awaited<ReturnType<typeof send>>) {
			const message = messages.at(-1);
			if (message?.role !== "assistant" || !message.workflowReview)
				throw new Error("Missing frozen review");
			return message.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("");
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

		const brief = await send(
			"设计一种旋转驱动机构。稳态输出机械功率不超过 15 W。请准备并展示需求基线，供我确认。将功率上限记录为可核验的数值硬约束，单位 W，判据为“稳态输出机械功率不超过 15 W”。",
		);
		const { presentation_id } = result(brief, "requirements_apply") as { presentation_id: string };
		expect(presentation_id).toBeTruthy();
		result(
			await send(
				"我确认当前展示的需求。",
				allowOnce("requirements_decide", { decision: "confirm", presentation_id }),
			),
			"requirements_decide",
		);
		const designed = await send(
			"请生成2个正式概念方案：电机直接驱动采用 2 N·m、5 rad/s、3 kg。电机经齿轮减速驱动采用 1 N·m、12 rad/s、2 kg。用 torque、omega、mass 作为语义键。对每个暂存候选用 scheme_calculate 计算稳态输出功率，把真实 result_ref 绑定到对应分析，并提交冻结展示。",
			allowOnce("scheme_start", { candidate_count: 2 }),
		);
		const { presentation: frozen } = result(designed, "scheme_apply") as {
			presentation: {
				presentation_digest: string;
				candidate_refs: { concept_scheme_id: string }[];
				design: { candidate_eligibility: { eligible: boolean }[] };
				check_report: {
					candidate_checks: {
						eligibility: string;
						requirement_results: {
							evidence_status: string;
							numeric_status: string;
							status: string;
						}[];
					}[];
				};
			};
		};
		expect(frozen.presentation_digest).toMatch(digest);
		expect(frozen.candidate_refs).toHaveLength(2);
		const conditional = frozen.check_report.candidate_checks.every(
			(row) => row.eligibility === "conditional",
		);
		expect(frozen.check_report.candidate_checks).toHaveLength(2);
		expect(frozen.design.candidate_eligibility.map(({ eligible }) => eligible)).toEqual(
			conditional ? [false, false] : [true, true],
		);
		if (conditional) {
			for (const row of frozen.check_report.candidate_checks) {
				expect(row.requirement_results.length).toBeGreaterThan(0);
				for (const check of row.requirement_results)
					expect(check).toMatchObject({
						status: "unknown",
						numeric_status: "satisfied",
						evidence_status: "estimate",
					});
			}
			expect(review(designed)).toContain("估算，未工程校核");
		} else {
			for (const row of frozen.check_report.candidate_checks) {
				expect(row.eligibility).toBe("eligible");
				expect(row.requirement_results.length).toBeGreaterThan(0);
				for (const check of row.requirement_results) expect(check.evidence_status).toBe("verified");
			}
		}
		expect(
			designed.filter(
				(item) =>
					item.role === "toolResult" && item.toolName === "scheme_calculate" && !item.isError,
			).length,
		).toBeGreaterThanOrEqual(2);
		const ids = frozen.candidate_refs.map((row) => row.concept_scheme_id);
		result(
			await send(
				"我确认当前展示的方案用于审阅。",
				allowOnce("scheme_review", { presentation_digest: frozen.presentation_digest }),
			),
			"scheme_review",
		);
		const redisplay = await send("请重新展示当前方案");
		expect(result(redisplay, "scheme_status")).toMatchObject({
			state: "presented",
			presentation_digest: frozen.presentation_digest,
			candidate_refs: frozen.candidate_refs,
		});
		expect(review(redisplay)).toBe(review(designed));
		const attempted = await send(
			`我授权候选 ${ids.join("、")} 进入优选`,
			allowOnce("scheme_authorize_selection", {
				presentation_digest: frozen.presentation_digest,
				candidate_ids: ids,
			}),
		);
		if (conditional) {
			expect(result(redisplay, "scheme_status")).toMatchObject({ eligible_candidate_refs: [] });
			expect(
				attempted.some(
					(item) =>
						item.role === "toolResult" &&
						item.toolName === "scheme_authorize_selection" &&
						!item.isError,
				),
			).toBe(false);
			const chat = JSON.parse(
				readFileSync(join(E2E_DATA_DIR, "sessions", `${sessionId}.json`), "utf8"),
			);
			expect(chat.scheme.state.selection).toBeUndefined();
			expect(existsSync(join(cwd, ".selection"))).toBe(false);
			return;
		}
		result(attempted, "scheme_authorize_selection");
		await wire.request("session.setSandbox", { sessionId, enabled: true });
		result(await send("开始方案优选", allowOnce("selection_start", {})), "selection_start");
		const proposed = await send(
			"请提交评价政策。用 torque（N·m，效益型）和 mass（kg，成本型）作指标。以用户已确认的设计目标为来源。给出成对比较提议并展示政策供我确认。",
		);
		const { presentation: policy } = result(proposed, "selection_apply") as {
			presentation: {
				presentation_digest: string;
				kind: string;
				policy_definition: { criteria: { name: string }[] };
			};
		};
		expect(policy.kind).toBe("policy");
		expect(policy.presentation_digest).toMatch(digest);
		const policyReview = review(proposed).replaceAll("\\", "");
		expect(policyReview).toContain("### 方案优选政策");
		expect(policy.policy_definition.criteria).toHaveLength(2);
		for (const criterion of policy.policy_definition.criteria)
			expect(policyReview).toContain(criterion.name.replace(/\s+/gu, " "));
		const ranked = await send(
			"我确认当前评价政策",
			allowOnce("selection_decide", {
				purpose: "policy",
				presentation_digest: policy.presentation_digest,
				rank: null,
			}),
		);
		const { presentation: recommendation } = result(ranked, "selection_decide") as {
			presentation: {
				presentation_digest: string;
				ranking: { alternative_id: string; rank: number }[];
				candidates: { concept_scheme_id: string; name: string }[];
			};
		};
		expect(recommendation.presentation_digest).toMatch(digest);
		expect(recommendation.ranking).toHaveLength(2);
		const rankingReview = review(ranked).replaceAll("\\", "");
		expect(rankingReview).toContain("### 方案优选排序");
		expect(recommendation.ranking.map((row) => row.alternative_id).sort()).toEqual([...ids].sort());
		for (const row of recommendation.ranking) {
			const line = rankingReview.split("\n").find((line) => line.startsWith(`${row.rank}. `));
			const candidate = recommendation.candidates.find(
				(c) => c.concept_scheme_id === row.alternative_id,
			);
			expect(candidate).toBeDefined();
			expect(line).toContain(candidate?.name.replace(/\s+/gu, " "));
		}
		const last = recommendation.ranking.at(-1);
		const choice = last?.alternative_id;
		if (!last || !choice) throw new Error("Missing ranked candidate");
		const complete = await send(
			`我选择排名第 ${last.rank} 项`,
			allowOnce("selection_decide", {
				purpose: "selection",
				presentation_digest: recommendation.presentation_digest,
				rank: last.rank,
			}),
		);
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

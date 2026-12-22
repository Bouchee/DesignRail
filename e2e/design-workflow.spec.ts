import { realpathSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { enterDefaultWorkspace, openFixtureProject, openPersistedChat } from "./fixtures/app";
import { E2E_FIXTURE_REPO } from "./fixtures/paths";
import { shot } from "./fixtures/screenshots";
import { seedWorkspaceSession } from "./fixtures/sessions";
import {
	interceptAppWire,
	playStreamReplay,
	replayFrame,
	textStreamReplay,
	toolCallReplay,
} from "./fixtures/streamReplay";

test.afterEach(async ({ page }) => {
	expect((await page.pageErrors()).map((error) => error.message)).toEqual([]);
});

test("restored design calls display user-facing states without workflow payloads", async ({
	page,
}) => {
	await openFixtureProject(page);
	const name = "Design workflow receipts";
	const calls = [
		"scheme_preview",
		"scheme_save_direction",
		"scheme_status",
		"scheme_impact",
		"selection_decide",
		"scheme_export",
	];
	const timestamp = 1700940000000;
	seedWorkspaceSession(realpathSync(E2E_FIXTURE_REPO), {
		name,
		messages: [
			{ role: "user", text: "30 m³ · 100 rpm", timestamp },
			{
				role: "assistant",
				content: calls.map((name, index) => ({
					type: "toolCall" as const,
					id: `design-${index}`,
					name,
					arguments: { preview_digest: "sha256:private" },
				})),
				stopReason: "toolUse",
				timestamp: timestamp + 1,
			},
			...calls.map((toolName, index) => ({
				role: "toolResult" as const,
				toolCallId: `design-${index}`,
				toolName,
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({
							mode: ["preview", "exploratory", "formal", "error"][index],
							selection_scope: index === 4 ? "conditional" : undefined,
							...(index === 5
								? {
										export_kind: "data_export",
										revision: 2,
										independent_review: {
											status: "pass",
											review_revision: 2,
											report_available: false,
										},
									}
								: {}),
							session_id: "session-sensitive",
							debug: "diagnostic-secret",
						}),
					},
				],
				isError: index === 3,
				timestamp: timestamp + 2 + index,
			})),
		],
	});
	await enterDefaultWorkspace(page);
	await openPersistedChat(page, name);
	const cards = page.getByTestId("design-receipt");
	await expect(cards).toHaveCount(6);
	await expect(cards.nth(5)).toContainText(/Data v2|数据第 2 版/);
	await expect(cards.nth(5)).toContainText(/Review v2|送审第 2 版/);
	await expect(cards.nth(5)).toContainText(/Report unavailable|交付件无法核验/);
	await expect(cards.nth(0)).toContainText(/Read-only preview|只读预览/);
	await expect(cards.nth(1)).toContainText(/Exploratory design|探索方案/);
	await expect(cards.nth(2)).toContainText(/Formal design|正式方案/);
	await expect(cards.nth(4)).toContainText(/Conditional ranking|条件排名/);
	await expect(cards.nth(3)).toContainText(/Could not complete|未完成/);
	await expect(page.locator("body")).not.toContainText(
		/session-sensitive|sha256:private|diagnostic-secret/,
	);
	await expect(page.getByText("30 m³ · 100 rpm", { exact: true }).first()).toBeVisible();
	await shot(page, "design-workflow", "restored");
	await page.getByTestId("open-skills").click();
	await expect(page.getByTestId("design-capabilities")).toContainText(
		/Design capabilities|设计能力/,
	);
});

test("first design preview streams once and never exposes runner data", async ({ page }) => {
	const wire = await interceptAppWire(page);
	await openFixtureProject(page);
	const name = "Design workflow preview";
	const timestamp = 1700941000000;
	const { id } = seedWorkspaceSession(realpathSync(E2E_FIXTURE_REPO), {
		name,
		messages: [{ role: "user", text: "30 m³ · 100 rpm", timestamp }],
	});
	await enterDefaultWorkspace(page);
	await openPersistedChat(page, name);
	const chat = page.getByTestId("chat-scroll").filter({ visible: true });
	await expect(chat).toBeVisible();
	const leaked: string[] = [];
	await page.exposeFunction("recordWorkflowLeak", (value: string) => leaked.push(value));
	await chat.evaluate((node) => {
		const observer = new MutationObserver(() => {
			const match = node.textContent?.match(
				/session-sensitive|sha256:private|diagnostic-secret|scheme_preview/,
			);
			if (match)
				(window as Window & { recordWorkflowLeak?: (v: string) => void }).recordWorkflowLeak?.(
					match[0],
				);
		});
		observer.observe(node, { subtree: true, childList: true, characterData: true });
	});
	const request = {
		type: "toolCall" as const,
		id: "preview-step",
		name: "scheme_preview",
		arguments: { preview_digest: "sha256:private" },
	};
	const run = "design-first";
	for (const frame of toolCallReplay(id, run, request, timestamp + 100)) wire().send(frame);
	const receipt = chat.getByTestId("design-receipt");
	await expect(receipt).toContainText(/In progress|进行中/);
	const push = replayFrame(id, run);
	wire().send(
		push({
			type: "tool_execution_end",
			toolCallId: request.id,
			toolName: request.name,
			isError: false,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							mode: "preview",
							session_id: "session-sensitive",
							debug: "diagnostic-secret",
						}),
					},
				],
			},
		}),
	);
	await expect(receipt).toContainText(/Complete|已完成/);
	wire().send(push({ type: "agent_end", messages: [], willRetry: false }));
	wire().send(push({ type: "agent_settled", terminal: null }));
	const text =
		"30 m³ 搅拌罐有两种布置可供比较。直驱减少传动环节，齿轮减速便于匹配转速。两种方案都需要复核启动转矩。";
	await playStreamReplay(wire(), textStreamReplay(id, text, timestamp + 200), 30);
	await expect(chat.getByText(text, { exact: true })).toHaveCount(1);
	await expect(receipt).toHaveCount(1);
	expect(leaked).toEqual([]);
	await shot(page, "design-workflow", "preview");
});

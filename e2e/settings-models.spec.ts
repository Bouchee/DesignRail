import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { REVIEW_AUTO_FIX_ROUNDS_PROTOCOL_VERSION, WS_CHANNELS } from "@thinkrail/contracts";
import { openWorkspaceChat } from "./fixtures/app";
import { installChannelHold } from "./fixtures/channelHold";
import { E2eWire } from "./fixtures/wire";

async function openModels(page: Page) {
	if (!(await page.getByTestId("settings-dialog").isVisible()))
		await page.getByTestId("open-settings").click();
	await page.getByTestId("settings-nav-models").click();
	await expect(page.getByTestId("settings-auto-summary")).toBeVisible();
}

test("model settings retain the accepted default and expose the Plan review controls", async ({
	page,
}) => {
	await openWorkspaceChat(page);
	await page.getByTestId("open-settings").click();
	await page.getByTestId("settings-nav-models").click();
	await expect(page.getByTestId("settings-models")).toBeVisible();
	await expect(page.getByTestId("default-model-row")).toContainText("deepseek-v4.1-flash");
	await expect(page.getByTestId("models-review-group").locator("[data-setting-row]")).toHaveCount(
		2,
	);
	await expect(page.getByTestId("settings-cache-warming")).toHaveCount(0);
	const trigger = page.getByTestId("default-model-row").getByTestId("model-selector");
	await trigger.click();
	await expect(
		page
			.getByTestId("settings-dialog")
			.getByRole("combobox", { name: "Search models…", exact: true }),
	).toBeVisible();
	const selected = page
		.getByTestId("settings-dialog")
		.locator('[data-testid="model-option"][aria-selected="true"]');
	await expect(selected).toHaveAttribute("data-model-id", "deepseek-v4.1-flash");
	await expect(selected).toBeInViewport();
	const copy = selected.getByRole("button", { name: "Copy model ID: deepseek-v4.1-flash" });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await copy.focus();
	await copy.press("Space");
	await expect(copy).toHaveAttribute("data-copied", "true");
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toBe("deepseek-v4.1-flash");
	await expect(selected).toBeVisible();
	await page.keyboard.press("Escape");
});

test("the Plan review controls and search entries require a host with fix-round support", async ({
	page,
}) => {
	await page.routeWebSocket(/\/ws(\?|$)/, (browser) => {
		const server = browser.connectToServer();
		server.onMessage((message) => {
			const frame = JSON.parse(String(message)) as {
				channel?: string;
				data: { protocolVersion: number };
			};
			if (frame.channel === WS_CHANNELS.serverWelcome) {
				frame.data.protocolVersion = REVIEW_AUTO_FIX_ROUNDS_PROTOCOL_VERSION - 1;
				browser.send(JSON.stringify(frame));
			} else browser.send(message);
		});
	});
	await page.goto("/");
	await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "connected");
	await openModels(page);
	await expect(page.getByTestId("models-review-group")).toHaveCount(0);
	await page.getByTestId("settings-search").fill("Automatic fix");
	await expect(page.getByText("No settings match “Automatic fix”.")).toBeVisible();
	await expect(
		page.locator('[data-result-id="auto-fix"], [data-result-id="auto-fix-rounds"]'),
	).toHaveCount(0);
});

test("Plan review rounds follow the switch, save from the keyboard and survive reconnect", async ({
	page,
}) => {
	let browserSocket: WebSocketRoute | undefined;
	let welcomes = 0;
	await page.routeWebSocket(/\/ws(\?|$)/, (browser) => {
		browserSocket = browser;
		const server = browser.connectToServer();
		server.onMessage((message) => {
			const frame = JSON.parse(String(message)) as { channel?: string };
			if (frame.channel === WS_CHANNELS.serverWelcome) welcomes++;
			browser.send(message);
		});
	});
	await page.goto("/");
	const connection = page.getByTestId("connection-status");
	await expect(connection).toHaveAttribute("data-status", "connected");
	const wire = await E2eWire.connect();
	const defaults = { reviewAutoFix: false, reviewAutoFixRounds: 1 };
	try {
		await wire.request("settings.update", { config: defaults });
		await openModels(page);
		const toggle = page.getByTestId("review-autofix-toggle");
		const row = page.getByTestId("review-autofix-rounds-row");
		const input = page.getByTestId("review-autofix-rounds-input");
		const reset = page.getByTestId("settings-reset-auto-fix-rounds");
		await expect(toggle).toHaveAttribute("aria-checked", "false");
		await expect(input).toHaveValue("1");
		await expect(input).toBeDisabled();
		await toggle.click();
		await expect(input).toBeEnabled();

		const search = page.getByTestId("settings-search");
		const result = page.locator('[data-result-id="auto-fix-rounds"]');
		await search.fill("Automatic fix rounds");
		await result.press("Enter");
		await expect(row).toBeFocused();
		await row.press("Enter");
		await expect(input).toBeFocused();
		await input.fill("11");
		await input.press("Enter");
		await expect(input).toHaveAttribute("aria-invalid", "true");
		await expect(reset).toHaveCount(0);
		await input.fill("5");
		await input.press("Enter");
		await expect(row).toBeFocused();
		await expect(reset).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(result).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(search).toHaveValue("");
		await toggle.click();
		await expect(input).toBeDisabled();
		await expect(input).toHaveValue("5");

		const priorWelcomes = welcomes;
		if (!browserSocket) throw new Error("Fixture browser socket did not open");
		await browserSocket.close();
		await expect.poll(() => welcomes).toBeGreaterThan(priorWelcomes);
		await expect(connection).toHaveAttribute("data-status", "connected");
		await openModels(page);
		await expect(input).toHaveValue("5");
		await expect(input).toBeDisabled();
		await page.reload();
		await expect(connection).toHaveAttribute("data-status", "connected");
		await openModels(page);
		await expect(input).toHaveValue("5");
		await expect(input).toBeDisabled();
		await toggle.click();
		await expect(input).toBeEnabled();
		await reset.click();
		await expect(input).toHaveValue("1");
		await expect(reset).toHaveCount(0);
	} finally {
		await wire.request("settings.update", { config: defaults });
		wire.close();
	}
});

test("summary timing converges on broadcast across windows and survives reopen and reload", async ({
	page,
	context,
}) => {
	const hold = await installChannelHold(page);
	await openWorkspaceChat(page);
	const wire = await E2eWire.connect();
	const peer = await context.newPage();
	let release = () => {};
	try {
		await wire.request("settings.update", { config: { autoSummaryThresholdPercent: 75 } });
		await peer.goto(page.url());
		await expect(peer.getByTestId("connection-status")).toHaveAttribute("data-status", "connected");
		await openModels(page);
		await openModels(peer);
		await expect(page.getByTestId("auto-summary-75")).toContainText("Default");
		await expect(page.getByTestId("settings-auto-summary")).toContainText("estimated");
		const frame = hold.arm("settings.changed");
		release = frame.release;
		await page.getByTestId("auto-summary-50").click();
		await frame.held;
		await expect(page.getByTestId("auto-summary-75")).toHaveAttribute("data-active", "true");
		await expect(peer.getByTestId("auto-summary-50")).toHaveAttribute("data-active", "true");
		release();
		await expect(page.getByTestId("auto-summary-50")).toHaveAttribute("data-active", "true");
		await page.getByTestId("settings-dialog").getByRole("button", { name: "Close" }).click();
		await openModels(page);
		await expect(page.getByTestId("auto-summary-50")).toHaveAttribute("data-active", "true");
		await page.reload();
		await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "connected");
		await openModels(page);
		await expect(page.getByTestId("auto-summary-50")).toHaveAttribute("data-active", "true");
		await page.getByTestId("auto-summary-90").click();
		await expect(page.getByTestId("auto-summary-90")).toHaveAttribute("data-active", "true");
		await expect(peer.getByTestId("auto-summary-90")).toHaveAttribute("data-active", "true");
	} finally {
		release();
		await wire.request("settings.update", { config: { autoSummaryThresholdPercent: 75 } });
		wire.close();
		await peer.close();
	}
});

test("summary timing disables pending writes and preserves the host choice on save failure", async ({
	page,
}) => {
	const pending = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let rejected = false;
	await page.routeWebSocket(/\/ws(\?|$)/, (browser) => {
		const server = browser.connectToServer();
		browser.onMessage((message) => {
			const frame = JSON.parse(message.toString()) as {
				id?: string;
				method?: string;
				params?: { config?: { autoSummaryThresholdPercent?: number } };
			};
			if (
				!rejected &&
				frame.id &&
				frame.method === "settings.update" &&
				frame.params?.config?.autoSummaryThresholdPercent === 50
			) {
				rejected = true;
				pending.resolve();
				void release.promise.then(() =>
					browser.send(
						JSON.stringify({ id: frame.id, ok: false, error: "Fixture settings write failed" }),
					),
				);
				return;
			}
			server.send(message);
		});
		server.onMessage((message) => browser.send(message));
	});
	await openWorkspaceChat(page);
	const wire = await E2eWire.connect();
	try {
		await wire.request("settings.update", { config: { autoSummaryThresholdPercent: 75 } });
		await openModels(page);
		await page.getByTestId("auto-summary-50").click();
		await pending.promise;
		for (const percent of [50, 75, 90])
			await expect(page.getByTestId(`auto-summary-${percent}`).getByRole("radio")).toBeDisabled();
		await expect(page.getByTestId("auto-summary-75")).toHaveAttribute("data-active", "true");
		release.resolve();
		await expect(page.getByText("Fixture settings write failed")).toBeVisible();
		await expect(page.getByTestId("auto-summary-50").getByRole("radio")).toBeEnabled();
		await expect(page.getByTestId("auto-summary-75")).toHaveAttribute("data-active", "true");
		await page.getByTestId("auto-summary-50").click();
		await expect(page.getByTestId("auto-summary-50")).toHaveAttribute("data-active", "true");
	} finally {
		release.resolve();
		await wire.request("settings.update", { config: { autoSummaryThresholdPercent: 75 } });
		wire.close();
	}
});

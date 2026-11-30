import { expect, type Page, test } from "@playwright/test";
import { resetKeybindings, setKeybindings } from "./fixtures/keybindings";
import { E2eWire } from "./fixtures/wire";

async function openSettings(page: Page, section: string) {
	await page.goto("/");
	await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "connected");
	await page.getByTestId("open-settings").click();
	await page.getByTestId(`settings-nav-${section}`).click();
}

test("search jumps to the setting and Escape returns through the results and nav", async ({
	page,
}) => {
	await openSettings(page, "appearance");
	const dialog = page.getByTestId("settings-dialog");
	const search = page.getByTestId("settings-search");
	await page.keyboard.press("s");
	await expect(search).toBeFocused();
	await search.fill("message order");
	for (const key of ["ArrowDown", "Escape", "Enter"]) {
		await search.dispatchEvent("keydown", { key, isComposing: true });
		await expect(search).toBeFocused();
		await expect(search).toHaveValue("message order");
	}
	const hit = dialog.locator('[data-result-id="message-order"]');
	await expect(hit).toContainText("Chat");
	await expect(hit.locator("mark").first()).toHaveText(/message/i);
	await page.keyboard.press("ArrowDown");
	await expect(hit).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByTestId("settings-nav-chat")).toHaveAttribute("data-active", "true");
	await expect(dialog.locator('[data-setting-id="message-order"]')).toHaveAttribute(
		"data-setting-flash",
		"",
	);
	const order = dialog.locator('[data-setting-row="message-order"]');
	await expect(order).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByTestId("chat-order-oldest-first").locator("input")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(order).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(hit).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(search).toHaveValue("");
	await expect(search).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("settings-nav-chat")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

test("search finds question previews and the code font controls inside Appearance", async ({
	page,
}) => {
	await openSettings(page, "appearance");
	const search = page.getByTestId("settings-search");
	const jump = async (query: string, id: string) => {
		await search.fill(query);
		const result = page.locator(`[data-result-id="${id}"]`);
		await expect(result).toBeVisible();
		await result.press("Enter");
	};
	await jump("Rich previews in questions", "rich-previews");
	const previews = page.locator('[data-setting-row="rich-previews"]');
	await expect(previews).toBeFocused();
	await page.keyboard.press("ArrowUp");
	await expect(page.getByTestId("extension-row-ask-user-question")).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(previews).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.locator('[data-result-id="rich-previews"]')).toBeFocused();
	await jump("Code font", "code-font");
	await expect(page.locator('[data-setting-row="code-font"]')).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(page.getByTestId("font-code-trigger")).toBeFocused();
	await expect(page.getByTestId("font-advanced-toggle")).toHaveAttribute("aria-expanded", "false");
	await jump("Code fallback fonts", "code-fallbacks");
	await expect(page.getByTestId("font-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
	await expect(page.locator('[data-setting-row="code-fallbacks"]')).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(page.getByTestId("font-code-fallbacks-add")).toBeFocused();
});

test("arrows walk from the settings nav into rows, and Delete resets the selected row", async ({
	page,
}) => {
	await openSettings(page, "chat");
	const nav = page.getByTestId("settings-nav-chat");
	const oldest = page.getByTestId("chat-order-oldest-first");
	const newest = page.getByTestId("chat-order-newest-first");
	const reset = page.getByTestId("settings-reset-message-order");
	const order = page.locator('[data-setting-row="message-order"]');
	const growth = page.locator('[data-setting-row="composer-size"]');
	await expect(nav).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(order).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(growth).toBeFocused();
	await page.keyboard.press("ArrowUp");
	await expect(order).toBeFocused();
	await expect(oldest).toHaveAttribute("data-active", "true");
	await page.keyboard.press("Enter");
	await expect(oldest.locator("input")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(newest).toHaveAttribute("data-active", "true");
	await expect(newest.locator("input")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(newest.locator("input")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(order).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(reset).toBeFocused();
	await page.keyboard.press("Delete");
	await expect(reset).toHaveCount(0);
	await expect(oldest).toHaveAttribute("data-active", "true");
	await expect(order).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(growth).toBeFocused();
});

test("Settings search, arrow aliases and reset use the current shortcuts", async ({ page }) => {
	await openSettings(page, "chat");
	const nav = page.getByTestId("settings-nav-chat");
	const search = page.getByTestId("settings-search");
	const newest = page.getByTestId("chat-order-newest-first");
	await setKeybindings(page, {
		"settings.nav.search": ["KeyQ"],
		"arrows.right": ["KeyW"],
		"settings.reset": ["KeyX"],
	});
	try {
		await expect(search).toHaveAttribute("aria-keyshortcuts", "Q");
		await page.keyboard.press("s");
		await expect(nav).toBeFocused();
		await page.keyboard.press("q");
		await expect(search).toBeFocused();
		await page.keyboard.press("Escape");
		await page.keyboard.press("w");
		await expect(page.locator('[data-setting-row="message-order"]')).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByTestId("chat-order-oldest-first").locator("input")).toBeFocused();
		await page.keyboard.press("ArrowRight");
		await expect(newest).toHaveAttribute("data-active", "true");
		await page.keyboard.press("Delete");
		await expect(newest).toHaveAttribute("data-active", "true");
		await page.keyboard.press("x");
		await expect(page.getByTestId("chat-order-oldest-first")).toHaveAttribute(
			"data-active",
			"true",
		);
	} finally {
		await resetKeybindings(page);
	}
});

test.describe("expensive settings choices", () => {
	test.afterEach(async ({ baseURL }) => {
		if (!baseURL) throw new Error("Settings keyboard fixtures require the isolated host URL");
		const wire = await E2eWire.connect(Number(new URL(baseURL).port));
		try {
			await wire.request("settings.update", { config: { locale: "system" } });
		} finally {
			wire.close();
		}
	});

	test("language arrows preview without applying and Enter applies the pending choice", async ({
		page,
	}) => {
		await openSettings(page, "language");
		const system = page.getByTestId("language-system");
		const english = page.getByTestId("language-en");
		const row = page.locator('[data-setting-row="interface-language"]');
		await expect(system).toHaveAttribute("data-active", "true");
		await page.keyboard.press("ArrowRight");
		await expect(row).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(system.locator("input")).toBeFocused();
		await page.keyboard.press("ArrowDown");
		await expect(english.locator("input")).toBeFocused();
		await expect(english).toHaveAttribute("data-pending", "true");
		await expect(system).toHaveAttribute("data-active", "true");
		await page.keyboard.press("Escape");
		await expect(system.locator("input")).toBeFocused();
		await expect(english).not.toHaveAttribute("data-pending", "true");
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Enter");
		await expect(english).toHaveAttribute("data-active", "true");
		await expect(row).toBeFocused();
		await page.keyboard.press("Delete");
		await expect(system).toHaveAttribute("data-active", "true");
	});
});

test("a valid setting draft saves once and returns to its row", async ({ page, baseURL }) => {
	if (!baseURL) throw new Error("Settings keyboard fixtures require the isolated host URL");
	const wire = await E2eWire.connect(Number(new URL(baseURL).port));
	const writes: number[] = [];
	page.on("websocket", (socket) => {
		socket.on("framesent", ({ payload }) => {
			const frame = JSON.parse(String(payload));
			const value = frame.params?.config?.questionPanelHeight;
			if (frame.method === "settings.update" && typeof value === "number") writes.push(value);
		});
	});
	try {
		await wire.request("settings.update", { config: { questionPanelHeight: 70 } });
		await openSettings(page, "chat");
		const row = page.locator('[data-setting-row="question-panel-height"]');
		const input = page.getByTestId("question-panel-height-input");
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("ArrowDown");
		await expect(row).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(input).toBeFocused();
		await input.fill("65");
		await page.keyboard.press("Enter");
		await expect(row).toBeFocused();
		await expect(row).toHaveAttribute("data-changed", "true");
		await expect(input).toHaveValue("65");
		expect(writes).toEqual([65]);
	} finally {
		await wire.request("settings.update", { config: { questionPanelHeight: 70 } });
		wire.close();
	}
});

import { expect, type Locator, type Page, test } from "@playwright/test";
import { expandDisclosure, openAppFresh, PHONE_VIEWPORT } from "./fixtures/app";

interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
	right: number;
	bottom: number;
}

async function bounds(locator: Locator): Promise<Rect> {
	return locator.evaluate((element) => {
		const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
		return { x, y, width, height, right, bottom };
	});
}

async function expectUsableHeader(
	page: Page,
	buttonIds: string[] = ["open-settings"],
): Promise<void> {
	const header = page.getByTestId("topbar");
	const actions = page.getByTestId("topbar-actions");
	await expect(header).toHaveCSS("height", "40px");
	await expect(
		header.locator('button:not([data-testid="topbar-actions"] *, [data-testid="scope-context"] *)'),
	).toHaveCount(0);
	const headerBox = await bounds(header);
	const actionsBox = await bounds(actions);
	const logoBox = await bounds(page.getByTestId("brand-logo"));
	expect(headerBox.x).toBe(0);
	expect(headerBox.y).toBe(0);
	expect(headerBox.width).toBe(page.viewportSize()?.width);
	expect(logoBox.width).toBe(32);
	expect(logoBox.height).toBe(32);
	expect(logoBox.x).toBeGreaterThanOrEqual(headerBox.x);
	expect(actionsBox.right).toBeLessThanOrEqual(headerBox.right);
	expect(logoBox.right).toBeLessThanOrEqual(actionsBox.x);
	expect(actionsBox.y).toBeGreaterThanOrEqual(headerBox.y);
	expect(actionsBox.bottom).toBeLessThanOrEqual(headerBox.bottom);
	for (const testId of buttonIds) {
		const button = actions.getByTestId(testId);
		await expect(button).toBeInViewport({ ratio: 1 });
		const box = await bounds(button);
		expect(box.x).toBeGreaterThanOrEqual(actionsBox.x);
		expect(box.right).toBeLessThanOrEqual(actionsBox.right);
		expect(box.y).toBeGreaterThanOrEqual(actionsBox.y);
		expect(box.bottom).toBeLessThanOrEqual(actionsBox.bottom);
	}
}

async function headerColors(page: Page): Promise<{ actual: string; expected: string }> {
	return page.getByTestId("topbar").evaluate((header) => {
		const probe = document.createElement("div");
		probe.style.backgroundColor = "var(--container-header-bg)";
		document.body.append(probe);
		const expected = getComputedStyle(probe).backgroundColor;
		probe.remove();
		return { actual: getComputedStyle(header).backgroundColor, expected };
	});
}

async function selectOppositeAppearanceTheme(page: Page): Promise<string> {
	await expandDisclosure(page.getByTestId("theme-toggle"));
	const selected = page.locator('[data-testid^="theme-option-"][data-active="true"]');
	const originalTheme = await selected.getAttribute("data-theme-id");
	const appearance = await selected.getAttribute("data-appearance");
	if (!originalTheme) throw new Error("No selected theme");
	await page
		.locator(
			`[data-testid^="theme-option-"][data-appearance="${appearance === "light" ? "dark" : "light"}"]`,
		)
		.first()
		.click();
	return originalTheme;
}

test("ordinary browsers have a fixed themed header", async ({ page }) => {
	await openAppFresh(page);
	const header = page.getByTestId("topbar");
	await expect(page.getByTestId("update-ready")).toHaveCount(0);
	await expectUsableHeader(page);
	expect((await bounds(page.getByTestId("welcome-shell-layout"))).y).toBe(40);
	const initialColors = await headerColors(page);
	expect(initialColors.actual).toBe(initialColors.expected);

	await page.getByTestId("open-settings").click();
	await expect(page.getByTestId("settings-dialog")).toBeVisible();
	await expect(page.getByTestId("settings-nav-updates")).toHaveCount(0);
	await page.getByTestId("settings-nav-appearance").click();
	const originalTheme = await selectOppositeAppearanceTheme(page);
	await expect(header).not.toHaveCSS("background-color", initialColors.actual);
	const changedColors = await headerColors(page);
	expect(changedColors.actual).toBe(changedColors.expected);
	await expect(header).toHaveCSS("height", "40px");
	await page.getByTestId(`theme-option-${originalTheme}`).click();
	await expect(header).toHaveCSS("background-color", initialColors.actual);
	await page.getByTestId("settings-dialog").getByRole("button", { name: "Close" }).click();
	await expect(page.getByTestId("settings-dialog")).toBeHidden();

	await page.setViewportSize(PHONE_VIEWPORT);
	await expectUsableHeader(page);
	await page.getByTestId("open-settings").click();
	await expect(page.getByTestId("settings-dialog")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("settings-dialog")).toBeHidden();
});

import { expect, type Page, test } from "@playwright/test";
import { openAppFresh } from "./fixtures/app";

async function expectSettingsTooltip(page: Page, text: string): Promise<void> {
	await page.getByTestId("open-settings").hover();
	await expect(page.getByRole("tooltip")).toHaveText(text);
	await page.mouse.move(0, 0);
}

test("the browser binds no Settings shortcut", async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(Navigator.prototype, "platform", { get: () => "Linux x86_64" });
	});
	await openAppFresh(page);
	await expectSettingsTooltip(page, "Settings");
	await page.locator("body").click();
	const prevented = await page.evaluate(() => {
		const event = new KeyboardEvent("keydown", {
			key: ",",
			code: "Comma",
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		document.body.dispatchEvent(event);
		return event.defaultPrevented;
	});
	expect(prevented).toBe(false);
	await page.keyboard.press("Control+Comma");
	await expect(page.getByTestId("settings-dialog")).toHaveCount(0);
});

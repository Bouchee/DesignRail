import { expect, test } from "@playwright/test";

test("settings shows the Local GitHub status block and degrades gh gracefully", async ({
	page,
}) => {
	await page.goto("/");
	await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "connected");

	await page.getByTestId("open-settings").click();
	const dialog = page.getByTestId("settings-dialog");
	await expect(dialog).toBeVisible();

	await page.getByTestId("settings-nav-github").click();
	await expect(dialog).toContainText("Local GitHub");

	const status = page.getByTestId("settings-gh-status");
	await expect(status).toHaveAttribute("data-connected", "false");
	await expect(status).toContainText("Not connected");
	const refresh = page.getByTestId("settings-gh-refresh");
	await refresh.click();
	await expect(status).toHaveAttribute("data-connected", "false");
	await expect(refresh).toBeEnabled();
	await refresh.focus();

	await page.keyboard.press("Escape");
	await expect(dialog.locator('[data-setting-row="github-cli"]')).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("settings-nav-github")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

test("a gh that couldn't confirm its account reads as a failed check in Settings, not as signed out", async ({
	page,
}) => {
	await page.routeWebSocket(/\/ws(\?|$)/, (browser) => {
		const server = browser.connectToServer();
		browser.onMessage((message) => {
			const frame = JSON.parse(String(message));
			if (frame.method === "github.authStatus") {
				browser.send(
					JSON.stringify({
						id: frame.id,
						ok: true,
						result: { connected: false, unverified: true },
					}),
				);
			} else server.send(message);
		});
	});
	await page.goto("/");
	await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "connected");
	await page.getByTestId("open-settings").click();
	await page.getByTestId("settings-nav-github").click();

	const status = page.getByTestId("settings-gh-status");
	await expect(status).toContainText("Couldn't check the GitHub CLI");
	await expect(status).not.toHaveAttribute("data-connected");
	await expect(status).not.toContainText("Not connected");
});

test("a toast over Settings can be dismissed without closing Settings, and Escape still closes Settings", async ({
	page,
	context,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.goto("/");
	await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "connected");
	await page.getByTestId("open-settings").click();
	const dialog = page.getByTestId("settings-dialog");
	await page.getByTestId("settings-nav-language").click();
	await dialog.getByRole("button", { name: "Copy path" }).click();
	const copied = page.getByTestId("toast").filter({ hasText: "Folder path copied" });
	await expect(copied).toBeVisible();

	await copied.locator("button").click();
	await expect(copied).toBeHidden();
	await expect(dialog).toBeVisible();

	const copyPath = dialog.getByRole("button", { name: "Copy path" });
	await copyPath.click();
	await expect(copied).toBeVisible();
	await expect(copyPath).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog.getByTestId("language-folder")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("settings-nav-language")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import type { Workspace } from "@thinkrail/contracts";
import { WORKSPACE_ATTACHMENTS_DIR } from "@thinkrail/shared/paths";
import { loadPersistedWorkspaces, openFixtureProject, openWorkspaceChat } from "./fixtures/app";
import { E2E_DATA_DIR } from "./fixtures/paths";
import { E2eWire } from "./fixtures/wire";

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

function textFile(name: string, content = name) {
	return { name, mimeType: "text/plain", buffer: Buffer.from(content) };
}

function attachedPath(workspace: Workspace, path: string): string {
	return join(workspace.worktreePath, WORKSPACE_ATTACHMENTS_DIR, path);
}

async function checkFile(workspace: Workspace, name: string, content: string): Promise<void> {
	await expect
		.poll(() => {
			const path = attachedPath(workspace, name);
			return existsSync(path) ? readFileSync(path, "utf8") : null;
		})
		.toBe(content);
}

function userMessage(page: Page, marker: string): Locator {
	return page.locator('[data-testid="chat-message"][data-role="user"]', { hasText: marker });
}

async function fixtureDialog(page: Page): Promise<Locator> {
	await openFixtureProject(page);
	await page.getByTestId("add-workspace").first().click();
	const dialog = page.getByTestId("new-workspace-dialog");
	await expect(dialog).toBeVisible();
	return dialog;
}

test("picked files use distinct workspace paths and images retain their own chip", async ({
	page,
}) => {
	const workspace = await openWorkspaceChat(page);
	const chooser = page.waitForEvent("filechooser");
	await page.getByTestId("prompt-attach-files").click();
	await (await chooser).setFiles([
		textFile("图纸 A.txt", "first"),
		textFile("图纸 A.txt", "second"),
		{ name: "pixel.png", mimeType: "image/png", buffer: PNG },
	]);
	await expect(page.getByTestId("prompt-attachment")).toHaveCount(2);
	await expect(page.getByTestId("composer-image")).toHaveCount(1);
	expect(existsSync(attachedPath(workspace, "图纸 A.txt"))).toBe(false);
	await page.getByTestId("chat-input").fill("Attachment pair fixture");
	await page.getByTestId("chat-send").click();
	const message = userMessage(page, "Attachment pair fixture");
	await expect(message).toContainText(`${WORKSPACE_ATTACHMENTS_DIR}/图纸 A.txt`);
	await expect(message).toContainText(`${WORKSPACE_ATTACHMENTS_DIR}/图纸 A-2.txt`);
	await checkFile(workspace, "图纸 A.txt", "first");
	await checkFile(workspace, "图纸 A-2.txt", "second");
	const wire = await E2eWire.connect();
	try {
		const snapshot = await wire.request("artifacts.list", { workspaceId: workspace.id });
		expect(
			snapshot.artifacts.filter(({ path }) => path.startsWith(WORKSPACE_ATTACHMENTS_DIR)),
		).toEqual([]);
	} finally {
		wire.close();
	}
});

test("cancelling an upload keeps the draft and releases files already copied", async ({ page }) => {
	const workspace = await openWorkspaceChat(page);
	const { promise: pending, resolve: resume } = Promise.withResolvers<void>();
	await page.route("**/attachments/slow.txt?*", async (route) => {
		await pending;
		await route.abort().catch(() => undefined);
	});
	const composer = page.getByTestId("chat-composer");
	await composer
		.getByTestId("prompt-file-input")
		.setInputFiles([textFile("first.txt"), textFile("slow.txt")]);
	const input = composer.getByTestId("chat-input");
	await input.fill("Keep the draft on cancel");
	await composer.getByTestId("chat-send").click();
	try {
		await checkFile(workspace, "first.txt", "first.txt");
		await expect(composer.getByTestId("prompt-uploading")).toBeVisible();
		await expect(input).toHaveAttribute("readonly", "");
		await composer.getByRole("button", { name: "Cancel upload" }).click();
		await expect(composer.getByTestId("prompt-uploading")).toHaveCount(0);
	} finally {
		resume();
	}
	await expect.poll(() => existsSync(attachedPath(workspace, "first.txt"))).toBe(false);
	await expect(input).toHaveValue("Keep the draft on cancel");
	await expect(composer.getByTestId("prompt-attachment")).toHaveCount(2);
	await expect(userMessage(page, "Keep the draft on cancel")).toHaveCount(0);
	await page.unroute("**/attachments/slow.txt?*");
	await composer.getByTestId("chat-send").click();
	await expect(userMessage(page, "Keep the draft on cancel")).toContainText("slow.txt");
	await checkFile(workspace, "first.txt", "first.txt");
	await checkFile(workspace, "slow.txt", "slow.txt");
});

test("file paste and drop stay with their chat draft while a second chat is open", async ({
	page,
}) => {
	await openWorkspaceChat(page);
	const tabs = page.locator('[data-testid="editor-tab"][data-kind="chat"]');
	const input = page.getByTestId("chat-input");
	await input.evaluate((el) => {
		const paste = new DataTransfer();
		paste.items.add(new File(["paste"], "pasted.txt", { type: "text/plain" }));
		el.dispatchEvent(
			new ClipboardEvent("paste", { clipboardData: paste, bubbles: true, cancelable: true }),
		);
		const drop = new DataTransfer();
		drop.items.add(new File(["drop"], "dropped.txt", { type: "text/plain" }));
		el.dispatchEvent(
			new DragEvent("drop", { dataTransfer: drop, bubbles: true, cancelable: true }),
		);
	});
	await expect(page.getByTestId("prompt-attachment")).toHaveText(["pasted.txt", "dropped.txt"]);
	await page.getByTestId("new-chat").first().click();
	await expect(tabs).toHaveCount(2);
	await expect(page.getByTestId("prompt-attachment")).toHaveCount(0);
	await tabs.first().click();
	await expect(page.getByTestId("prompt-attachment")).toHaveText(["pasted.txt", "dropped.txt"]);
});

test("an attachment-only worktree kickoff imports staged bytes into the selected new worktree", async ({
	page,
}) => {
	const dialog = await fixtureDialog(page);
	await dialog
		.getByTestId("prompt-file-input")
		.setInputFiles(textFile("kickoff.txt", "stamped payload"));
	await expect(dialog.getByTestId("prompt-attachment")).toHaveCount(1);
	await dialog.getByTestId("create-workspace").click();
	await expect(dialog).toBeHidden();
	await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 25_000 });
	const workspaceId = await page.getByTestId("chat-view").getAttribute("data-chat-workspace");
	const workspace = loadPersistedWorkspaces().find(({ id }) => id === workspaceId);
	if (!workspace) throw new Error("the created worktree is missing");
	expect(workspace.kind).not.toBe("default");
	const names = readdirSync(attachedPath(workspace, ""), { recursive: true, encoding: "utf8" });
	const payload = names.find((name) => name.endsWith("/kickoff.txt"));
	if (!payload) throw new Error("the kickoff attachment is missing");
	await checkFile(workspace, payload, "stamped payload");
	await expect(userMessage(page, "Attached files")).toContainText(
		`${WORKSPACE_ATTACHMENTS_DIR}/${payload}`,
	);
});

for (const target of ["default", "chat"] as const) {
	test(`the ${target} kickoff sends direct attachments from its own folder`, async ({ page }) => {
		const dialog = await fixtureDialog(page);
		await dialog.getByTestId(`ws-target-${target}`).click();
		await dialog.getByTestId("ws-prompt").fill(`${target} attachment fixture`);
		await dialog
			.getByTestId("prompt-file-input")
			.setInputFiles(textFile(`${target}.txt`, "kickoff body"));
		await dialog.getByTestId("create-workspace").click();
		await expect(dialog).toBeHidden();
		await expect(userMessage(page, `${target} attachment fixture`)).toContainText(
			`${WORKSPACE_ATTACHMENTS_DIR}/${target}.txt`,
		);
		const workspaceId = await page.getByTestId("chat-view").getAttribute("data-chat-workspace");
		const rows: Workspace[] =
			target === "chat"
				? JSON.parse(readFileSync(join(E2E_DATA_DIR, "chats.json"), "utf8")).chats
				: loadPersistedWorkspaces();
		const workspace = rows.find(({ id }) => id === workspaceId);
		if (!workspace) throw new Error("the selected conversation workspace is missing");
		expect(workspace.kind).toBe(target);
		await checkFile(workspace, `${target}.txt`, "kickoff body");
	});
}

import { expect, test } from "@playwright/test";
import {
	type SessionEventPayload,
	type SessionStateRecord,
	WS_CHANNELS,
} from "@thinkrail/contracts";
import { openWorkspaceChat } from "./fixtures/app";
import { interceptAppWire, textStreamReplay } from "./fixtures/streamReplay";
import { E2eWire } from "./fixtures/wire";

test("a running chat starts its clock from late host state and removes it on settlement", async ({
	page,
}) => {
	await page.clock.install();
	const browser = await interceptAppWire(page);
	await openWorkspaceChat(page);
	const sessionId = await page.getByTestId("chat-view").getAttribute("data-chat-session");
	const host = await E2eWire.connect(Number(new URL(page.url()).port));
	let initial: SessionStateRecord | undefined;
	try {
		initial = (await host.request("session.stateList", {})).find(
			(row) => row.sessionId === sessionId,
		);
	} finally {
		host.close();
	}
	if (!initial) throw new Error("The open chat has no host state");

	const idle = initial;
	const sendState = (record: SessionStateRecord) =>
		browser().send(JSON.stringify({ channel: WS_CHANNELS.sessionState, data: record }));
	const begin = (timestamp: number) => {
		const [start, ...remaining] = textStreamReplay(
			idle.sessionId,
			"Working on the drawing.",
			timestamp,
		).steps;
		const first = start?.[0];
		if (!start || !first) throw new Error("Missing replay start");
		const { runId } = (JSON.parse(first) as { data: SessionEventPayload }).data;
		for (const frame of start) browser().send(frame);
		const active: SessionStateRecord = {
			...idle,
			state: { ...idle.state, execution: "running", runId },
		};
		sendState(active);
		return {
			publishStart: () =>
				sendState({ ...active, state: { ...active.state, runStartedAt: timestamp } }),
			settle: () => {
				for (const frame of remaining.flat()) browser().send(frame);
				sendState(idle);
			},
		};
	};
	const indicator = page.getByTestId("stream-indicator");
	const elapsed = indicator.getByTestId("stream-elapsed");
	const startedAt = Date.now() + 1000;
	await page.clock.pauseAt(startedAt);
	const firstRun = begin(startedAt);
	await expect(indicator).toBeVisible();
	await expect(elapsed).toHaveCount(0);

	await page.clock.fastForward(8000);
	firstRun.publishStart();
	await expect(elapsed).toHaveText("(8s)");
	await expect(elapsed).toHaveAttribute("aria-hidden", "true");
	await page.clock.runFor(1000);
	await expect(elapsed).toHaveText("(9s)");

	firstRun.settle();
	await expect(indicator).toHaveCount(0);

	const secondRun = begin(startedAt + 9000);
	secondRun.publishStart();
	await expect(indicator).toBeVisible();
	await expect(elapsed).toHaveCount(0);
	await page.clock.runFor(2000);
	await expect(elapsed).toHaveText("(2s)");
	secondRun.settle();
	await expect(indicator).toHaveCount(0);
});

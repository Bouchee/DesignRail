import type { Page } from "@playwright/test";
import type { WsParams } from "@thinkrail/contracts";

export async function recordFileManagerReveals(page: Page) {
	const reveals: WsParams<"fs.reveal">[] = [];
	await page.routeWebSocket(/\/ws(\?|$)/, (browser) => {
		const host = browser.connectToServer();
		browser.onMessage((message) => {
			if (typeof message === "string") {
				const frame = JSON.parse(message) as {
					id?: string;
					method?: string;
					params?: WsParams<"fs.reveal">;
				};
				if (frame.id && frame.method === "fs.reveal" && frame.params) {
					reveals.push(frame.params);
					browser.send(JSON.stringify({ id: frame.id, ok: true, result: { ok: true } }));
					return;
				}
			}
			host.send(message);
		});
		host.onMessage((message) => browser.send(message));
	});
	return reveals;
}

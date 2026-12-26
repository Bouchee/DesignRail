import { expect, test } from "bun:test";
import {
	CHAT_ATTACHMENTS_ROUTE,
	IMAGES_ROUTE,
	SPEECH_SOCKET_ROUTE,
	USER_FONTS_ROUTE,
	WORKSPACE_VIEW_ROUTE,
} from "@thinkrail/contracts";
import { BLOB_ROUTE, FILES_ROUTE } from "./panels/resourcePane";

test("every host route the app composes is proxied by the Vite dev server", () => {
	const port = "31245";
	const result = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			'import config from "../vite.config.ts"; console.log(JSON.stringify(config({ command: "serve", mode: "development" }).server.proxy))',
		],
		{ cwd: import.meta.dir, env: { ...process.env, THINKRAIL_PORT: port } },
	);
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	const proxy = JSON.parse(result.stdout.toString());
	for (const route of ["/ws", SPEECH_SOCKET_ROUTE]) {
		expect(proxy[route]).toMatchObject({ target: `ws://localhost:${port}`, ws: true });
	}
	for (const route of [
		FILES_ROUTE,
		BLOB_ROUTE,
		USER_FONTS_ROUTE,
		CHAT_ATTACHMENTS_ROUTE,
		IMAGES_ROUTE,
		WORKSPACE_VIEW_ROUTE,
	]) {
		expect(proxy[route.replace(/\/$/, "")]).toMatchObject({
			target: `http://localhost:${port}`,
		});
	}
});

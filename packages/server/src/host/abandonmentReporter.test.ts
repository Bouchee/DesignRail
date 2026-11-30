import { expect, test } from "bun:test";
import { createAbandonmentReporter } from "./abandonmentReporter";
import { RequestReplayCache } from "./requestReplayCache";

test("reports ACK and resume abandonment once per interval by method", async () => {
	const debug: string[] = [];
	const warnings: string[] = [];
	const reporter = createAbandonmentReporter({
		debug: (message) => debug.push(message),
		warn: (message) => warnings.push(message),
	});
	const cache = new RequestReplayCache<string>();
	const held = Promise.withResolvers<string>();
	const first = cache.run("page", "a", "a", () => held.promise, "git.status");
	const second = cache.run("page", "b", "b", () => held.promise, "git.status");
	const third = cache.run("page", "c", "c", () => held.promise, "dialog.pickDirectory");
	reporter.flush();
	reporter.record(cache.acknowledge("page", ["a"]));
	reporter.record(cache.retain("page", []));
	reporter.record(cache.acknowledge("page", ["a"]));

	expect(debug).toEqual([
		"requests abandoned before their handlers settled: git.status ×1",
		"requests abandoned before their handlers settled: git.status ×1, dialog.pickDirectory ×1",
	]);
	expect(warnings).toEqual([]);
	reporter.flush();
	reporter.flush();
	expect(warnings).toEqual(["abandoned request summary: git.status ×2, dialog.pickDirectory ×1"]);

	held.resolve("settled");
	expect(await Promise.all([first, second, third])).toEqual(["settled", "settled", "settled"]);
	await cache.drain();
	reporter.record(["git.status"]);
	reporter.flush();
	expect(warnings[1]).toBe("abandoned request summary: git.status ×1");
});

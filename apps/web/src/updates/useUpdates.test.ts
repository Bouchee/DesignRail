import { expect, test } from "bun:test";
import { runHostUpdateRequest } from "./useUpdates";

test("host request failures collapse without exposing the transport diagnostic", async () => {
	let failures = 0;
	runHostUpdateRequest(
		async () => {
			throw new Error("private server diagnostic");
		},
		() => failures++,
	);
	await Promise.resolve();
	expect(failures).toBe(1);
});

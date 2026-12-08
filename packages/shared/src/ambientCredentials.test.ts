import { expect, test } from "bun:test";
import { stripAmbientModelCredentials } from "./ambientCredentials";

test("ambient credential removal is case-insensitive", () => {
	const env: NodeJS.ProcessEnv = {
		aNtHrOpIc_ApI_kEy: "secret",
		AwS_pRoFiLe: "developer",
		UNRELATED_E2E_ENV: "preserved",
	};
	expect(stripAmbientModelCredentials(env)).toBe(env);
	expect(env).toEqual({ UNRELATED_E2E_ENV: "preserved" });
});

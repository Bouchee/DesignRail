import { expect, test } from "bun:test";
import { AMBIENT_MODEL_CREDENTIAL_ENV_NAMES } from "@thinkrail/shared/ambientCredentials";

test("the server preload removes every ambient model credential", () => {
	const ambient = new Set<string>(AMBIENT_MODEL_CREDENTIAL_ENV_NAMES);
	expect(Object.keys(process.env).filter((name) => ambient.has(name.toUpperCase()))).toEqual([]);
});

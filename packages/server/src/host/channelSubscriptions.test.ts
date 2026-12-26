import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

async function sourceFiles(): Promise<string[]> {
	const files: string[] = [];
	for await (const path of new Bun.Glob("**/*.ts").scan({ cwd: root })) {
		if (!path.endsWith(".test.ts")) files.push(join(root, path));
	}
	return files;
}

const nativePublishCall = /(?<!\.\.)\.\s*publish\s*(?:\?\.\s*)?\(/;

test("the push guard distinguishes a member call from a spread of a local result", () => {
	expect(nativePublishCall.test("({ ...publish(result) })")).toBe(false);
	expect(nativePublishCall.test("server.publish(channel, message)")).toBe(true);
	expect(nativePublishCall.test("server?.publish?.(channel, message)")).toBe(true);
	expect(nativePublishCall.test("({ ...server.publish(result) })")).toBe(true);
});

test("no push bypasses the per-socket sender that closes a client past the buffer limit", async () => {
	const files = await sourceFiles();
	const nativePublishes = files.filter((file) =>
		nativePublishCall.test(readFileSync(file, "utf8")),
	);
	expect(nativePublishes).toEqual([]);
});

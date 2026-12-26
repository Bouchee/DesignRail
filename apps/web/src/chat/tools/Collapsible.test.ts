import { expect, test } from "bun:test";
import { countLines } from "./Collapsible";

test.each([
	["", 0],
	["hello", 1],
	["a\nb\nc", 3],
	["a\nb\n", 2],
	["a\n", 1],
	["a\n\nb", 3],
])("countLines(%j) = %d", (text, count) => {
	expect(countLines(text)).toBe(count);
});

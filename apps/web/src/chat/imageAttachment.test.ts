import { describe, expect, test } from "bun:test";
import { fitWithin, MAX_ATTACHMENT_EDGE } from "./imageAttachment";

describe("fitWithin", () => {
	test.each([
		[800, 600, 800, 600],
		[1568, 1568, 1568, 1568],
		[3136, 1568, 1568, 784],
		[4000, 3000, 1568, 1176],
		[1568, 3136, 784, 1568],
		[3000, 4000, 1176, 1568],
	])("fits %d×%d within 1568 without upscaling", (w, h, width, height) => {
		expect(fitWithin(w, h, 1568)).toEqual({ width, height });
	});

	test("rounds fractional results to whole pixels", () => {
		const { width, height } = fitWithin(3023, 1701, 1568);
		expect(width).toBe(1568);
		expect(height).toBe(882);
	});

	test("never collapses an extreme aspect ratio to zero", () => {
		const { width, height } = fitWithin(100_000, 10, 1568);
		expect(width).toBe(1568);
		expect(height).toBeGreaterThanOrEqual(1);
	});

	test("the exported default edge is Claude's 1568px standard-tier long edge", () => {
		expect(MAX_ATTACHMENT_EDGE).toBe(1568);
	});
});

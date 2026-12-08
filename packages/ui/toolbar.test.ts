import { expect, test } from "bun:test";
import { toolbarStep } from "./toolbar";

test("horizontal toolbar movement wraps and reaches both endpoints", () => {
	expect(toolbarStep("ArrowRight", 2, 3, "horizontal")).toBe(0);
	expect(toolbarStep("ArrowLeft", 0, 3, "horizontal")).toBe(2);
	expect(toolbarStep("Home", 1, 3, "horizontal")).toBe(0);
	expect(toolbarStep("End", 1, 3, "horizontal")).toBe(2);
	expect(toolbarStep("ArrowDown", 0, 3, "horizontal")).toBeNull();
});

test("vertical toolbar movement uses the vertical arrows and yields with no destination", () => {
	expect(toolbarStep("ArrowDown", 2, 3, "vertical")).toBe(0);
	expect(toolbarStep("ArrowUp", 0, 3, "vertical")).toBe(2);
	expect(toolbarStep("ArrowLeft", 0, 3, "vertical")).toBeNull();
	expect(toolbarStep("Tab", 0, 3, "vertical")).toBeNull();
	expect(toolbarStep("Home", -1, 3, "vertical")).toBeNull();
	expect(toolbarStep("End", 0, 1, "vertical")).toBeNull();
});

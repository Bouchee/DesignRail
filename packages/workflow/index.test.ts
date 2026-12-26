import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { WORKFLOW_RULE } from "./index.ts";

function skillFile(path: string) {
	return readFileSync(new URL(`./skills/${path}`, import.meta.url), "utf8");
}

test("the SDK rule points to the router and its PR workflow is installed", () => {
	expect(WORKFLOW_RULE).toContain("choosing-a-workflow");
	expect(skillFile("choosing-a-workflow/SKILL.md")).toContain("shipping-a-pr");
	const skill = skillFile("shipping-a-pr/SKILL.md");
	const phases = new Set(
		Array.from(skill.matchAll(/^\|[^|\n]+\|\s*`([\w-]+\.md)`\s*\|/gm), (row) => row[1]),
	);
	expect(phases).toEqual(
		new Set([
			"creating.md",
			"syncing.md",
			"body.md",
			"screenshots.md",
			"checks.md",
			"review-comments.md",
		]),
	);
	for (const phase of phases) {
		expect(skillFile(`shipping-a-pr/${phase}`).trim()).not.toBe("");
	}
});

test("the PR checks query requests the merge inputs and covers all GitHub merge states", () => {
	const checks = skillFile("shipping-a-pr/checks.md");
	const fields = checks.match(/gh pr view [^`\n]*--json ([\w,]+)/)?.[1]?.split(",");
	expect(fields).toEqual(expect.arrayContaining(["mergeStateStatus", "isDraft", "reviewDecision"]));
	const states = Array.from(checks.matchAll(/^- ((?:`[A-Z_]+`[^`\n]*)+)/gm)).flatMap(([heading]) =>
		Array.from(heading.matchAll(/`([A-Z_]+)`/g), (state) => state[1]),
	);
	expect(states.sort()).toEqual([
		"BEHIND",
		"BLOCKED",
		"CLEAN",
		"DIRTY",
		"HAS_HOOKS",
		"UNKNOWN",
		"UNSTABLE",
	]);
});

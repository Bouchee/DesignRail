import { expect, test } from "bun:test";
import type { SkillCatalogEntry } from "@thinkrail/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { DesignCapabilities } from "./SkillsDialog";

function entry(name: string, fields: Partial<SkillCatalogEntry> = {}): SkillCatalogEntry {
	return {
		name,
		group: "application",
		decision: "load",
		gated: false,
		sourceInfo: { path: "", source: "", scope: "user", origin: "top-level" },
		...fields,
	};
}
function statuses(entries: SkillCatalogEntry[]) {
	return Array.from(
		renderToStaticMarkup(<DesignCapabilities entries={entries} />).matchAll(/<dd>(.*?)<\/dd>/g),
		(m) => m[1],
	);
}
const scheme = "scheme-generation-workflow-host";
test("MCP installations report independent review without the mechanical-design Skill", () => {
	expect(
		statuses([
			entry("requirements-workflow-host"),
			entry(scheme, { reviewAvailable: true }),
			entry("scheme-selection-workflow-host", { workflowIssue: "sandbox" }),
		]),
	).toEqual(["Enabled", "Enabled", "Sandbox supervisor requires Python", "Enabled"]);
	expect(statuses([entry(scheme, { reviewAvailable: false })])).toEqual([
		"Not installed",
		"Enabled",
		"Not installed",
		"Not installed",
	]);
});
test("service, project trust and disabled states never imply readiness", () => {
	expect(
		statuses([
			entry("requirements-workflow-host", { workflowIssue: "service" }),
			entry(scheme, { workflowIssue: "trust", reviewAvailable: true }),
			entry("scheme-selection-workflow-host", { decision: "disabled" }),
		]),
	).toEqual([
		"Engineering service unavailable",
		"Requires project trust",
		"Disabled",
		"Requires project trust",
	]);
	expect(statuses([entry(scheme, { group: "project", reviewAvailable: true })])).not.toContain(
		"Enabled",
	);
});

test("selection still requires a Sandbox check after service discovery", () => {
	const name = "scheme-selection-workflow-host";
	expect(statuses([entry(name)])[2]).toBe("Sandbox check at startup");
	expect(statuses([entry(name, { workflowIssue: "missing-entry" })])[2]).toBe(
		"Required service entry missing or incompatible",
	);
});

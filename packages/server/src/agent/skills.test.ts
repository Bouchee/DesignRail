import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { designCatalogVersion } from "./designMcp";
import { admissionContextFor } from "./skillAdmission";
import {
	formatSkillsForPrompt,
	listProjectAliasSkillNames,
	listSkillCatalog,
	listSkillCommands,
	loadSkillInventory,
	parseSkillBlock,
	readSkillBody,
	type SkillLoadOptions,
	setBundledSkillPaths,
} from "./skills";

let root: string;
let cwd: string;
let options: SkillLoadOptions;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "designrail-skills-"));
	cwd = join(root, "project");
	mkdirSync(cwd);
	options = {
		applicationDir: join(root, "data"),
		homeDir: join(root, "home"),
		env: {},
		bundledPaths: [],
	};
});
afterEach(() => {
	setBundledSkillPaths(undefined);
	rmSync(root, { recursive: true, force: true });
});
function write(path: string, contents: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}
function skill(path: string, name: string, metadata = "") {
	write(
		path,
		`---\nname: ${name}\ndescription: Instructions for ${name}\n${metadata}---\n\nBody for ${name}.\n`,
	);
}
const entries = (
	trusted = false,
	resourceTrust: "granted" | "untrusted" = "untrusted",
	acknowledgedSkills: string[] = [],
) =>
	loadSkillInventory(
		cwd,
		admissionContextFor({ trusted, resourceTrust, acknowledgedSkills }),
		options,
	);

test("application resource trust and external project alias acknowledgements remain distinct", async () => {
	skill(join(cwd, ".designrail/skills/native/SKILL.md"), "native");
	skill(join(cwd, ".agents/skills/shared/SKILL.md"), "shared");
	skill(join(cwd, ".claude/skills/alias/SKILL.md"), "alias");
	const decisions = (
		trusted: boolean,
		resources: "granted" | "untrusted",
		acknowledged: string[] = [],
	) =>
		Object.fromEntries(
			entries(trusted, resources, acknowledged).entries.map(({ catalog }) => [
				catalog.name,
				catalog.decision,
			]),
		);
	expect(decisions(false, "untrusted")).toEqual({
		native: "untrusted",
		shared: "untrusted",
		alias: "untrusted",
	});
	expect(decisions(true, "untrusted", ["alias"])).toEqual({
		native: "untrusted",
		shared: "untrusted",
		alias: "load",
	});
	expect(decisions(false, "granted")).toEqual({
		native: "load",
		shared: "load",
		alias: "untrusted",
	});
	expect(decisions(true, "granted")).toEqual({
		native: "load",
		shared: "load",
		alias: "pending-ack",
	});
	expect(await listProjectAliasSkillNames(cwd, options)).toEqual(["alias"]);
});

test("personal external and plugin roots remain opt-in and cannot shadow admitted names while off", () => {
	skill(join(root, "home/.claude/skills/pdf/SKILL.md"), "pdf");
	skill(join(cwd, ".github/skills/pdf/SKILL.md"), "pdf");
	const context = admissionContextFor({ trusted: true, acknowledgedSkills: ["pdf"] });
	const off = loadSkillInventory(cwd, context, options).entries;
	expect(off.map(({ catalog }) => [catalog.name, catalog.decision, catalog.group])).toEqual([
		["pdf", "load", "project"],
	]);
	const on = loadSkillInventory(cwd, { ...context, enabledGroups: ["personal"] }, options).entries;
	expect(on.map(({ catalog }) => [catalog.name, catalog.decision, catalog.group])).toEqual([
		["pdf", "load", "personal"],
	]);
});

test("manual Skills stay out of model listings while available as explicit commands", async () => {
	skill(join(root, "data/skills/manual/SKILL.md"), "manual", "disable-model-invocation: true\n");
	const inventory = entries().entries;
	expect(inventory[0]?.catalog.manualOnly).toBe(true);
	expect(formatSkillsForPrompt(inventory.map(({ skill }) => skill))).toBe("");
	expect(
		(await listSkillCommands(cwd, admissionContextFor(undefined), options)).map(({ name }) => name),
	).toEqual(["skill:manual"]);
});

test("nested content parses YAML, ignores undeclared markdown and reports invalid metadata", () => {
	write(join(root, "data/skills/README.md"), "# Readme");
	write(join(root, "data/skills/bad/SKILL.md"), "---\nname: [unterminated\n---\n");
	write(join(root, "data/skills/empty/SKILL.md"), "---\nname: empty\n---\n");
	write(
		join(root, "data/skills/nested/deep/SKILL.md"),
		"---\nname: deep\ndescription: >\n  Multiple\n  lines\n---\nBody.",
	);
	const inventory = entries();
	expect(inventory.entries.map(({ skill }) => skill.name)).toEqual(["deep"]);
	expect(inventory.entries[0]?.skill.description).toBe("Multiple lines\n");
	expect(inventory.diagnostics.map(({ code }) => code).sort()).toEqual([
		"invalid-frontmatter",
		"missing-description",
	]);
	const parsed = inventory.entries[0]?.skill;
	if (!parsed) throw new Error("Missing parsed Skill");
	expect(readSkillBody(parsed)).toBe("Body.");
});

test("resource roots on ancestors are gated and HOME .agents remains personal", () => {
	skill(join(root, ".agents/skills/ancestor/SKILL.md"), "ancestor");
	skill(join(root, "home/.agents/skills/personal/SKILL.md"), "personal");
	expect(entries().entries.map(({ catalog }) => [catalog.name, catalog.decision])).toEqual([
		["personal", "load"],
		["ancestor", "untrusted"],
	]);
	expect(
		entries(false, "granted").entries.map(({ catalog }) => [catalog.name, catalog.decision]),
	).toEqual([
		["personal", "load"],
		["ancestor", "load"],
	]);
});

test("a symlink cannot add outside content or turn an admitted Skill into an outside read", () => {
	const allowed = join(root, "data/skills");
	skill(join(allowed, "safe/SKILL.md"), "safe");
	skill(join(root, "outside/evil/SKILL.md"), "evil");
	symlinkSync(join(root, "outside"), join(allowed, "escape"));
	const inventory = entries();
	expect(inventory.entries.map(({ skill }) => skill.name)).toEqual(["safe"]);
	expect(inventory.diagnostics).toContainEqual({
		path: join(allowed, "escape"),
		code: "outside-root",
	});
	const safe = inventory.entries[0]?.skill;
	if (!safe) throw new Error("Missing admitted Skill");
	expect(readSkillBody(safe)).toBe("Body for safe.");
	rmSync(safe.filePath);
	symlinkSync(join(root, "outside/evil/SKILL.md"), safe.filePath);
	expect(() => readSkillBody(safe)).toThrow("declared source root");
	renameSync(allowed, join(root, "old-skills"));
	symlinkSync(join(root, "outside"), allowed);
	mkdirSync(join(root, "outside/safe"));
	writeFileSync(join(root, "outside/safe/SKILL.md"), "secret");
	expect(() => readSkillBody(safe)).toThrow("declared source root");
});

test("Skill expansion identifies the selected name and trailing user request", () => {
	expect(
		parseSkillBlock('  <skill name="pdf" location="/a/SKILL.md">Body</skill>\nFill it.'),
	).toEqual({ name: "pdf", userMessage: "Fill it." });
	expect(parseSkillBlock("ordinary request")).toBeUndefined();
});

test("default content roots retain bundled workflow, TODO, spec and host Skills", () => {
	const inventory = loadSkillInventory(cwd, admissionContextFor(undefined), {
		applicationDir: join(root, "data"),
		homeDir: join(root, "home"),
		env: {},
	});
	const admitted = inventory.entries
		.filter(({ catalog }) => catalog.decision === "load")
		.map(({ skill }) => skill.name);
	for (const name of ["choosing-a-workflow", "todos", "spec-graph", "managing-mcp-servers"])
		expect(admitted).toContain(name);
	const mcp = inventory.entries.find(({ skill }) => skill.name === "managing-mcp-servers")?.skill;
	if (!mcp) throw new Error("Missing bundled MCP instructions");
	expect(readSkillBody(mcp)).toContain(".designrail/mcp.json");
	expect(readSkillBody(mcp)).not.toContain(".pi/");
});

test("staged launchers select physical host Skills and ignore unregistered extension content", () => {
	const stage = join(root, "staged-skills");
	skill(join(stage, "host/staged/SKILL.md"), "staged-host");
	skill(join(stage, "extensions/web-access/librarian/SKILL.md"), "staged-extension");
	setBundledSkillPaths(stage);
	const stagedOptions = {
		applicationDir: join(root, "data"),
		homeDir: join(root, "home"),
		env: {},
	};
	const inventory = loadSkillInventory(cwd, admissionContextFor(undefined), stagedOptions);
	expect(inventory.entries.map(({ skill }) => skill.name)).toEqual(["staged-host"]);
	expect(
		inventory.entries.every(({ skill }) => skill.filePath.startsWith(realpathSync(stage))),
	).toBe(true);
	const disabled = loadSkillInventory(cwd, admissionContextFor(undefined), {
		...stagedOptions,
		disabledExtensions: new Set(["web-access"]),
	});
	expect(disabled.entries.map(({ skill }) => skill.name)).toEqual(["staged-host"]);
});

test("workflow catalog reports native installation problems without invoking Skill code", async () => {
	const app = join(root, "data");
	const host = "requirements-workflow-host";
	const path = join(app, "skills", host);
	const inspect = async () =>
		(await listSkillCatalog(cwd, admissionContextFor({ resourceTrust: "granted" }), options)).find(
			(row) => row.name === host,
		);
	skill(join(path, "SKILL.md"), host, 'metadata:\n  version: "3.0.4"\n');
	expect((await inspect())?.workflowIssue).toBe("version");
	skill(join(path, "SKILL.md"), host, 'metadata:\n  version: "3.0.5"\n');
	expect((await inspect())?.workflowIssue).toBe("dependency");
	skill(
		join(app, "skills/json-exporter/SKILL.md"),
		"json-exporter",
		'metadata:\n  version: "1.1.0"\n',
	);
	write(join(app, "skills/json-exporter/scripts/json_exporter.py"), "raise SystemExit(1)");
	expect((await inspect())?.workflowIssue).toBe("service");
});

test("same-name project Skill cannot advertise a native workflow", async () => {
	const host = "scheme-generation-workflow-host";
	skill(join(cwd, ".designrail/skills", host, "SKILL.md"), host, 'metadata:\n  version: "6.2.0"\n');
	const catalog = await listSkillCatalog(
		cwd,
		admissionContextFor({ trusted: true, resourceTrust: "granted" }),
		options,
	);
	expect(catalog.find((row) => row.name === host)?.workflowIssue).toBe("location");
});

test("untrusted and disabled workflows do not launch an application service", async () => {
	const app = join(root, "data");
	const name = "requirements-workflow-host";
	skill(join(app, "skills", name, "SKILL.md"), name, 'metadata:\n  version: "3.0.5"\n');
	skill(
		join(app, "skills/json-exporter/SKILL.md"),
		"json-exporter",
		'metadata:\n  version: "1.1.0"\n',
	);
	write(join(app, "skills/json-exporter/scripts/json_exporter.py"), "raise SystemExit(1)");
	const entry = join(app, "design-mcp/design-mcp");
	write(entry, "#!/bin/sh\n/usr/bin/touch launched\n");
	chmodSync(entry, 0o700);
	const rows = await listSkillCatalog(cwd, admissionContextFor(undefined), options);
	expect(rows.find((row) => row.name === name)?.workflowIssue).toBe("trust");
	const disabled = await listSkillCatalog(
		cwd,
		admissionContextFor({ resourceTrust: "granted", disabledSkills: [name] }),
		options,
	);
	expect(disabled.find((row) => row.name === name)?.decision).toBe("disabled");
	expect(existsSync(join(cwd, "launched"))).toBe(false);
});

const installed = process.env.DESIGN_MCP_TEST_DATA;
test.skipIf(!installed || process.platform === "win32")(
	"catalog uses the trusted service without a system interpreter and isolates sandbox and review diagnostics",
	async () => {
		if (!installed) throw new Error("Missing MCP test installation");
		const app = join(root, "data");
		for (const folder of ["skills", "design-mcp", "distribution"])
			cpSync(join(installed, folder), join(app, folder), { recursive: true });
		const req = "requirements-workflow-host",
			scheme = "scheme-generation-workflow-host",
			selection = "scheme-selection-workflow-host";
		const inspect = async (env: NodeJS.ProcessEnv = {}) =>
			new Map(
				(
					await listSkillCatalog(cwd, admissionContextFor({ resourceTrust: "granted" }), {
						...options,
						env,
					})
				).map((row) => [row.name, row]),
			);
		const initial = await inspect();
		expect(initial.get(req)?.decision).toBe("load");
		expect(initial.get(req)?.workflowIssue).toBeUndefined();
		expect(initial.get(scheme)?.decision).toBe("load");
		expect(initial.get(scheme)?.workflowIssue).toBeUndefined();
		expect(initial.get(scheme)?.reviewAvailable).toBe(false);
		if (initial.has(selection)) expect(initial.get(selection)?.workflowIssue).toBe("sandbox");
		expect(readdirSync(cwd)).toEqual([]);
		const entry = join(app, "design-mcp/design-mcp");
		if (initial.has(selection)) {
			const server = join(app, "design-mcp/server.py");
			const source = readFileSync(server, "utf8");
			const listing = "return list(operations.tools.values())";
			expect(source).toContain(listing);
			writeFileSync(
				server,
				source.replace(
					listing,
					`operations.tools["selection_start"].inputSchema["properties"].pop("expected_input_digest")
        operations.tools["scheme_status"].annotations.readOnlyHint=False
        ${listing}`,
				),
			);
			const old = await inspect();
			expect(old.get(selection)?.workflowIssue).toBe("missing-entry");
			expect(old.get(scheme)?.workflowIssue).toBe("missing-entry");
			expect(old.get(req)?.workflowIssue).toBeUndefined();
			writeFileSync(server, source);
		}
		const sibling = join(app, "skills/json-exporter/scripts/json_exporter.py");
		renameSync(sibling, `${sibling}.off`);
		const partial = await inspect(process.env);
		expect(partial.get(req)?.workflowIssue).toBe("dependency");
		expect(partial.get(scheme)?.workflowIssue).toBeUndefined();
		if (initial.has(selection) && Bun.which("python3"))
			expect(partial.get(selection)?.workflowIssue).toBeUndefined();
		renameSync(`${sibling}.off`, sibling);
		const runner = join(app, "skills", req, "scripts/requirements_runner.py");
		renameSync(runner, `${runner}.off`);
		const review = join(app, "design-review-distribution");
		write(
			join(review, "distribution/active-skills.json"),
			JSON.stringify({ catalog_version: designCatalogVersion, skills: [] }),
		);
		for (const name of ["agents-sdk.mjs", "core.mjs", "review.mjs", "review-prompt.txt"])
			write(join(review, "design-review", name), "fixture");
		const missing = await inspect();
		expect(missing.get(req)?.workflowIssue).toBe("missing-entry");
		expect(missing.get(scheme)?.reviewAvailable).toBe(true);
		expect(missing.get(scheme)?.workflowIssue).toBeUndefined();
		const module = join(review, "design-review/review.mjs");
		renameSync(module, `${module}.off`);
		symlinkSync(`${module}.off`, module);
		renameSync(entry, `${entry}.off`);
		const unavailable = await inspect(process.env);
		expect(unavailable.get(scheme)?.reviewAvailable).toBe(false);
		expect(unavailable.get(req)?.workflowIssue).toBe("service");
		expect(unavailable.get(scheme)?.workflowIssue).toBe("service");
	},
	15000,
);

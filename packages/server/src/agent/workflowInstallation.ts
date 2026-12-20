import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { SkillCatalogEntry } from "@thinkrail/contracts";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { runBounded } from "../subprocess";
import type { Skill } from "./skills";

type Minimum = [number, number, number];
const hosts = new Map<string, { minimum: Minimum; script: string; dependencies: string[] }>([
	[
		"requirements-workflow-host",
		{ minimum: [3, 0, 5], script: "requirements_runner.py", dependencies: ["json-exporter"] },
	],
	[
		"scheme-generation-workflow-host",
		{
			minimum: [3, 5, 0],
			script: "scheme_runner.py",
			dependencies: ["fbs-transformer", "scheme-constraint-checker"],
		},
	],
	[
		"scheme-selection-workflow-host",
		{
			minimum: [1, 2, 0],
			script: "selection_runner.py",
			dependencies: [
				"freeze-evaluation-policy",
				"evaluate-design-alternatives",
				"decompose-solution-structure",
			],
		},
	],
]);

const dependencies = new Map<string, { version: Minimum; scripts: string[] }>([
	["json-exporter", { version: [1, 1, 0], scripts: ["json_exporter.py"] }],
	["fbs-transformer", { version: [2, 2, 0], scripts: ["design_semantics.py"] }],
	["scheme-constraint-checker", { version: [2, 2, 0], scripts: ["check_constraints.py"] }],
	["freeze-evaluation-policy", { version: [1, 0, 0], scripts: ["freeze_evaluation_policy.py"] }],
	[
		"evaluate-design-alternatives",
		{
			version: [1, 0, 0],
			scripts: ["rank_alternatives.py", "build_measurement_set.py", "evaluation_domain_guard.py"],
		},
	],
	["decompose-solution-structure", { version: [1, 0, 0], scripts: ["validate_selection.py"] }],
]);

export function workflowPython(env: Readonly<Record<string, string | undefined>> = process.env) {
	const path = (env.PATH ?? env.Path ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
	const python =
		path && Bun.which(process.platform === "win32" ? "python" : "python3", { PATH: path });
	if (!python)
		throw new Error("Install CPython 3.13.18 or later and add it to the DesignRail host PATH");
	return realpathSync(python);
}

export function requireWorkflowVersion(root: string, name: string, minimum: Minimum) {
	const header = readFileSync(join(root, "SKILL.md"), "utf8").match(
		/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/,
	)?.[1];
	const metadata = z
		.object({ metadata: z.object({ version: z.string() }) })
		.safeParse(header && parseYaml(header));
	const version = metadata.success ? metadata.data.metadata.version : "unknown";
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	const [major, minor, patch] = minimum;
	if (
		!match ||
		Number(match[1]) !== major ||
		Number(match[2]) < minor ||
		(Number(match[2]) === minor && Number(match[3]) < patch)
	)
		throw new Error(
			`${name} installed version ${version}; requires ${minimum.join(".")} or later in major version ${major}.`,
		);
}

function file(path: string) {
	try {
		return realpathSync(path) === path && statSync(path).isFile();
	} catch {
		return false;
	}
}

export function reviewRoot(directory: string) {
	if (!lstatSync(directory).isDirectory()) throw new Error("Invalid installed design review root.");
	const root = realpathSync(directory);
	const manifest = join(root, "distribution/active-skills.json");
	for (const path of [
		manifest,
		...["agents-sdk.mjs", "core.mjs", "review.mjs", "review-prompt.txt"].map((name) =>
			join(root, "design-review", name),
		),
	]) {
		if (!file(path)) throw new Error("Invalid installed design review distribution.");
	}
	const catalog = JSON.parse(readFileSync(manifest, "utf8"));
	if (catalog.catalog_version !== "2.2.0" || !Array.isArray(catalog.skills))
		throw new Error("Invalid installed design review distribution.");
	return root;
}

export async function workflowCatalog(
	entries: { skill: Skill; catalog: SkillCatalogEntry }[],
	applicationDir: string,
	env: Readonly<Record<string, string | undefined>>,
) {
	const rows = entries.map((entry) => entry.catalog);
	if (!rows.some((row) => hosts.has(row.name) || row.name === "mechanical-design")) return rows;
	let root: string;
	try {
		root = realpathSync(applicationDir);
	} catch {
		root = applicationDir;
	}
	const local = (skill: Skill) => skill.filePath === join(root, "skills", skill.name, "SKILL.md");
	const available = new Set(
		entries
			.filter(({ skill, catalog }) => catalog.decision === "load" && local(skill))
			.map(({ skill }) => skill.name),
	);
	function dependencyReady(name: string) {
		const dep = dependencies.get(name);
		if (!dep || !available.has(name)) return false;
		const directory = join(root, "skills", name);
		try {
			requireWorkflowVersion(directory, name, dep.version);
			return dep.scripts.every((script) => file(join(directory, "scripts", script)));
		} catch {
			return false;
		}
	}
	let pythonReady = false;
	if ([...available].some((name) => hosts.has(name))) {
		try {
			const result = await runBounded(
				[
					workflowPython(env),
					"-I",
					"-S",
					"-B",
					"-c",
					"import sys, sysconfig; sys.exit(not (sys.implementation.name == 'cpython' and sys.version_info >= (3,13,18,'final',0) and not sysconfig.get_config_var('Py_GIL_DISABLED')))",
				],
				{ cwd: root, env: { PATH: env.PATH }, timeoutMs: 3000, maxOutputBytes: 1024 },
			);
			pythonReady = result.ok;
		} catch {
			pythonReady = false;
		}
	}
	for (const { skill, catalog } of entries) {
		if (catalog.decision !== "load") continue;
		if (skill.name === "mechanical-design" && local(skill)) {
			try {
				reviewRoot(join(root, "design-review-distribution"));
				catalog.reviewAvailable = true;
			} catch {
				catalog.reviewAvailable = false;
			}
		}
		const host = hosts.get(skill.name);
		if (!host) continue;
		if (!local(skill)) {
			catalog.workflowIssue = "location";
			continue;
		}
		try {
			requireWorkflowVersion(skill.baseDir, skill.name, host.minimum);
		} catch {
			catalog.workflowIssue = "version";
			continue;
		}
		if (!file(join(skill.baseDir, "scripts", host.script))) catalog.workflowIssue = "missing-entry";
		else if (!host.dependencies.every(dependencyReady)) catalog.workflowIssue = "dependency";
		else if (!pythonReady) catalog.workflowIssue = "python";
	}
	return rows;
}

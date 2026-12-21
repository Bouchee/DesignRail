import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type { SkillCatalogEntry } from "@thinkrail/contracts";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { runBounded } from "../subprocess";
import { designCatalogVersion, inspectDesignService } from "./designMcp";
import type { Skill } from "./skills";

type Minimum = [number, number, number];
const hosts = new Map<string, { minimum: Minimum; dependencies: string[] }>([
	["requirements-workflow-host", { minimum: [3, 0, 5], dependencies: ["json-exporter"] }],
	[
		"scheme-generation-workflow-host",
		{
			minimum: [5, 0, 0],
			dependencies: ["fbs-transformer", "scheme-constraint-checker"],
		},
	],
	[
		"scheme-selection-workflow-host",
		{
			minimum: [1, 2, 0],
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

export function selectionSupervisorPython(
	env: Readonly<Record<string, string | undefined>> = process.env,
) {
	const path = (env.PATH ?? env.Path ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
	const python =
		path && Bun.which(process.platform === "win32" ? "python" : "python3", { PATH: path });
	if (!python)
		throw new Error("Sandbox selection requires a trusted Python 3 on the DesignRail host PATH");
	return realpathSync(python);
}

function requireWorkflowVersion(root: string, name: string, minimum: Minimum) {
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

export function requireHostVersion(root: string, name: string) {
	const host = hosts.get(name);
	if (host) requireWorkflowVersion(root, name, host.minimum);
}

export function requireWorkflowDependencies(root: string, name: string) {
	for (const sibling of hosts.get(name)?.dependencies ?? [])
		requireWorkflowDependency(root, sibling);
}

export function requireWorkflowDependency(root: string, sibling: string) {
	const dep = dependencies.get(sibling);
	if (!dep) throw new Error("Unknown workflow dependency");
	const directory = join(dirname(root), sibling);
	for (const relative of ["SKILL.md", ...dep.scripts.map((script) => `scripts/${script}`)]) {
		if (!file(join(directory, relative)))
			throw new Error(
				`The workflow installation is missing trusted ${sibling}/${relative}. Reinstall the workflow distribution.`,
			);
	}
	requireWorkflowVersion(directory, sibling, dep.version);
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
	if (catalog.catalog_version !== designCatalogVersion || !Array.isArray(catalog.skills))
		throw new Error("Invalid installed design review distribution.");
	return root;
}

export function reviewAvailable(directory: string) {
	try {
		reviewRoot(directory);
		return true;
	} catch {
		return false;
	}
}

export async function workflowCatalog(
	entries: { skill: Skill; catalog: SkillCatalogEntry }[],
	applicationDir: string,
	cwd: string,
	trusted: boolean,
	env: Readonly<Record<string, string | undefined>>,
) {
	const rows = entries.map((entry) => entry.catalog);
	if (!rows.some((row) => hosts.has(row.name))) return rows;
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
	let service: ReadonlySet<string> | null | undefined;
	for (const { skill, catalog } of entries) {
		const host = hosts.get(skill.name);
		if (!host || catalog.decision !== "load") continue;
		if (!local(skill)) {
			catalog.workflowIssue = "location";
			continue;
		}
		if (!trusted) {
			catalog.workflowIssue = "trust";
			continue;
		}
		if (skill.name === "scheme-generation-workflow-host")
			catalog.reviewAvailable = reviewAvailable(join(root, "design-review-distribution"));
		try {
			requireHostVersion(skill.baseDir, skill.name);
		} catch {
			catalog.workflowIssue = "version";
			continue;
		}
		if (!host.dependencies.every((name) => available.has(name))) {
			catalog.workflowIssue = "dependency";
			continue;
		}
		try {
			requireWorkflowDependencies(skill.baseDir, skill.name);
		} catch {
			catalog.workflowIssue = "dependency";
			continue;
		}
		if (service === undefined) service = await inspectDesignService(root, cwd).catch(() => null);
		if (!service) catalog.workflowIssue = "service";
		else if (!service.has(skill.name)) catalog.workflowIssue = "missing-entry";
		else if (skill.name === "scheme-selection-workflow-host") {
			try {
				if (process.platform !== "darwin" && process.platform !== "linux")
					throw new Error("Unsupported sandbox");
				const result = await runBounded(
					[
						selectionSupervisorPython(env),
						"-I",
						"-S",
						"-B",
						"-c",
						"import ctypes, hashlib, hmac, json, select, signal, socket, subprocess",
					],
					{ cwd: root, env: { PATH: env.PATH }, timeoutMs: 3000, maxOutputBytes: 1024 },
				);
				if (!result.ok) catalog.workflowIssue = "sandbox";
			} catch {
				catalog.workflowIssue = "sandbox";
			}
		}
	}
	return rows;
}

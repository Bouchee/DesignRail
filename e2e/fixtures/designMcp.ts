import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SkillCatalogEntry } from "@thinkrail/contracts";
import { E2E_DATA_DIR } from "./paths";

export function seedDesignProject(cwd: string) {
	writeFileSync(join(cwd, ".gitignore"), "/.design-tasks/\n", { flag: "wx" });
}

export function installDesignMcp(
	bundle: string,
	skills: readonly string[],
	installed: string[],
	dataDir: string = E2E_DATA_DIR,
) {
	mkdirSync(join(dataDir, "skills"), { recursive: true });
	for (const folder of [
		...skills.map((name) => join("skills", name)),
		"distribution",
		"design-mcp",
	]) {
		const target = join(dataDir, folder);
		cpSync(join(bundle, folder), target, { recursive: true, force: false, errorOnExist: true });
		installed.push(target);
	}
}

export function assertDesignSkillsReady(
	skills: readonly SkillCatalogEntry[],
	required: readonly string[],
	options: { requireReview?: boolean } = {},
): void {
	for (const name of required) {
		const entry = skills.find((skill) => skill.name === name);
		if (entry?.decision !== "load" || entry.workflowIssue !== undefined) {
			throw new Error(
				`Engineering skill ${name} is not ready: ${
					!entry
						? "missing"
						: entry.decision !== "load"
							? `decision=${entry.decision}`
							: `workflowIssue=${entry.workflowIssue}`
				}`,
			);
		}
		if (
			options.requireReview &&
			name === "scheme-generation-workflow-host" &&
			!entry.reviewAvailable
		) {
			throw new Error(`Engineering skill ${name} is missing review capability`);
		}
	}
}

import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { dataDir } from "../persistence";
import {
	designService,
	type ExplorationOperation,
	type RequirementsOperation,
	type SchemeOperation,
} from "./designMcp";
import type { ToolGrant } from "./sdkTools";
import { readAdmittedSkill, type SkillToolOptions } from "./skillTools";
import { requireWorkflowVersion, workflowPython } from "./workflowInstallation";

export { workflowPython };

export type WorkflowReview = (
	| { workflow: "scheme" | "impact" }
	| {
			workflow: "requirements";
			targets: Record<string, string>;
	  }
	| {
			workflow: "selection";
			kind: "policy" | "recommendation";
			runId: string;
	  }
) & {
	id: string;
	markdown: string;
	applyCallId?: string | undefined;
};

export const workflowScratchPrefix = ".workflow-input-";

export function applicationWorkflowSkill(options: SkillToolOptions, name: string) {
	try {
		const skill = readAdmittedSkill(options, name, null);
		const root = join(realpathSync(dataDir()), "skills", name);
		if (skill.path === join(root, "SKILL.md")) return { root, guidance: skill.text };
	} catch {
		options.assertActive();
		options.signal.throwIfAborted();
	}
	throw new Error(`Install and enable ${name} in the DesignRail application skills directory.`);
}

export function createWorkflowHost(
	grant: ToolGrant,
	skills: SkillToolOptions,
	enableDesign = false,
) {
	let busy = false;

	function assertActive(signal?: AbortSignal) {
		grant.assertActive();
		signal?.throwIfAborted();
		if (!skills.admission().resourceTrusted) throw new Error("Project resources are not trusted");
	}

	async function perform<Result>(
		signal: AbortSignal | undefined,
		operation: () => Promise<Result>,
	) {
		assertActive(signal);
		if (busy) throw new Error("Wait for the previous engineering workflow tool to finish");
		busy = true;
		try {
			return await operation();
		} finally {
			busy = false;
		}
	}

	function installed(name: string, minimum?: [number, number, number]) {
		const skill = applicationWorkflowSkill(skills, name);
		if (minimum) requireWorkflowVersion(skill.root, name, minimum);
		return skill;
	}

	function script(skill: string, name: string): string {
		const path = join(installed(skill).root, "scripts", name);
		if (realpathSync(path) !== path || !statSync(path).isFile())
			throw new Error(`Reinstall the application Skill containing ${name}.`);
		return path;
	}

	async function withScratch<Result>(action: (relativePath: string) => Promise<Result>) {
		assertActive();
		const directory = mkdtempSync(join(realpathSync(grant.cwd), workflowScratchPrefix));
		try {
			return await action(basename(directory));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	const service = enableDesign ? designService(grant, assertActive) : undefined;
	function readDesign(name: "design_capabilities" | "scheme_draft_contract", signal?: AbortSignal) {
		return perform(signal, async () => {
			if (!service) throw new Error("Engineering MCP unavailable in this session");
			return service.read(name, signal);
		});
	}
	function requirements(
		name: RequirementsOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		if (!service || !busy) throw new Error("Requirements must run inside an authorized workflow");
		return service.requirements(name, args, signal);
	}
	function exploration(
		name: ExplorationOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		if (!service || !busy) throw new Error("Exploration must run inside an authorized workflow");
		return service.exploration(name, args, signal);
	}
	function scheme(name: SchemeOperation, args: Record<string, unknown>, signal?: AbortSignal) {
		if (!service || !busy) throw new Error("Schemes must run inside an authorized workflow");
		return service.scheme(name, args, signal);
	}
	return {
		scheme,
		exploration,
		requirements,
		grant,
		assertActive,
		perform,
		installed,
		script,
		withScratch,
		readDesign,
		closeDesign: async () => service?.close(),
	};
}

export type WorkflowHost = ReturnType<typeof createWorkflowHost>;

import { realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataDir } from "../persistence";
import {
	designService,
	type ExplorationOperation,
	type RequirementsOperation,
	type SchemeOperation,
	type SpecialistOperation,
} from "./designMcp";
import type { ToolGrant } from "./sdkTools";
import { readAdmittedSkill, type SkillToolOptions } from "./skillTools";
import { requireHostVersion } from "./workflowInstallation";
import { inlineObject } from "./workflowJson";
import { workflowTool } from "./workflowTool";

const specialists = [
	["agitator_calculate", "calculate-agitator-design", "Run an independent agitator calculation."],
	[
		"pressure_vessel_design",
		"pressure-vessel-design",
		"Run an independent pressure vessel calculation.",
	],
	[
		"catalog_query",
		"design-knowledge-retriever",
		"Search the engineering catalog or read a catalog source.",
	],
	["handbook_query", "design-knowledge-retriever", "Discover handbook tables or query rows."],
] as const satisfies ReadonlyArray<readonly [SpecialistOperation, string, string]>;

export type WorkflowReview = (
	| { workflow: "scheme" | "impact" }
	| {
			workflow: "requirements";
			targets: Record<string, string>;
	  }
	| {
			workflow: "selection";
			approvalSummary: string;
			kind: "policy" | "recommendation";
			runId: string;
	  }
) & {
	id: string;
	markdown: string;
	applyCallId?: string | undefined;
};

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

	function installed(name: string) {
		const skill = applicationWorkflowSkill(skills, name);
		requireHostVersion(skill.root, name);
		return skill;
	}

	const service = enableDesign ? designService(grant, assertActive) : undefined;
	function readDesign(
		name: "design_capabilities" | "scheme_draft_contract",
		signal?: AbortSignal,
		mode?: "exploratory" | "formal",
	) {
		return perform(signal, async () => {
			if (!service) throw new Error("Engineering MCP unavailable in this session");
			return service.read(name, signal, mode);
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
		readDesign,
		specialistTools(admitted: (skill: string) => boolean) {
			if (!service) return [];
			return specialists
				.filter(([, skill]) => admitted(skill))
				.map(([name, skill, description]) =>
					workflowTool({
						name,
						description: `${description} Read ${skill} with skill_read for the input_json object. Check domain status. Independent results do not verify formal constraints.`,
						parameters: z.strictObject({
							input_json: z
								.string()
								.min(2)
								.max(1024 * 1024),
						}),
						errorFunction: null,
						execute: ({ input_json }, _, details) =>
							perform(details?.signal, async () => {
								applicationWorkflowSkill(skills, skill);
								const result = await service.specialist(
									name,
									inlineObject(input_json),
									details?.signal,
								);
								applicationWorkflowSkill(skills, skill);
								return result.data;
							}),
					}),
				);
		},
		closeDesign: async () => service?.close(),
	};
}

export type WorkflowHost = ReturnType<typeof createWorkflowHost>;

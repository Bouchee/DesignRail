import { relative, sep } from "node:path";
import {
	isValidTemplateName,
	type TemplateInfo,
	type TemplateReadLocation,
	type WsParams,
} from "@thinkrail/contracts";
import { z } from "zod";
import { admissionContextFor, listSkillCommands, previewProjectSkillRoots } from "../agent";
import { listProjects } from "../projects";
import { getConfig } from "../settings";
import {
	getTemplate,
	listTemplates,
	PROJECT_TEMPLATE_ROOT,
	type TemplateDirs,
	templateDirs,
} from "../templates";
import { getWorkspace, isChatsContainer, withRefResourcePreview } from "../workspaces";

const parseRef = z.string().min(1).max(1024);

function projectForResources(projectId: string) {
	const project = listProjects().find((candidate) => candidate.id === projectId);
	if (!project) throw new Error(`Unknown project: ${projectId}`);
	return project;
}

function gitResourcePath(directory: string, commit: string, path: string): string {
	return `${commit}:${relative(directory, path).split(sep).join("/")}`;
}

function includesSkillMetadata(path: string): boolean {
	if (path.split("/").includes("node_modules")) return false;
	return path.endsWith("/SKILL.md") || (!path.includes("/") && path.endsWith(".md"));
}

export async function listProjectSkillCommands({ projectId, baseRef }: WsParams<"skill.list">) {
	const project = projectForResources(projectId);
	const config = getConfig();
	const admission = admissionContextFor(project, {}, config.otherAgentSkills);
	const options = { disabledExtensions: new Set(config.disabledExtensions) };
	if (baseRef === undefined) return listSkillCommands(project.path, admission, options);
	if (isChatsContainer(project)) throw new Error("Only repository projects have a base branch");
	const roots = previewProjectSkillRoots(admission).map((path) => ({
		path,
		includes: includesSkillMetadata,
	}));
	return withRefResourcePreview(
		project.path,
		parseRef.parse(baseRef),
		roots,
		async (cwd, commit) => {
			const current = projectForResources(projectId);
			if (current.path !== project.path)
				throw new Error("Project changed during the base branch preview");
			const liveConfig = getConfig();
			const commands = await listSkillCommands(
				project.path,
				admissionContextFor(current, {}, liveConfig.otherAgentSkills),
				{
					disabledExtensions: new Set(liveConfig.disabledExtensions),
					projectPreviewRoot: cwd,
				},
			);
			return commands.map((command) => {
				const { sourceInfo } = command;
				if (sourceInfo.scope !== "project") return command;
				return {
					...command,
					sourceInfo: {
						...sourceInfo,
						path: gitResourcePath(cwd, commit, sourceInfo.path),
						...(sourceInfo.baseDir
							? { baseDir: gitResourcePath(cwd, commit, sourceInfo.baseDir) }
							: {}),
					},
				};
			});
		},
	);
}

function readTemplatesAt<T>(
	params: TemplateReadLocation,
	read: (dirs: TemplateDirs, describePath?: (path: string) => string) => T,
	name?: string,
): T | Promise<T> {
	const { workspaceId, projectId, baseRef } = params;
	if (workspaceId !== undefined && projectId !== undefined)
		throw new Error("Template reads accept either workspaceId or projectId, not both");
	if (baseRef !== undefined && projectId === undefined)
		throw new Error("Template reads at a base branch require projectId");
	if (workspaceId !== undefined) return read(templateDirs(getWorkspace(workspaceId).worktreePath));
	if (projectId === undefined) return read(templateDirs());
	const project = projectForResources(projectId);
	if (baseRef === undefined) return read(templateDirs(project.path));
	if (isChatsContainer(project)) throw new Error("Only repository projects have a base branch");
	return withRefResourcePreview(
		project.path,
		parseRef.parse(baseRef),
		[
			{
				path: PROJECT_TEMPLATE_ROOT,
				includes: (path) =>
					path.endsWith(".md") &&
					isValidTemplateName(path.slice(0, -3)) &&
					(name === undefined || path === `${name}.md`),
			},
		],
		(cwd, commit) => {
			if (projectForResources(projectId).path !== project.path)
				throw new Error("Project changed during the base branch preview");
			return read(templateDirs(cwd), (path) => gitResourcePath(cwd, commit, path));
		},
	);
}

function describeProjectTemplate<T extends TemplateInfo>(
	template: T,
	describePath: ((path: string) => string) | undefined,
): T {
	return template.scope === "project" && describePath
		? { ...template, filePath: describePath(template.filePath) }
		: template;
}

export function listPromptTemplates(params: WsParams<"template.list">) {
	return readTemplatesAt(params, (dirs, describePath) => ({
		templates: listTemplates(dirs).map((template) =>
			describeProjectTemplate(template, describePath),
		),
	}));
}

export function getPromptTemplate(params: WsParams<"template.get">) {
	return readTemplatesAt(
		params,
		(dirs, describePath) =>
			describeProjectTemplate(getTemplate(dirs, params.name, params.scope), describePath),
		params.name,
	);
}

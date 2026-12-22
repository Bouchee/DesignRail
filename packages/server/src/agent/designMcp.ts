import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Client, type Transport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { dataDir } from "../persistence";
import { DRAIN_GRACE_MS } from "../subprocess";
import { createMcpConnection, type McpConnection } from "./mcp";
import type { ToolGrant } from "./sdkTools";
import { schemeIssues } from "./workflowJson";

export const designCatalogVersion = "2.8.0";

const schemas = {
	design_capabilities: z.looseObject({
		catalog_version: z.literal(designCatalogVersion),
		available: z.array(z.string()),
		missing: z.array(z.string()),
	}),
	scheme_draft_contract: z.looseObject({
		mode: z.enum(["exploratory", "formal"]),
		field_contract: z.looseObject({ required: z.array(z.string()).min(1) }),
		example: z.looseObject({}),
		rules: z.array(z.string().min(1)).min(1),
	}),
};
type ReadName = keyof typeof schemas;
const requirementOperations = {
	requirements_prepare: false,
	requirements_apply: false,
	requirements_status: true,
	requirements_resume: false,
	requirements_read_view: true,
	requirements_decide: false,
	requirements_export: false,
};
export type RequirementsOperation = keyof typeof requirementOperations;
const explorationOperations = {
	scheme_tasks: true,
	scheme_impact: true,
	scheme_task_resume: false,
	scheme_task_bind: false,
	scheme_preview: false,
	scheme_save_direction: false,
	scheme_reject_decision: false,
	scheme_revise_direction: false,
};
export type ExplorationOperation = keyof typeof explorationOperations;
const schemeOperations = {
	scheme_start: false,
	scheme_stage: false,
	scheme_calculate: false,
	scheme_apply: false,
	scheme_revise: false,
	scheme_decide: false,
	scheme_status: true,
	scheme_review_evidence: true,
	scheme_read_view: true,
	scheme_export: false,
};
export type SchemeOperation = keyof typeof schemeOperations;
const selectionOperations = {
	selection_start: false,
	selection_status: true,
	selection_read_view: true,
	selection_apply: false,
	selection_revise: false,
	selection_decide: false,
};
export type SelectionOperation = keyof typeof selectionOperations;
const specialistOperations = {
	agitator_calculate: true,
	pressure_vessel_design: true,
	catalog_query: true,
	handbook_query: true,
};
export type SpecialistOperation = keyof typeof specialistOperations;
const operations = {
	...specialistOperations,
	...schemeOperations,
	design_capabilities: true,
	scheme_draft_contract: true,
	...requirementOperations,
	...explorationOperations,
};
type Operation = keyof typeof operations | SelectionOperation;
const safeError = z.object({ code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) });
const explorationError = safeError.extend({
	fields: z
		.array(
			z.enum([
				"local_key",
				"name",
				"operating_principle",
				"previous_candidate_id",
				"revision_record",
			]),
		)
		.max(5)
		.optional(),
	current_task_version: z.number().int().positive().optional(),
	issues: z
		.array(
			z.object({
				path: z
					.string()
					.max(240)
					.regex(/^(?:\/(?:[a-z_][a-z0-9_]{0,63}|[0-9]{1,6})){1,16}$/),
				rule: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
			}),
		)
		.max(5)
		.optional(),
});
const draftHints = {
	enum: "使用 draft_fields 中该字段的允许值",
	required: "按 draft_fields 补齐同类条目的必填字段。仅允许为空的字段可显式填 null",
	minItems: "按 draft_fields 填写至少一条有效来源，不得编造",
};
const sourcePath = z
	.string()
	.regex(/^\/draft\/(?:unresolved_items|operations)\/(?:0|[1-9]\d{0,6})\/sources$/);
const draftIssue = z.discriminatedUnion("rule", [
	z.object({
		rule: z.literal("required"),
		path: z.union([
			sourcePath,
			z
				.string()
				.regex(
					/^\/draft\/operations\/(?:0|[1-9]\d{0,6})\/(?:op|target_requirement_id|question_id|definition)$/,
				),
		]),
	}),
	z.object({
		rule: z.literal("enum"),
		path: z
			.string()
			.regex(
				/^\/draft\/operations\/(?:0|[1-9]\d{0,6})\/definition\/(?:content_role|category|requirement_kind|modality|priority|origin)$/,
			),
	}),
	z.object({ rule: z.literal("minItems"), path: sourcePath }),
]);
const repairParameter = z.object({
	code: z.enum(["fact_value_mismatch", "fact_semantic_mismatch"]),
	message: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/),
});
const envelope = z.object({
	content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
	structuredContent: z.looseObject({ ok: z.boolean().optional(), outcome_kind: z.string() }),
	isError: z.boolean().optional(),
	structuredContentTruncated: z.literal(false).optional(),
});

const specialistIssue = safeError.extend({
	target_refs: z
		.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/))
		.max(32)
		.optional()
		.catch(undefined),
});
const specialistFailure = z.object({
	status: z.string().regex(/^[a-z_]{1,64}$/),
	issue: specialistIssue.nullish(),
	issues: z.array(specialistIssue).optional(),
});
function specialistResult(name: Operation, data: Record<string, unknown>) {
	if (data.ok === false || data.outcome_kind !== "ok") {
		const code = safeError.safeParse(data.error).data?.code;
		throw new Error(
			code ? `Engineering MCP request failed: ${code}` : "Engineering MCP request failed",
		);
	}
	if (name === "catalog_query" || name === "handbook_query") {
		if (data.status !== "ok" && data.status !== "not_found" && data.status !== "needs_input")
			throw new Error("Invalid engineering query status");
		return data;
	}
	const report = z.looseObject({ status: z.string() }).safeParse(data.report).data;
	if (!data.ok || !report) throw new Error("Invalid engineering calculation report");
	if (report.status === "complete" || report.status === "rework_required") {
		return { report };
	}
	const failure = specialistFailure.safeParse(report).data;
	if (!failure) throw new Error("Invalid engineering calculation status");
	return { report: failure };
}

export function decodeDesignResult(name: Operation, result: unknown) {
	const parsed = envelope.safeParse(result);
	if (!parsed.success) throw new Error("Incomplete engineering MCP result");
	const { content, structuredContent: data, isError } = parsed.data;
	const raw = content[0].text;
	if (Buffer.byteLength(raw) > 2 * 1024 * 1024) throw new Error("Engineering MCP result too large");
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		throw new Error("Invalid engineering MCP text");
	}
	if (!isDeepStrictEqual(decoded, data)) throw new Error("Inconsistent engineering MCP result");
	if (Boolean(isError) !== (data.ok === false))
		throw new Error("Inconsistent engineering MCP status");
	if (data.outcome_kind === "needs_resource") throw new Error("Missing engineering MCP dependency");
	if (Object.hasOwn(specialistOperations, name)) {
		const safe = specialistResult(name, data);
		return { raw: JSON.stringify(safe), data: safe };
	}
	if (name === "design_capabilities" || name === "scheme_draft_contract") {
		if (!data.ok || data.outcome_kind !== "ok" || !schemas[name].safeParse(data).success)
			throw new Error("Invalid engineering MCP contract");
	} else if (
		Object.hasOwn(explorationOperations, name) ||
		Object.hasOwn(schemeOperations, name) ||
		Object.hasOwn(selectionOperations, name)
	) {
		if (data.ok === false) {
			const error = safeError.safeParse(data.error);
			if (
				!error.success ||
				data.outcome_kind !== (data.reason === "blocked" ? "blocked" : "failed")
			)
				throw new Error("Invalid scheme MCP failure");
			const diagnostic = Object.hasOwn(explorationOperations, name)
				? explorationError.safeParse(data.error).data
				: undefined;
			const repair = name === "scheme_apply" ? repairParameter.safeParse(data.error) : undefined;
			const issues =
				error.data.code === "invalid_design" &&
				((name === "scheme_apply" && data.reason === "blocked") ||
					name === "scheme_save_direction" ||
					name === "scheme_revise_direction")
					? [
							...new Set(
								schemeIssues(
									z.object({ message: z.string() }).safeParse(data.error).data?.message,
								).map(({ path, code }) => {
									if (name === "scheme_apply" || !path.startsWith("/candidates/")) return code;
									const safePath = path
										.split("/")
										.slice(1, 10)
										.map((part) => (/^(?:[a-z_]{1,40}|[0-9]{1,5})$/.test(part) ? part : "*"))
										.join("/");
									return `${code} /${safePath}`;
								}),
							),
						].slice(0, 8)
					: [];
			const safe: typeof data = {
				ok: false,
				error: repair?.success
					? repair.data
					: issues.length
						? { ...(diagnostic ?? error.data), issues }
						: (diagnostic ?? error.data),
				outcome_kind: data.outcome_kind,
			};
			if (Object.hasOwn(schemeOperations, name) && data.reason === "blocked")
				safe.reason = "blocked";
			return { raw: JSON.stringify(safe), data: safe };
		}
		const pending = !Object.hasOwn(explorationOperations, name) && data.reason === "required_user";
		if (
			!data.ok ||
			(name === "scheme_save_direction" && data.saved !== true) ||
			data.outcome_kind !== (pending ? "needs_user" : "ok") ||
			data.reason === "blocked"
		)
			throw new Error("Invalid scheme MCP outcome");
	} else if (data.outcome_kind === "blocked" && data.reason === "blocked" && data.ok === false) {
		return { raw, data };
	} else if (data.outcome_kind === "failed" && data.ok === false) {
		const code = safeError.safeParse(data.error);
		if (name === "requirements_apply" && code.success && code.data.code === "invalid_arguments") {
			const issue = draftIssue.safeParse(data.error);
			if (issue.success) {
				const { path, rule } = issue.data;
				const hint = path.endsWith("/sources") ? draftHints.minItems : draftHints[rule];
				throw new Error(
					`invalid_arguments: ${path} (${rule})。${hint}。修正同一份草稿后重新提交 requirements_apply，无需重新 prepare。`,
				);
			}
		}
		throw new Error(
			code.success
				? `Engineering MCP request failed: ${code.data.code}`
				: "Engineering MCP request failed",
		);
	} else if (
		isError ||
		data.reason === "blocked" ||
		data.outcome_kind !== (data.reason === "required_user" ? "needs_user" : "ok")
	) {
		throw new Error("Invalid requirements MCP outcome");
	}
	return { raw, data };
}

export function serviceEntry(applicationDir = dataDir()) {
	const command = join(
		realpathSync(applicationDir),
		"design-mcp",
		process.platform === "win32" ? "design-mcp.exe" : "design-mcp",
	);
	try {
		if (!command.includes("${") && realpathSync(command) === command && statSync(command).isFile())
			return command;
	} catch {
		throw new Error("Install the engineering MCP service in the application data directory.");
	}
	throw new Error("Invalid engineering service entry");
}

function engineeringConnection(cwd: string, signal: AbortSignal, applicationDir?: string) {
	if (cwd.includes("${")) throw new Error("Invalid engineering project path");
	return createMcpConnection({
		cwd,
		signal,
		entry: {
			name: "design-mcp",
			source: "application",
			config: {
				command: serviceEntry(applicationDir),
				args: ["--project", cwd],
				timeout: 120 + DRAIN_GRACE_MS / 1000,
			},
		},
	});
}

type ToolDeclaration = {
	name: string;
	annotations?: { readOnlyHint?: boolean | undefined } | undefined;
	inputSchema: { properties?: unknown };
};
function declares(tools: readonly ToolDeclaration[], name: string, readOnly: boolean) {
	const tool = tools.find((t) => t.name === name);
	return (
		tool?.annotations?.readOnlyHint === readOnly &&
		(name !== "selection_start" ||
			Object.hasOwn(tool.inputSchema.properties ?? {}, "expected_input_digest")) &&
		(name !== "scheme_review_evidence" ||
			["session_id", "review_pair_sha256", "snapshot_sha256"].every((key) =>
				Object.hasOwn(tool.inputSchema.properties ?? {}, key),
			))
	);
}

export async function inspectDesignService(
	applicationDir: string,
	cwd: string,
): Promise<ReadonlySet<string>> {
	const signal = AbortSignal.timeout(5000);
	const connection = await engineeringConnection(realpathSync(cwd), signal, applicationDir);
	try {
		const tools = await connection.connect();
		if (!declares(tools, "design_capabilities", true) || !connection.server.callToolResult)
			throw new Error("Missing engineering capability discovery");
		const response = await connection.server.callToolResult("design_capabilities", {}, null, {
			signal,
		});
		const { data } = decodeDesignResult("design_capabilities", response);
		const available = new Set(schemas.design_capabilities.parse(data).available);
		const supports = (ops: Record<string, boolean>) =>
			Object.entries(ops).every(
				([name, readOnly]) => available.has(name) && declares(tools, name, readOnly),
			);
		const ready = new Set<string>();
		if (supports(requirementOperations)) ready.add("requirements-workflow-host");
		if (supports({ ...explorationOperations, ...schemeOperations, scheme_draft_contract: true }))
			ready.add("scheme-generation-workflow-host");
		if (supports(selectionOperations)) ready.add("scheme-selection-workflow-host");
		return ready;
	} finally {
		await connection.close();
	}
}

export function designService(grant: ToolGrant, assertActive: (signal?: AbortSignal) => void) {
	let connection: McpConnection | undefined;
	let closed = false;
	let directory: string | undefined;
	async function close() {
		closed = true;
		await connection?.close();
	}
	let available: Set<string> | undefined;
	async function call(
		name: keyof typeof operations,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		function check() {
			assertActive(signal);
			grant.signal.throwIfAborted();
			if (closed) throw new Error("Engineering connection closed");
			const cwd = realpathSync(grant.cwd);
			if (cwd.includes("${") || (directory && cwd !== directory))
				throw new Error("Engineering project changed");
			return cwd;
		}
		const cwd = check();
		if (!connection) {
			directory = cwd;
			connection = await engineeringConnection(cwd, grant.signal);
		}
		const current = connection;
		const abort = () => {
			void close().catch(() => {});
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			check();
			const tools = await current.connect();
			check();
			const readOnly = operations[name];
			if (!declares(tools, name, readOnly) || !current.server.callToolResult)
				throw new Error("Missing or incompatible engineering MCP tool");
			const result = await current.server.callToolResult(
				name,
				args,
				null,
				signal ? { signal } : {},
			);
			check();
			return result;
		} catch (error) {
			await close();
			throw error;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}
	async function read(name: ReadName, signal?: AbortSignal, mode?: "exploratory" | "formal") {
		if (name === "scheme_draft_contract" && !mode) throw new Error("Missing draft mode");
		const value = decodeDesignResult(
			name,
			await call(name, name === "scheme_draft_contract" ? { mode } : {}, signal),
		);
		if (name === "scheme_draft_contract" && value.data.mode !== mode)
			throw new Error("Unexpected draft mode");
		if (name === "design_capabilities")
			available = new Set(schemas.design_capabilities.parse(value.data).available);
		return value;
	}
	async function invoke(
		name: RequirementsOperation | ExplorationOperation | SchemeOperation | SpecialistOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		if (Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024)
			throw new Error("Engineering MCP request exceeds 1 MiB");
		if (!available) await read("design_capabilities", signal);
		if (!available?.has(name)) throw new Error("Missing engineering MCP dependency");
		return decodeDesignResult(name, await call(name, args, signal));
	}
	function requirements(
		name: RequirementsOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		if (!Object.hasOwn(requirementOperations, name))
			throw new Error("Unknown requirements operation");
		return invoke(name, args, signal);
	}
	async function exploration(
		name: ExplorationOperation,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		if (!Object.hasOwn(explorationOperations, name))
			throw new Error("Unknown exploration operation");
		const result = await invoke(name, args, signal);
		if (
			result.data.ok &&
			args.design_task_id !== undefined &&
			result.data.design_task_id !== args.design_task_id
		)
			throw new Error("Exploration task changed");
		return result;
	}
	function scheme(name: SchemeOperation, args: Record<string, unknown>, signal?: AbortSignal) {
		if (!Object.hasOwn(schemeOperations, name)) throw new Error("Unknown formal scheme operation");
		return invoke(name, args, signal);
	}
	function specialist(
		name: SpecialistOperation,
		input: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		if (!Object.hasOwn(specialistOperations, name)) throw new Error("Unknown specialist operation");
		if (
			name === "catalog_query" &&
			input.decision_responses !== undefined &&
			(!Array.isArray(input.decision_responses) || input.decision_responses.length)
		)
			throw new Error("Catalog decisions require explicit user authorization");
		return invoke(name, { input }, signal);
	}
	return { read, requirements, exploration, scheme, specialist, close };
}

export type SelectionCall = (
	name: SelectionOperation,
	args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

// Only the authenticated SDK sandbox transport may run selection operations.
export async function withSelectionClient<T>(
	transport: Transport,
	signal: AbortSignal,
	assertActive: () => void,
	action: (call: SelectionCall) => Promise<T>,
): Promise<T> {
	const client = new Client({ name: "DesignRail", version: "1.0.0" });
	const options = { timeout: 60000, signal };
	function check() {
		signal.throwIfAborted();
		assertActive();
	}
	async function call(
		name: SelectionOperation | "design_capabilities",
		args: Record<string, unknown>,
	) {
		check();
		if (Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024)
			throw new Error("Engineering MCP request exceeds 1 MiB");
		const packet = await client.callTool({ name, arguments: args }, options).catch(() => {
			check();
			throw new Error("Selection MCP request interrupted. Check the current selection status.");
		});
		check();
		return decodeDesignResult(name, packet).data;
	}
	try {
		check();
		await client.connect(transport, options);
		check();
		const { tools } = await client.listTools(undefined, options);
		for (const [name, readOnly] of Object.entries({
			design_capabilities: true,
			...selectionOperations,
		})) {
			if (!declares(tools, name, readOnly))
				throw new Error("Install an engineering service with guarded selection startup.");
		}
		const capabilities = schemas.design_capabilities.parse(await call("design_capabilities", {}));
		if (!Object.keys(selectionOperations).every((name) => capabilities.available.includes(name)))
			throw new Error("Missing selection MCP dependency");
		return await action((name, args) => {
			if (!Object.hasOwn(selectionOperations, name)) throw new Error("Unknown selection operation");
			return call(name, args);
		});
	} finally {
		await client.close();
	}
}

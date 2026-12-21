import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { dataDir } from "../persistence";
import { DRAIN_GRACE_MS } from "../subprocess";
import { createMcpConnection, type McpConnection } from "./mcp";
import type { ToolGrant } from "./sdkTools";

const schemas = {
	design_capabilities: z.looseObject({
		catalog_version: z.literal("2.2.0"),
		available: z.array(z.string()),
		missing: z.array(z.string()),
	}),
	scheme_draft_contract: z.looseObject({
		field_contract: z.looseObject({ required: z.array(z.string()).min(1) }),
		example: z.looseObject({}),
		rules: z.array(z.string().min(1)).length(3),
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
	scheme_read_view: true,
	scheme_export: false,
};
export type SchemeOperation = keyof typeof schemeOperations;
const operations = {
	...schemeOperations,
	design_capabilities: true,
	scheme_draft_contract: true,
	...requirementOperations,
	...explorationOperations,
};
type Operation = keyof typeof operations;
const safeError = z.object({ code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) });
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
	if (name === "design_capabilities" || name === "scheme_draft_contract") {
		if (!data.ok || data.outcome_kind !== "ok" || !schemas[name].safeParse(data).success)
			throw new Error("Invalid engineering MCP contract");
	} else if (Object.hasOwn(explorationOperations, name) || Object.hasOwn(schemeOperations, name)) {
		if (data.ok === false) {
			const error = safeError.safeParse(data.error);
			if (
				!error.success ||
				data.outcome_kind !== (data.reason === "blocked" ? "blocked" : "failed")
			)
				throw new Error("Invalid scheme MCP failure");
			const repair = name === "scheme_apply" ? repairParameter.safeParse(data.error) : undefined;
			const safe: typeof data = {
				ok: false,
				error: repair?.success ? repair.data : error.data,
				outcome_kind: data.outcome_kind,
			};
			if (Object.hasOwn(schemeOperations, name) && data.reason === "blocked")
				safe.reason = "blocked";
			return { raw: JSON.stringify(safe), data: safe };
		}
		const pending = Object.hasOwn(schemeOperations, name) && data.reason === "required_user";
		if (
			!data.ok ||
			data.outcome_kind !== (pending ? "needs_user" : "ok") ||
			data.reason === "blocked"
		)
			throw new Error("Invalid scheme MCP outcome");
	} else if (data.outcome_kind === "blocked" && data.reason === "blocked" && data.ok === false) {
		return { raw, data };
	} else if (data.outcome_kind === "failed" && data.ok === false) {
		const code = safeError.safeParse(data.error);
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

function serviceEntry() {
	const command = join(
		realpathSync(dataDir()),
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

export function designService(grant: ToolGrant, assertActive: (signal?: AbortSignal) => void) {
	let connection: McpConnection | undefined;
	let closed = false;
	let directory: string | undefined;
	async function close() {
		closed = true;
		await connection?.close();
	}
	let available: Set<string> | undefined;
	async function call(name: Operation, args: Record<string, unknown>, signal?: AbortSignal) {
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
			connection = await createMcpConnection({
				cwd,
				signal: grant.signal,
				entry: {
					name: "design-mcp",
					source: "application",
					config: {
						command: serviceEntry(),
						args: ["--project", cwd],
						timeout: 120 + DRAIN_GRACE_MS / 1000,
					},
				},
			});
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
			if (
				!tools.some((t) => t.name === name && t.annotations?.readOnlyHint === readOnly) ||
				!current.server.callToolResult
			)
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
	async function read(name: ReadName, signal?: AbortSignal) {
		const value = decodeDesignResult(name, await call(name, {}, signal));
		if (name === "design_capabilities")
			available = new Set(schemas.design_capabilities.parse(value.data).available);
		return value;
	}
	async function invoke(
		name: RequirementsOperation | ExplorationOperation | SchemeOperation,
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
	return { read, requirements, exploration, scheme, close };
}

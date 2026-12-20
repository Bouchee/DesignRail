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
const envelope = z.object({
	content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
	structuredContent: z.looseObject({ ok: z.boolean(), outcome_kind: z.string() }),
	isError: z.boolean().optional(),
	structuredContentTruncated: z.literal(false).optional(),
});

export function decodeDesignResult(name: ReadName, result: unknown) {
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
	if (isError || !data.ok || data.outcome_kind !== "ok") {
		if (data.outcome_kind === "needs_resource")
			throw new Error("Missing engineering MCP dependency");
		throw new Error("Engineering MCP request failed");
	}
	if (!schemas[name].safeParse(data).success) throw new Error("Invalid engineering MCP contract");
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
	async function read(name: ReadName, signal?: AbortSignal) {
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
			if (
				!tools.some((t) => t.name === name && t.annotations?.readOnlyHint === true) ||
				!current.server.callToolResult
			)
				throw new Error("Missing read-only engineering MCP tool");
			const result = await current.server.callToolResult(name, {}, null, signal ? { signal } : {});
			check();
			return decodeDesignResult(name, result);
		} catch (error) {
			await close();
			throw error;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}
	return { read, close };
}

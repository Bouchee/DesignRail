import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Model, type ModelSettings, retryPolicies } from "@openai/agents";
import type {
	CustomEndpoint,
	CustomEndpointDraft,
	CustomEndpointProbe,
	CustomEndpointProbeRequest,
	ProviderStatus,
	RefreshedModels,
	ThinkingLevel,
	WireModel,
} from "@thinkrail/contracts";
import { CUSTOM_ENDPOINT_ID_PREFIX, THINKING_LEVELS } from "@thinkrail/contracts";
import OpenAI from "openai";
import { z } from "zod";
import { dataDir } from "../persistence";
import { responsesModel } from "./modelRequestDiagnostics";

const modelSchema = z.object({
	id: z.string().trim().min(1),
	contextWindow: z.number().int().positive().nullable(),
	maxTokens: z.number().int().positive().nullable(),
	reasoning: z.boolean().nullable(),
	thinkingLevels: z.array(z.enum(THINKING_LEVELS)).optional(),
	vision: z.boolean().nullable(),
	tools: z.boolean().nullable(),
});
const endpointSchema = z.object({
	id: z.string().min(1),
	name: z.string().trim().min(1),
	baseUrl: z.string().refine((url) => parseBaseUrl(url) !== null),
	apiKey: z.string(),
	models: z.array(modelSchema).min(1),
});
const configSchema = z.object({ version: z.literal(1), endpoints: z.array(endpointSchema) });
type Endpoint = z.infer<typeof endpointSchema>;
const GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
function defaultWindow(url: string, id: string): number {
	return url === GO_BASE_URL && id === "deepseek-v4.1-flash" ? 1_000_000 : 128_000;
}
const CLIENT_USER_AGENT = "DesignRail/0.1";
const MAX_RETRY_DELAY_MS = 16000;
const transientFailure = retryPolicies.any(
	retryPolicies.networkError(),
	retryPolicies.httpStatus([408, 409, 429, 500, 502, 503, 504]),
);
export const responsesClientSettings = {
	providerData: { extra_headers: { "User-Agent": CLIENT_USER_AGENT } },
	retry: {
		maxRetries: 5,
		backoff: { initialDelayMs: 1000, multiplier: 2, maxDelayMs: MAX_RETRY_DELAY_MS, jitter: true },
		async policy(context) {
			const decision = await transientFailure(context);
			const hinted = context.normalized.retryAfterMs;
			if (decision === false || (typeof decision === "object" && !decision.retry)) return decision;
			if (hinted === undefined) return decision;
			return {
				...(typeof decision === "object" ? decision : { retry: true }),
				delayMs: Math.min(hinted, MAX_RETRY_DELAY_MS),
			};
		},
	},
} satisfies ModelSettings;

let publishModels: (() => void) | null = null;
let publishListings: (() => void) | null = null;
let modelFactory: ((model: WireModel, sessionId: string) => Model) | undefined;

export function setModelsFilePublisher(fn: (() => void) | null): void {
	publishModels = fn;
}
export function setModelListingPublisher(fn: (() => void) | null): void {
	publishListings = fn;
}
export function configureAgentModelFactory(
	factory?: (model: WireModel, sessionId: string) => Model,
): void {
	modelFactory = factory;
}
export function modelsPath(): string {
	return join(dataDir(), "models.json");
}

function readConfig(): { version: 1; endpoints: Endpoint[] } {
	try {
		return configSchema.parse(JSON.parse(readFileSync(modelsPath(), "utf8")));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { version: 1, endpoints: [] };
		throw new Error("DesignRail model configuration is unreadable", { cause: error });
	}
}

function commit(endpoints: Endpoint[]): void {
	const config = configSchema.parse({ version: 1, endpoints });
	mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
	const temporary = join(dataDir(), `.models.${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, `${JSON.stringify(config)}\n`, { mode: 0o600 });
		renameSync(temporary, modelsPath());
	} finally {
		rmSync(temporary, { force: true });
	}
	refreshed.clear();
	publishModels?.();
	publishListings?.();
}

export function parseBaseUrl(raw: string): string | null {
	try {
		const url = new URL(raw.trim());
		if (
			!["http:", "https:"].includes(url.protocol) ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			return null;
		url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/(responses|models)$/, "");
		return url.toString().replace(/\/+$/, "");
	} catch {
		return null;
	}
}

function keyEnvironmentName(raw: string): string | undefined {
	const match = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(raw);
	return match?.[1] ?? match?.[2];
}

function localWithoutKey(url: string, key: string): boolean {
	return !key && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
}

function keyOf(raw: string): string {
	const name = keyEnvironmentName(raw);
	const value = name ? process.env[name] : raw;
	if (!value) throw new Error("Configure an API key for the selected endpoint");
	return value;
}

export function modelKeyEnvironmentNames(): string[] {
	return endpoints().flatMap((endpoint) => {
		const name = keyEnvironmentName(endpoint.apiKey);
		return name ? [name] : [];
	});
}

/** Configured endpoint key values; unset environment references are skipped. */
export function configuredModelKeys(): string[] {
	return endpoints().flatMap((endpoint) => {
		const name = keyEnvironmentName(endpoint.apiKey);
		const value = name ? process.env[name] : endpoint.apiKey;
		return value ? [value] : [];
	});
}

export function resolveProviderAuthorization(provider: string): string {
	const endpoint = endpoints().find((candidate) => candidate.id === provider);
	if (!endpoint) throw new Error("MCP authorization provider is not configured");
	return `Bearer ${keyOf(endpoint.apiKey)}`;
}

function endpoints(): Endpoint[] {
	const configured = readConfig().endpoints;
	const baseUrl = process.env.OPENAI_BASE_URL;
	const id = process.env.OPENAI_MODEL?.trim();
	if (baseUrl && id) {
		const parsed = parseBaseUrl(baseUrl);
		if (!parsed) throw new Error("OPENAI_BASE_URL must be a valid Responses base URL");
		if (!process.env.OPENAI_API_KEY && !localWithoutKey(parsed, "")) return configured;
		configured.push({
			id: "environment",
			name: "Configured Responses endpoint",
			baseUrl: parsed,
			apiKey: process.env.OPENAI_API_KEY ? "$OPENAI_API_KEY" : "",
			models: [
				{
					id,
					contextWindow: defaultWindow(parsed, id),
					maxTokens: null,
					reasoning: null,
					vision: false,
					tools: true,
				},
			],
		});
	}
	return configured;
}

// A manual refresh only overrides the active catalog. Saving endpoint settings invalidates it.
const refreshed = new Map<string, Map<string, ThinkingLevel[]>>();
function capabilities(choices: string[] = []) {
	const thinkingLevels = THINKING_LEVELS.filter(
		(level) => choices.includes(level) || (level === "off" && choices.includes("none")),
	);
	const reasoning = thinkingLevels.some((level) => level !== "off");
	if (!thinkingLevels.length) thinkingLevels.push("off");
	return { reasoning, thinkingLevels };
}

export function supportedLevel(levels: ThinkingLevel[], requested: ThinkingLevel): ThinkingLevel {
	if (levels.includes(requested)) return requested;
	return (
		levels.find((level) => THINKING_LEVELS.indexOf(level) > THINKING_LEVELS.indexOf(requested)) ??
		levels.at(-1) ??
		"off"
	);
}

export function modelReasoningSettings(model: WireModel, requested: ThinkingLevel): ModelSettings {
	if (!model.reasoning) return {};
	const level = supportedLevel(model.thinkingLevels, requested);
	// Agents SDK 0.24 only types standard efforts. Forward advertised extensions through Responses.
	if (level === "ultra" || level === "persistent")
		return {
			providerData: { ...responsesClientSettings.providerData, reasoning: { effort: level } },
		};
	return { reasoning: { effort: level === "off" ? "none" : level } };
}

function wireModel(endpoint: Endpoint, model: Endpoint["models"][number]): WireModel {
	return {
		id: model.id,
		name: model.id,
		provider: endpoint.id,
		contextWindow: model.contextWindow ?? defaultWindow(endpoint.baseUrl, model.id),
		...capabilities(refreshed.get(endpoint.id)?.get(model.id) ?? model.thinkingLevels),
		input: ["text"],
		auth: { kind: "api-key" },
	};
}

export function configuredProviderStatuses(): ProviderStatus[] {
	return endpoints().map((endpoint) => {
		let configured = false;
		try {
			configured =
				localWithoutKey(endpoint.baseUrl, endpoint.apiKey) || keyOf(endpoint.apiKey).length > 0;
		} catch {}
		return {
			id: endpoint.id,
			name: endpoint.name,
			configured,
			...(configured ? { kind: "api-key" as const } : {}),
		};
	});
}
export async function listAvailableModels(): Promise<WireModel[]> {
	return endpoints().flatMap((endpoint) =>
		endpoint.models.map((model) => wireModel(endpoint, model)),
	);
}
export const listSettledModels = listAvailableModels;
export async function refreshAvailableModels(force = false): Promise<RefreshedModels> {
	let complete = true;
	if (force)
		await Promise.all(
			endpoints().map(async (endpoint) => {
				const result = await probeCustomEndpoint({
					baseUrl: endpoint.baseUrl,
					apiKey: endpoint.apiKey,
				});
				if (!result.ok) {
					complete = false;
					return;
				}
				const levels = new Map<string, ThinkingLevel[]>(endpoint.models.map(({ id }) => [id, []]));
				for (const model of result.models)
					if (model.thinkingLevels) levels.set(model.id, model.thinkingLevels);
				refreshed.set(endpoint.id, levels);
			}),
		);
	return { models: await listAvailableModels(), complete };
}
export function preferredDefaultModel(models: readonly WireModel[]): WireModel | undefined {
	return models[0];
}
export function defaultModelRef(): { provider: string; id: string } | undefined {
	const endpoint = endpoints()[0];
	const model = endpoint?.models[0];
	return endpoint && model ? { provider: endpoint.id, id: model.id } : undefined;
}
export async function clampThinkingForModel(
	model: Pick<WireModel, "provider" | "id">,
	level: ThinkingLevel,
): Promise<ThinkingLevel> {
	const configured = (await listAvailableModels()).find(
		(item) => item.provider === model.provider && item.id === model.id,
	);
	if (!configured) throw new Error("Unknown model");
	return supportedLevel(configured.thinkingLevels, level);
}

export function createConfiguredModel(model: WireModel, sessionId: string, runId?: string): Model {
	if (typeof sessionId !== "string" || !sessionId.trim())
		throw new Error("An application session ID is required");
	if (modelFactory) return modelFactory(model, sessionId);
	const endpoint = endpoints().find(
		(item) =>
			item.id === model.provider && item.models.some((candidate) => candidate.id === model.id),
	);
	if (!endpoint) throw new Error("Unknown endpoint or model");
	const anonymous = localWithoutKey(endpoint.baseUrl, endpoint.apiKey);
	return responsesModel(
		new OpenAI({
			// The SDK requires a nonempty key even when the local server needs no Authorization header.
			apiKey: anonymous ? "local" : keyOf(endpoint.apiKey),
			baseURL: endpoint.baseUrl,
			maxRetries: 0,
			defaultHeaders: {
				...(anonymous ? { Authorization: null } : {}),
				"User-Agent": CLIENT_USER_AGENT,
				...(endpoint.baseUrl === GO_BASE_URL ? { "x-opencode-session": sessionId } : {}),
			},
		}),
		model.id,
		sessionId,
		runId,
	);
}

export function modelContextBudget(model: Pick<WireModel, "provider" | "id">): number {
	const window =
		endpoints()
			.find((e) => e.id === model.provider)
			?.models.find((m) => m.id === model.id)?.contextWindow ?? 128_000;
	return Math.max(1, window - (modelOutputSettings(model).maxTokens ?? 8192) - 8192);
}

export function modelOutputSettings(model: Pick<WireModel, "provider" | "id">): {
	maxTokens?: number;
} {
	const configured = endpoints()
		.find((endpoint) => endpoint.id === model.provider)
		?.models.find((candidate) => candidate.id === model.id);
	return configured?.maxTokens == null ? {} : { maxTokens: configured.maxTokens };
}

export async function listCustomEndpoints(): Promise<CustomEndpoint[]> {
	return readConfig().endpoints.map(({ apiKey, ...endpoint }) => ({
		...endpoint,
		hasApiKey: apiKey.length > 0,
	}));
}

export async function saveCustomEndpoint(draft: CustomEndpointDraft): Promise<CustomEndpoint[]> {
	const config = readConfig();
	const previous = draft.id
		? config.endpoints.find((endpoint) => endpoint.id === draft.id)
		: undefined;
	if (draft.id && !previous) throw new Error("Unknown endpoint");
	const baseUrl = parseBaseUrl(draft.baseUrl);
	if (!baseUrl) throw new Error("Invalid Responses base URL");
	if (previous && previous.baseUrl !== baseUrl)
		throw new Error("Add a new server to change providers");
	const next = endpointSchema.parse({
		...draft,
		models: draft.models.map((model) => ({
			...model,
			contextWindow: model.contextWindow ?? defaultWindow(baseUrl, model.id),
			reasoning: capabilities(model.thinkingLevels).reasoning,
			vision: false,
			tools: true,
		})),
		id: previous?.id ?? `${CUSTOM_ENDPOINT_ID_PREFIX}${randomUUID()}`,
		baseUrl,
		apiKey: draft.apiKey ?? previous?.apiKey ?? "",
	});
	if (new Set(next.models.map((model) => model.id)).size !== next.models.length)
		throw new Error("Model IDs must be unique");
	commit([...config.endpoints.filter((endpoint) => endpoint.id !== next.id), next]);
	return listCustomEndpoints();
}

export async function removeCustomEndpoint(id: string): Promise<CustomEndpoint[]> {
	commit(readConfig().endpoints.filter((endpoint) => endpoint.id !== id));
	return listCustomEndpoints();
}

export async function probeCustomEndpoint(
	request: CustomEndpointProbeRequest,
): Promise<CustomEndpointProbe> {
	const baseUrl = parseBaseUrl(request.baseUrl);
	if (!baseUrl) return { ok: false, reason: "invalid-url" };
	const previous = request.endpointId
		? readConfig().endpoints.find(
				(endpoint) => endpoint.id === request.endpointId && endpoint.baseUrl === baseUrl,
			)
		: undefined;
	let response: Response;
	try {
		const key = request.apiKey ?? previous?.apiKey ?? "";
		response = await fetch(`${baseUrl}/models`, {
			headers: {
				...(localWithoutKey(baseUrl, key) ? {} : { authorization: `Bearer ${keyOf(key)}` }),
				"User-Agent": CLIENT_USER_AGENT,
			},
			redirect: "error",
			signal: AbortSignal.timeout(5000),
		});
	} catch {
		return { ok: false, reason: "unreachable" };
	}
	if (response.status === 401 || response.status === 403)
		return { ok: false, reason: "unauthorized", status: response.status };
	if (!response.ok) return { ok: false, reason: "not-openai", status: response.status };
	const parsed = z
		.object({ data: z.array(z.looseObject({ id: z.string().trim().min(1) })) })
		.safeParse(await response.json().catch(() => null));
	if (!parsed.success) return { ok: false, reason: "not-openai" };
	const models = [...new Map(parsed.data.data.map((model) => [model.id, model])).values()].map(
		(model) => {
			const id = model.id;
			const raw =
				model.thinkingLevels ??
				model.thinking_levels ??
				model.supported_reasoning_efforts ??
				model.reasoning_efforts ??
				model.supportedReasoningEfforts ??
				(typeof model.reasoning === "object" && model.reasoning && "efforts" in model.reasoning
					? model.reasoning.efforts
					: undefined);
			const advertised =
				model.reasoning === false
					? []
					: Array.isArray(raw)
						? raw.flatMap((item) =>
								typeof item === "string"
									? [item]
									: typeof item?.reasoningEffort === "string"
										? [item.reasoningEffort]
										: [],
							)
						: undefined;
			return {
				id,
				contextWindow: null,
				maxTokens: null,
				...capabilities(advertised),
				vision: null,
				tools: null,
			};
		},
	);
	return models.length ? { ok: true, baseUrl, models } : { ok: false, reason: "no-models" };
}

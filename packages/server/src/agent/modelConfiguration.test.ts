import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Runner, RunState, tool } from "@openai/agents";
import { assistantMessage, modelResponse, ScriptedModel } from "@openai/agents/testing";
import type { CustomEndpointDraft } from "@thinkrail/contracts";
import { z } from "zod";
import {
	configureAgentModelFactory,
	createConfiguredModel,
	listAvailableModels,
	listCustomEndpoints,
	modelOutputBudget,
	modelsPath,
	probeCustomEndpoint,
	resolveProviderAuthorization,
	responsesClientSettings,
	saveCustomEndpoint,
} from "./modelConfiguration";
import { completeOnce } from "./oneshot";

const keys = ["THINKRAIL_DATA_DIR", "OPENAI_BASE_URL", "OPENAI_MODEL", "OPENAI_API_KEY"] as const;
let environment: (string | undefined)[];
let directory: string;
beforeEach(() => {
	environment = keys.map((key) => process.env[key]);
	for (const key of keys) delete process.env[key];
	directory = mkdtempSync(join(tmpdir(), "designrail-model-config-"));
	process.env.THINKRAIL_DATA_DIR = directory;
});
afterEach(() => {
	configureAgentModelFactory();
	keys.forEach((key, index) => {
		const value = environment[index];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	});
	rmSync(directory, { recursive: true, force: true });
});
function draft(): CustomEndpointDraft {
	return {
		name: "Verified Go",
		baseUrl: "https://opencode.ai/inference/go/openai/v1",
		apiKey: "key-sentinel",
		models: [
			{
				id: "deepseek-v4.1-flash",
				contextWindow: null,
				maxTokens: 512,
				reasoning: true,
				vision: true,
				tools: false,
			},
		],
	};
}

function offlineFetch(reply: (request: Request) => Response): typeof fetch {
	const implementation = async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => reply(new Request(input, init));
	return Object.assign(implementation, {
		preconnect: () => {
			throw new Error("Unexpected network preconnect in offline test");
		},
	});
}

test("Go defaults apply without advertising reasoning or images", async () => {
	await saveCustomEndpoint(draft());
	const model = (await listAvailableModels())[0];
	if (!model) throw new Error("No verified model");
	expect(model).toMatchObject({
		id: "deepseek-v4.1-flash",
		contextWindow: 1_000_000,
		reasoning: false,
		thinkingLevels: ["off"],
		input: ["text"],
	});
	expect(model).not.toHaveProperty("cost");
	expect(modelOutputBudget(model)).toBe(512);
	expect((await listCustomEndpoints())[0]?.models[0]).toMatchObject({
		contextWindow: 1_000_000,
		reasoning: false,
		vision: false,
		tools: true,
	});
	expect(JSON.stringify(await listCustomEndpoints())).not.toContain("key-sentinel");
	if (process.platform !== "win32") expect(statSync(modelsPath()).mode & 0o777).toBe(0o600);
});

test.each([
	[null, 8192, 32768],
	[512, 512, 512],
	[65536, 8192, 32768],
] as const)("chat and review budgets respect endpoint limit %s", async (limit, chat, review) => {
	const endpoint = draft();
	const first = endpoint.models[0];
	if (!first) throw new Error("Missing fixture model");
	first.maxTokens = limit;
	await saveCustomEndpoint(endpoint);
	const [model] = await listAvailableModels();
	if (!model) throw new Error("No verified model");
	expect(modelOutputBudget(model)).toBe(chat);
	expect(modelOutputBudget(model, 32768)).toBe(review);
});

test("explicit MCP provider authorization uses owned credentials without exposing them in listings", async () => {
	const [saved] = await saveCustomEndpoint(draft());
	if (!saved) throw new Error("No endpoint");
	expect(resolveProviderAuthorization(saved.id)).toBe("Bearer key-sentinel");
	expect(() => resolveProviderAuthorization("unconfigured-provider")).toThrow("not configured");
	process.env.OPENAI_BASE_URL = "https://example.test/v1";
	process.env.OPENAI_MODEL = "test-model";
	process.env.OPENAI_API_KEY = "environment-key-sentinel";
	expect(resolveProviderAuthorization("environment")).toBe("Bearer environment-key-sentinel");
	expect(JSON.stringify(await listCustomEndpoints())).not.toContain("key-sentinel");
});

test("invalid address or blank model cannot replace the working configuration", async () => {
	await saveCustomEndpoint(draft());
	const before = readFileSync(modelsPath(), "utf8");
	await expect(saveCustomEndpoint({ ...draft(), baseUrl: "file:///tmp/models" })).rejects.toThrow();
	const model = draft().models[0];
	if (!model) throw new Error("No model fixture");
	await expect(
		saveCustomEndpoint({ ...draft(), models: [{ ...model, id: "  " }] }),
	).rejects.toThrow();
	expect(readFileSync(modelsPath(), "utf8")).toBe(before);
});

test("a missing key fails before network and updating an endpoint does not disclose its saved key", async () => {
	const saved = await saveCustomEndpoint(draft());
	const first = saved[0];
	if (!first) throw new Error("No endpoint");
	const update = { ...draft(), id: first.id };
	delete update.apiKey;
	await saveCustomEndpoint(update);
	expect(JSON.stringify(await listCustomEndpoints())).not.toContain("key-sentinel");
	await saveCustomEndpoint({ ...draft(), id: first.id, apiKey: "" });
	const model = (await listAvailableModels())[0];
	if (!model) throw new Error("No model");
	expect(() => createConfiguredModel(model, "missing-key-session")).toThrow("Configure an API key");
});

test("obsolete and corrupt configuration is rejected instead of read or imported", async () => {
	for (const content of [
		"broken-json",
		JSON.stringify({ providers: {} }),
		JSON.stringify({ version: 2, endpoints: [] }),
	]) {
		writeFileSync(join(directory, "models.json"), content);
		await expect(listAvailableModels()).rejects.toThrow(
			"DesignRail model configuration is unreadable",
		);
	}
});

test("Inferera discovery, save and selection use the same endpoint", async () => {
	const baseUrl = "https://api.inferera.com/v1";
	const mock = spyOn(globalThis, "fetch").mockImplementation(
		offlineFetch((request) => {
			expect(request.url).toBe(`${baseUrl}/models`);
			return Response.json({ data: [{ id: "other" }, { id: "deepseek-v4.1-flash" }] });
		}),
	);
	try {
		const result = await probeCustomEndpoint({ baseUrl, apiKey: "key-sentinel" });
		if (!result.ok) throw new Error(result.reason);
		expect(result.models.map((m) => m.id)).toEqual(["other", "deepseek-v4.1-flash"]);
		const [saved] = await saveCustomEndpoint({ ...draft(), baseUrl, models: result.models });
		if (!saved) throw new Error("Missing saved endpoint");
		expect((await listAvailableModels()).map((m) => m.id)).toEqual([
			"other",
			"deepseek-v4.1-flash",
		]);
		await expect(saveCustomEndpoint({ ...draft(), id: saved.id })).rejects.toThrow("new server");
		expect(await probeCustomEndpoint({ baseUrl: "file:///tmp/models" })).toEqual({
			ok: false,
			reason: "invalid-url",
		});
		expect(mock).toHaveBeenCalledTimes(1);
	} finally {
		mock.mockRestore();
	}
});

test("arbitrary Responses hosts support environment and manual IDs without discovery", async () => {
	process.env.OPENAI_BASE_URL = "https://example.test/v1/responses";
	process.env.OPENAI_MODEL = "org/model";
	const [model] = draft().models;
	if (!model) throw new Error("No fixture");
	process.env.OPENAI_API_KEY = "environment-key";
	await saveCustomEndpoint({
		...draft(),
		baseUrl: "http://localhost:8080/v1",
		models: [{ ...model, id: "local-model" }],
	});
	const models = await listAvailableModels();
	expect(models.map((m) => m.id)).toEqual(["local-model", "org/model"]);
	for (const model of models) expect(createConfiguredModel(model, "session")).toBeDefined();
});

test("one-shot assistance uses the same SDK model and fails explicitly without configuration", async () => {
	await expect(completeOnce({ prompt: "hi" })).rejects.toThrow("no-model");
	await saveCustomEndpoint(draft());
	const model = new ScriptedModel([modelResponse([assistantMessage("one-shot answer")])]);
	configureAgentModelFactory(() => model);
	const result = await completeOnce({ prompt: "hi", maxTokens: 64 });
	expect(result.text).toBe("one-shot answer");
	expect(result.model.id).toBe("deepseek-v4.1-flash");
	expect(model.firstCall?.request.modelSettings.maxTokens).toBe(64);
	expect(model.firstCall?.request.modelSettings.retry?.maxRetries).toBe(5);
	model.assertComplete();
});

test("only the SDK retries transient provider responses; other client errors fail at once", async () => {
	await saveCustomEndpoint(draft());
	let requests = 0;
	const mockedFetch = spyOn(globalThis, "fetch").mockImplementation(
		offlineFetch(() => {
			requests++;
			if (requests === 1)
				return Response.json(
					{ error: { message: "status 503" } },
					{ status: 503, headers: { "retry-after-ms": "1" } },
				);
			if (requests === 3)
				return Response.json({ error: { message: "status 400" } }, { status: 400 });
			return Response.json({
				id: "retried-response",
				object: "response",
				created_at: 1,
				status: "completed",
				model: "deepseek-v4.1-flash",
				output: [
					{
						id: "retried-message",
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "after retry", annotations: [] }],
					},
				],
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					total_tokens: 2,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens_details: { reasoning_tokens: 0 },
				},
			});
		}),
	);
	try {
		expect((await completeOnce({ prompt: "retry" })).text).toBe("after retry");
		expect(requests).toBe(2);
		await expect(completeOnce({ prompt: "reject" })).rejects.toThrow("400");
		expect(requests).toBe(3);
	} finally {
		mockedFetch.mockRestore();
	}
});

test("retry-after hints are capped and do not make other statuses retryable", async () => {
	const policy = responsesClientSettings.retry.policy;
	const context = (statusCode: number, retryAfterMs?: number) => ({
		error: new Error(`status ${statusCode}`),
		attempt: 1,
		maxRetries: 5,
		stream: false,
		normalized: {
			statusCode,
			...(retryAfterMs === undefined ? {} : { retryAfterMs }),
			isNetworkError: false,
			isAbort: false,
		},
	});
	expect(await policy(context(429, 3_600_000))).toEqual({ retry: true, delayMs: 16000 });
	expect(await policy(context(503, 1))).toEqual({ retry: true, delayMs: 1 });
	expect(await policy(context(503))).toEqual({ retry: true });
	expect(await policy(context(403, 1000))).toBe(false);
	expect(await policy(context(400))).toBe(false);
});

test("outbound SDK requests identify DesignRail and retain the application conversation independently of credentials", async () => {
	await saveCustomEndpoint(draft());
	const model = (await listAvailableModels())[0];
	if (!model) throw new Error("No model fixture");
	const requests: Request[] = [];
	const mockedFetch = spyOn(globalThis, "fetch").mockImplementation(
		offlineFetch((request) => {
			requests.push(request);
			return Response.json({
				id: `response-${requests.length}`,
				object: "response",
				created_at: 1,
				status: "completed",
				model: model.id,
				output: [
					{
						id: `message-${requests.length}`,
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "header fixture", annotations: [] }],
					},
				],
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					total_tokens: 2,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens_details: { reasoning_tokens: 0 },
				},
			});
		}),
	);
	try {
		for (const sessionId of ["conversation-a", "conversation-a", "conversation-b"]) {
			const agent = new Agent({
				name: "Header fixture",
				model: createConfiguredModel(model, sessionId),
				modelSettings: responsesClientSettings,
			});
			expect(
				(await new Runner({ tracingDisabled: true }).run(agent, "check headers")).finalOutput,
			).toBe("header fixture");
		}
		await completeOnce({ prompt: "first one-shot" });
		await completeOnce({ prompt: "second one-shot" });
		expect(requests).toHaveLength(5);
		expect(
			requests.slice(0, 3).map((request) => request.headers.get("x-opencode-session")),
		).toEqual(["conversation-a", "conversation-a", "conversation-b"]);
		const oneShotIds = requests
			.slice(3)
			.map((request) => request.headers.get("x-opencode-session"));
		expect(new Set(oneShotIds).size).toBe(2);
		for (const id of oneShotIds) expect(id).toMatch(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/);
		for (const request of requests) {
			expect(request.url).toBe("https://opencode.ai/inference/go/openai/v1/responses");
			expect(request.headers.get("User-Agent")).toBe("DesignRail/0.1");
			expect(request.headers.get("authorization")).toBe("Bearer key-sentinel");
			expect(request.headers.get("x-opencode-session")).not.toBe("key-sentinel");
		}
		expect(() => createConfiguredModel(model, "")).toThrow("application session ID is required");
		expect(requests).toHaveLength(5);
	} finally {
		mockedFetch.mockRestore();
	}
});

test("model discovery identifies DesignRail without inventing a model conversation", async () => {
	const requests: Request[] = [];
	const mockedFetch = spyOn(globalThis, "fetch").mockImplementation(
		offlineFetch((request) => {
			requests.push(request);
			return Response.json({ data: [{ id: "deepseek-v4.1-flash" }] });
		}),
	);
	try {
		const result = await probeCustomEndpoint({ baseUrl: draft().baseUrl, apiKey: "key-sentinel" });
		expect(result.ok).toBe(true);
		expect(requests).toHaveLength(1);
		const request = requests[0];
		if (!request) throw new Error("No discovery request");
		expect(request.url).toBe("https://opencode.ai/inference/go/openai/v1/models");
		expect(request.headers.get("User-Agent")).toBe("DesignRail/0.1");
		expect(request.headers.get("x-opencode-session")).toBeNull();
	} finally {
		mockedFetch.mockRestore();
	}
});

test("public Responses adapter preserves existing output caps and headers through approval continuation", async () => {
	for (const [configured, expected] of [
		[512, 512],
		[32000, 8192],
	]) {
		const endpoint = draft();
		const existing = (await listCustomEndpoints())[0];
		if (existing) endpoint.id = existing.id;
		const first = endpoint.models[0];
		if (!first) throw new Error("Missing fixture model");
		first.maxTokens = configured ?? null;
		await saveCustomEndpoint(endpoint);
		const model = (await listAvailableModels())[0];
		if (!model) throw new Error("No model");
		const requests: Request[] = [];
		let effects = 0;
		const mock = spyOn(globalThis, "fetch").mockImplementation(
			offlineFetch((request) => {
				requests.push(request);
				return Response.json({
					id: `response-${requests.length}`,
					object: "response",
					created_at: 1,
					status: "completed",
					model: model.id,
					output:
						requests.length === 1
							? [
									{
										type: "function_call",
										name: "fixture_effect",
										call_id: "cap-call",
										arguments: "{}",
										status: "completed",
									},
								]
							: [
									{
										id: "answer",
										type: "message",
										role: "assistant",
										status: "completed",
										content: [{ type: "output_text", text: "complete", annotations: [] }],
									},
								],
					usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
				});
			}),
		);
		try {
			const build = () =>
				new Agent({
					name: "Output fixture",
					model: createConfiguredModel(model, "cap-conversation"),
					modelSettings: { ...responsesClientSettings, maxTokens: modelOutputBudget(model) },
					tools: [
						tool({
							name: "fixture_effect",
							description: "Test effect",
							parameters: z.object({}),
							needsApproval: true,
							execute: () => {
								effects++;
								return "once";
							},
						}),
					],
				});
			const runner = new Runner({ tracingDisabled: true });
			const pending = await runner.run(build(), "perform the effect");
			expect(effects).toBe(0);
			const state = await RunState.fromString(build(), pending.state.toString());
			const approval = state.getInterruptions()[0];
			if (!approval) throw new Error("Missing interruption");
			state.approve(approval);
			expect((await runner.run(build(), state)).finalOutput).toBe("complete");
			expect(effects).toBe(1);
			expect(requests).toHaveLength(2);
			for (const request of requests) {
				expect(request.headers.get("User-Agent")).toBe("DesignRail/0.1");
				expect(request.headers.get("x-opencode-session")).toBe("cap-conversation");
				const body = (await request.json()) as Record<string, unknown>;
				expect(body.max_output_tokens).toBe(expected);
				for (const key of ["reasoning", "prompt_cache_retention", "prompt_cache_key"])
					expect(body).not.toHaveProperty(key);
			}
		} finally {
			mock.mockRestore();
		}
	}
});

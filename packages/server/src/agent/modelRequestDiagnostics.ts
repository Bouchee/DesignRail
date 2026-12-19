import { randomUUID } from "node:crypto";
import {
	type Model,
	type ModelRequest,
	ModelTimeoutError,
	OpenAIResponsesModel,
} from "@openai/agents";
import OpenAI from "openai";
import { logger } from "../log";

const log = logger("model-request");

function errorCode(error: unknown) {
	const codes = [
		"ETIMEDOUT",
		"ECONNRESET",
		"ECONNREFUSED",
		"EPIPE",
		"ENOTFOUND",
		"UND_ERR_CONNECT_TIMEOUT",
		"UND_ERR_HEADERS_TIMEOUT",
		"UND_ERR_BODY_TIMEOUT",
		"UND_ERR_SOCKET",
	];
	for (let depth = 0; error instanceof Error && depth < 4; depth++, error = error.cause) {
		if ("code" in error && typeof error.code === "string" && codes.includes(error.code))
			return error.code;
	}
	return undefined;
}

export function responsesModel(
	client: OpenAI,
	modelId: string,
	sessionId: string,
	runId?: string,
): Model {
	const provider = new OpenAIResponsesModel(client, modelId);
	let sequence = 0;
	const failures = new WeakMap<object, string>();
	function attempt(request: ModelRequest, stream: boolean) {
		const identity = {
			sessionId,
			runId,
			requestId: randomUUID(),
			requestNumber: ++sequence,
			stream,
		};
		const started = performance.now();
		const elapsed = () => Math.round(performance.now() - started);
		let headersMs: number | undefined;
		let firstEventMs: number | undefined;
		let status: number | undefined;
		log.info(JSON.stringify({ ...identity, event: "start" }));
		const model = new OpenAIResponsesModel(
			client.withOptions({
				fetch: async (url, options) => {
					const response = await fetch(url, options);
					headersMs = elapsed();
					status = response.status;
					return response;
				},
			}),
			modelId,
		);
		return {
			model,
			event() {
				firstEventMs ??= elapsed();
			},
			end(outcome: "completed" | "closed" | "failed", error?: unknown) {
				if (error instanceof Error) failures.set(error, identity.requestId);
				const code = errorCode(error);
				let category: string | undefined;
				if (request.signal?.aborted)
					category =
						request.signal.reason instanceof ModelTimeoutError ||
						(request.signal.reason instanceof DOMException &&
							request.signal.reason.name === "TimeoutError")
							? "timeout"
							: "cancelled";
				else if (
					error instanceof OpenAI.APIConnectionTimeoutError ||
					code === "ETIMEDOUT" ||
					code?.endsWith("_TIMEOUT")
				)
					category = "timeout";
				else if (error instanceof OpenAI.APIConnectionError || code) category = "connection";
				else if (status !== undefined && status >= 400) category = "http";
				else if (outcome === "failed") category = "unknown";
				log.info(
					JSON.stringify({
						...identity,
						event: "end",
						outcome,
						category,
						code,
						status,
						durationMs: elapsed(),
						headersMs,
						firstEventMs,
					}),
				);
			},
		};
	}
	return {
		supportsPromptModelSelection: provider.supportsPromptModelSelection,
		getRetryAdvice(args) {
			const requestId = args.error instanceof Error && failures.get(args.error);
			if (requestId)
				log.info(
					JSON.stringify({
						event: "attempt.failed",
						sessionId,
						runId,
						requestId,
						attempt: args.attempt,
					}),
				);
			return provider.getRetryAdvice(args);
		},
		async getResponse(request) {
			const call = attempt(request, false);
			try {
				const response = await call.model.getResponse(request);
				call.end("completed");
				return response;
			} catch (error) {
				call.end("failed", error);
				throw error;
			}
		},
		async *getStreamedResponse(request) {
			const call = attempt(request, true);
			let outcome: "completed" | "closed" | "failed" = "closed";
			let failure: unknown;
			try {
				for await (const event of call.model.getStreamedResponse(request)) {
					call.event();
					if (event.type === "response_done") outcome = "completed";
					yield event;
				}
			} catch (error) {
				outcome = "failed";
				failure = error;
				throw error;
			} finally {
				call.end(outcome, failure);
			}
		},
	};
}

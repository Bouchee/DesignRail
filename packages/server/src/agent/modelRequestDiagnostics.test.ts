import { expect, spyOn, test } from "bun:test";
import { Agent, type ModelRequest, Runner, setTracingDisabled, withTrace } from "@openai/agents";
import OpenAI from "openai";
import { responsesClientSettings } from "./modelConfiguration";
import { responsesModel } from "./modelRequestDiagnostics";

if (process.env.DESIGNRAIL_REQUEST_DIAGNOSTIC_FIXTURE === "1") {
	test("records the provider attempts, stage and cancellation without payloads", async () => {
		setTracingDisabled(true);
		const lines: string[] = [];
		const output = spyOn(process.stderr, "write").mockImplementation((chunk) => {
			lines.push(String(chunk));
			return true;
		});
		let requests = 0;
		let scenario = "retry";
		const response = {
			id: "resp_fixture",
			object: "response",
			model: "test",
			created_at: 1,
			status: "completed",
			output: [
				{
					id: "msg_fixture",
					type: "message",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "finished", annotations: [] }],
				},
			],
		};
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch() {
				requests++;
				if (scenario === "slow-headers") await Bun.sleep(600);
				if (scenario === "stream")
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(
									new TextEncoder().encode(
										`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_fixture", status: "in_progress" } })}\n\n`,
									),
								);
							},
						}),
						{ headers: { "Content-Type": "text/event-stream" } },
					);
				if (requests === 1)
					return Response.json(
						{ error: { message: "PRIVATE_PROVIDER_DATA" } },
						{ status: 503, headers: { "retry-after-ms": "1" } },
					);
				return Response.json(response);
			},
		});
		try {
			const model = responsesModel(
				new OpenAI({
					apiKey: "PRIVATE_KEY",
					baseURL: server.url.href,
					maxRetries: 0,
					timeout: 250,
				}),
				"test",
				"session",
				"run",
			);
			const agent = new Agent({ name: "fixture", model, modelSettings: responsesClientSettings });
			const answer = await new Runner({ tracingDisabled: true }).run(agent, "PRIVATE_INPUT");
			expect(answer.finalOutput).toBe("finished");
			const req: ModelRequest = {
				input: "PRIVATE_INPUT",
				modelSettings: {},
				tools: [],
				outputType: "text",
				handoffs: [],
				tracing: false,
			};
			scenario = "slow-headers";
			await expect(withTrace("request fixture", () => model.getResponse(req))).rejects.toThrow(
				"timed out",
			);
			scenario = "stream";
			for (const kind of ["AbortError", "TimeoutError"]) {
				const controller = new AbortController();
				const iterator = model
					.getStreamedResponse({ ...req, signal: controller.signal })
					[Symbol.asyncIterator]();
				expect((await iterator.next()).value?.type).toBe("response_started");
				await Bun.sleep(35);
				controller.abort(new DOMException("PRIVATE_REASON", kind));
				try {
					await iterator.next();
				} catch {
					/* SDK may throw while reading the aborted body. */
				}
				await iterator.return?.();
			}
			expect(requests).toBe(5);
			const raw = lines.filter((line) => line.includes("[model-request]")).join("");
			expect(raw).not.toContain("PRIVATE");
			expect(raw).not.toContain(server.url.host);
			const events = raw
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
			const ends = events.filter((e) => e.event === "end");
			expect(ends.map((e) => e.requestNumber)).toEqual([1, 2, 3, 4, 5]);
			expect(ends.map((e) => e.category)).toEqual([
				"http",
				undefined,
				"timeout",
				"cancelled",
				"timeout",
			]);
			expect(events.find((e) => e.event === "attempt.failed")).toMatchObject({
				attempt: 1,
				requestId: ends[0].requestId,
			});
			for (const e of ends) {
				expect(e).toMatchObject({ sessionId: "session", runId: "run" });
				expect(
					events.filter((o) => o.event === "start" && o.requestId === e.requestId),
				).toHaveLength(1);
			}
			expect(ends[2].headersMs).toBeUndefined();
			expect(ends[2].durationMs).toBeGreaterThanOrEqual(240);
			for (const e of ends.slice(3)) {
				expect(e.outcome).not.toBe("completed");
				expect(e.status).toBe(200);
				expect(e.firstEventMs).toBeGreaterThanOrEqual(e.headersMs);
				expect(e.durationMs - e.firstEventMs).toBeGreaterThanOrEqual(25);
			}
		} finally {
			await server.stop(true);
			output.mockRestore();
		}
	});
} else {
	test("model attempt diagnostics against a loopback Responses endpoint", () => {
		const child = Bun.spawnSync([process.execPath, "test", import.meta.path], {
			env: { ...process.env, DESIGNRAIL_REQUEST_DIAGNOSTIC_FIXTURE: "1" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: 12000,
		});
		expect(child.exitCode, child.stderr.toString()).toBe(0);
	}, 15000);
}

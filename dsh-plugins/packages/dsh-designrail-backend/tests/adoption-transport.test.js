import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runMcpSession } from "../lib/supervisor.js";

const message = '核对目标与原件\n{"value":9007199254740993,"limit":15.0}';

function fixture(t, mode, confirmAdoption, options = {}) {
	const projectPath = mkdtempSync(join(tmpdir(), "adopt-form-"));
	t.after(() => rmSync(projectPath, { recursive: true, force: true }));
	const serverPy = join(projectPath, "service.py");
	writeFileSync(
		serverPy,
		`
import json,sys,time
mode=${JSON.stringify(mode)}
def send(data): print(json.dumps({"jsonrpc":"2.0",**data}),flush=True)
init=json.loads(input())
trusted="--trusted-adoption" in sys.argv
assert trusted==(mode!="ordinary")
assert init["params"]["capabilities"]==({"elicitation":{"form":{}}} if trusted else {})
send({"id":init["id"],"result":{}})
assert json.loads(input())["method"]=="notifications/initialized"
call=json.loads(input())
schema={"type":"object","properties":{"adopt":{"type":"boolean","title":"Adopt the listed scope"}},"required":["adopt"]}
if mode=="unknown": schema["properties"]["other"]={"type":"boolean"}
params={"mode":"form","message":${JSON.stringify(message)},"requestedSchema":schema}
request={"method":"elicitation/create","params":params,"id":call["id"]}
send(request)
if mode=="exit": sys.exit(1)
if mode=="repeat": send(request)
answer=json.loads(input())
assert answer["id"]==call["id"]
send({"id":call["id"],"result":{"structuredContent":answer["result"]}})
time.sleep(10)
`,
	);
	let teardown;
	const run = () =>
		runMcpSession(
			{
				projectPath,
				serverPy,
				confirmAdoption,
				...options,
				onTeardown: (info) => {
					teardown = info;
				},
			},
			({ callTool }) =>
				callTool("scheme_decide", { purpose: mode === "outside" ? "review" : "adopt" }),
		);
	return async () => {
		try {
			return (await run()).value.structuredContent;
		} finally {
			assert(teardown.groupReaped && teardown.scratchRemoved);
			assert.deepEqual(readdirSync(projectPath), ["service.py"]);
		}
	};
}

test("adoption uses an independent request id space and only literal true grants the form", async (t) => {
	for (const choice of [true, false, "true"]) {
		let shown;
		const run = fixture(t, "valid", async (text) => {
			shown = text;
			return choice;
		});
		assert.deepEqual(
			await run(),
			choice === true ? { action: "accept", content: { adopt: true } } : { action: "decline" },
		);
		assert.equal(shown, message);
	}
});
test("ordinary sessions, unrelated decisions and extra fields cannot solicit approval", async (t) => {
	for (const mode of ["ordinary", "outside", "unknown"]) {
		let shown = false;
		const run = fixture(
			t,
			mode,
			mode === "ordinary"
				? undefined
				: async () => {
						shown = true;
						return true;
					},
		);
		await assert.rejects(run, /Unexpected MCP server request/);
		assert.equal(shown, false);
	}
});
test("timeout, cancellation, service exit and a second form close the outstanding prompt", async (t) => {
	for (const mode of ["timeout", "cancel", "exit", "repeat"]) {
		const controller = new AbortController();
		let form;
		const run = fixture(
			t,
			mode,
			async (_, signal) => {
				form = signal;
				if (mode === "cancel") controller.abort();
				return new Promise((resolve) =>
					signal.addEventListener("abort", () => resolve(false), { once: true }),
				);
			},
			{ signal: controller.signal, timeoutMs: mode === "timeout" ? 800 : 3000 },
		);
		await assert.rejects(
			run,
			/timed out|aborted|exited unexpectedly|Unexpected MCP server request/,
		);
		assert.equal(form?.aborted, true);
	}
});

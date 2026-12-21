import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { Manifest } from "@openai/agents/sandbox";
import { UnixLocalSandboxClient } from "@openai/agents/sandbox/local";
import { createSelectionExecution } from "./selectionExecution";

test.skipIf(process.platform === "win32")(
	"real Unix-local selection execution preserves bytes and reaps processes",
	async () => {
		const base = mkdtempSync(join(realpathSync(tmpdir()), "selection-sdk-"));
		const cwd = join(base, "很长的中文工作树 ".repeat(8).trim());
		mkdirSync(cwd);
		const python = Bun.which("python3");
		if (!python) throw new Error("Python 3 is required");
		const execution = createSelectionExecution(python, cwd);
		try {
			const session = await new UnixLocalSandboxClient().create(
				new Manifest({
					root: "/workspace",
					extraPathGrants: [{ path: cwd, readOnly: true }],
					environment: execution.environment,
				}),
			);
			const exec = session.exec.bind(session);
			const writeStdin = session.writeStdin.bind(session);
			const yielded = new Set<number>();
			const reaped = new Set<number>();
			session.exec = async (args) => {
				const result = await exec(args);
				if (result.sessionId !== undefined) yielded.add(result.sessionId);
				return result;
			};
			session.writeStdin = async (args) => {
				const result = await writeStdin(args);
				if (result.includes("Process exited with code")) reaped.add(args.sessionId);
				return result;
			};
			try {
				const service = join(base, "service");
				const script = (source: string) =>
					writeFileSync(
						service,
						`#!${python}
import os,sys,json,time
assert os.environ["PATH"]=="/usr/bin:/bin" and "OPENAI_API_KEY" not in os.environ
assert sys.argv[1:5]==["--project",os.getcwd(),"--supervised-pgid",str(os.getpgrp())]
${source}
`,
						{ mode: 0o700 },
					);
				const signal = new AbortController().signal;
				const dist = process.env.DESIGN_MCP_TEST_DATA;
				if (dist) {
					const result = await execution.run(
						session,
						join(dist, "design-mcp/design-mcp"),
						async (transport) => {
							const client = new Client({ name: "test", version: "1" });
							try {
								await client.connect(transport);
								const res = await client.callTool({ name: "selection_sessions", arguments: {} });
								return res.structuredContent;
							} finally {
								await client.close();
							}
						},
						signal,
						{ timeoutMs: 5000 },
					);
					expect(result).toMatchObject({ ok: true, sessions: [] });
				}
				script(`for line in sys.stdin:
    data=json.loads(line)
    print(json.dumps(dict(jsonrpc="2.0",id=data["id"],result=dict(text=data["params"]["text"]*5)),ensure_ascii=False),flush=True)`);
				const payload = "中文12.0".repeat(126000);
				await execution.run(
					session,
					service,
					async (transport) => {
						await transport.start();
						for (let id = 0; id < 3; id++) {
							const message = Promise.withResolvers<unknown>();
							transport.onmessage = message.resolve;
							transport.onclose = () => message.reject(new Error("Closed"));
							await transport.send({
								jsonrpc: "2.0",
								id,
								method: "echo",
								params: { text: payload },
							});
							expect(await message.promise).toEqual({
								jsonrpc: "2.0",
								id,
								result: { text: payload.repeat(5) },
							});
						}
					},
					signal,
				);
				script("sys.stdin.readline(); print('{}', flush=True); time.sleep(30)");
				await expect(
					execution.run(
						session,
						service,
						async (transport) => {
							const client = new Client({ name: "test", version: "1" });
							try {
								await client.connect(transport);
							} finally {
								await client.close();
							}
						},
						signal,
						{ timeoutMs: 2000 },
					),
				).rejects.toThrow();
				const pids = join(cwd, "pids");
				expect(readdirSync(cwd)).toEqual([]);
				const sibling = `.mcp-${"a".repeat(32)}`;
				mkdirSync(join(cwd, sibling));
				writeFileSync(join(cwd, sibling, "keep"), "other");
				script(`import re
assert sys.argv[5]=="--supervised-scratch" and re.fullmatch(r"[.]mcp-[0-9a-f]{32}",sys.argv[6])
assert os.stat(sys.argv[6]).st_mode & 0o777 == 0o700
open(os.path.join(sys.argv[6],"draft.json"),"w").write("private")
f = open("pids", "a", buffering=1)
f.write(str(os.getpid())+chr(10))
if os.fork()==0:
    f.write(str(os.getpid())+chr(10))
    if os.fork()==0: f.write(str(os.getpid())+chr(10))
time.sleep(30)`);
				const controller = new AbortController();
				const pending = async () => new Promise<never>(() => {});
				const aborted = execution.run(session, service, pending, controller.signal, {
					scratch: true,
				});
				const checked = aborted.catch((error: unknown) => error);
				let ids: number[] = [];
				const until = Date.now() + 3_000;
				while (ids.length !== 3 && Date.now() < until) {
					await Bun.sleep(20);
					try {
						ids = readFileSync(pids, "utf8").trim().split("\n").map(Number);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
				}
				controller.abort();
				expect(await checked).toBeInstanceOf(Error);
				expect(ids).toHaveLength(3);
				expect(readdirSync(cwd).filter((x) => x.startsWith(".mcp-"))).toEqual([sibling]);
				expect(readFileSync(join(cwd, sibling, "keep"), "utf8")).toBe("other");
				for (const pid of ids) expect(() => process.kill(pid, 0)).toThrow();
				script(`os.rename(sys.argv[6],"moved")
os.mkdir(sys.argv[6])
open(os.path.join(sys.argv[6],"keep"),"w").write("replacement")
open("replacement","w").write(sys.argv[6])`);
				await expect(
					execution.run(session, service, async () => {}, signal, { scratch: true }),
				).rejects.toThrow("scratch directory changed");
				expect(
					readFileSync(join(cwd, readFileSync(join(cwd, "replacement"), "utf8"), "keep"), "utf8"),
				).toBe("replacement");
				const firstExec = session.exec.bind(session);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				session.exec = async (args) => {
					entered.resolve();
					await release.promise;
					return firstExec(args);
				};
				const early = new AbortController();
				const markerPath = join(cwd, "disallowed-launch");
				script('open("disallowed-launch","w").close()');
				const cancelled = execution
					.run(session, service, pending, early.signal)
					.catch((error: unknown) => error);
				await entered.promise;
				early.abort();
				release.resolve();
				expect(await cancelled).toBeInstanceOf(Error);
				expect(existsSync(markerPath)).toBe(false);
				session.exec = firstExec;
				script("pass");
				await expect(
					execution.run(session, service, pending, signal, { timeoutMs: 1500 }),
				).rejects.toThrow("disconnect");
				script("time.sleep(30)");
				await expect(
					execution.run(session, service, pending, signal, { timeoutMs: 150 }),
				).rejects.toThrow("timeout");
				expect(readdirSync(execution.environment.DESIGNRAIL_SELECTION_ROOT)).toEqual([
					"supervisor.py",
				]);
				expect(yielded.size).toBeGreaterThanOrEqual(4);
				expect(reaped).toEqual(yielded);
			} finally {
				await session.close();
			}
		} finally {
			await execution.close();
			rmSync(base, { force: true, recursive: true });
		}
	},
	25_000,
);

test.skipIf(process.platform === "win32")(
	"the real SDK selection supervisor kills its group on control EOF",
	async () => {
		const cwd = mkdtempSync(join(realpathSync(tmpdir()), "selection-sdk-eof-"));
		const python = Bun.which("python3");
		if (!python) throw new Error("Python 3 is required");
		const execution = createSelectionExecution(python, cwd);
		const root = execution.environment.DESIGNRAIL_SELECTION_ROOT;
		const operation = randomBytes(16).toString("hex");
		const token = randomBytes(32);
		const challenge = randomBytes(32).toString("hex");
		const directory = join(root, operation);
		mkdirSync(directory, { mode: 0o700 });
		const registered = Promise.withResolvers<number>();
		let connection: Socket | undefined;
		let stream: Socket | undefined;
		const server = createServer((socket) => {
			socket.write(`${challenge}\n`);
			let data = "";
			socket.on("data", (bytes) => {
				data += bytes.toString("ascii");
				const newline = data.indexOf("\n");
				if (newline < 0) return;
				const line = data.slice(0, newline);
				data = data.slice(newline + 1);
				if (line === createHmac("sha256", token).update(challenge).digest("hex")) {
					if (!connection) {
						connection = socket;
						socket.write("grant\n");
					} else {
						stream = socket;
						socket.write("stream\n");
					}
				} else if (/^group [1-9][0-9]*$/.test(line)) {
					socket.write("run\n");
					registered.resolve(Number(line.slice(6)));
				}
			});
		});
		try {
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Test listener did not bind");
			const marker = join(cwd, "child");
			const command = join(cwd, "probe");
			writeFileSync(
				command,
				`#!${python}
import os,time
if os.fork()==0:
    with open("child.tmp","w") as f: f.write(str(os.getpid()))
    os.replace("child.tmp","child")
time.sleep(30)
`,
				{ mode: 0o700 },
			);
			writeFileSync(
				join(directory, "request.json"),
				JSON.stringify({
					command,
					port: address.port,
					token: token.toString("hex"),
					timeout_ms: 8_000,
				}),
				{ mode: 0o600 },
			);
			const session = await new UnixLocalSandboxClient().create(
				new Manifest({
					root: "/workspace",
					environment: execution.environment,
					extraPathGrants: [{ path: cwd, readOnly: true }],
				}),
			);
			try {
				const first = await session.exec({
					cmd: `exec "$DESIGNRAIL_SELECTION_PYTHON" -I -B "$DESIGNRAIL_SELECTION_SUPERVISOR" ${operation}`,
					workdir: cwd,
					shell: "/bin/sh",
					login: false,
					tty: false,
					yieldTimeMs: 50,
				});
				const parent = await registered.promise;
				const deadline = Date.now() + 3_000;
				while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(20);
				const child = Number(readFileSync(marker, "utf8"));
				expect(child).toBeGreaterThan(1);
				if (!first.sessionId) throw new Error("Supervisor exited before EOF probe");
				connection?.destroy();
				let reply: string;
				do {
					reply = await session.writeStdin({
						sessionId: first.sessionId,
						chars: "",
						yieldTimeMs: 50,
					});
				} while (!reply.includes("Process exited with code") && Date.now() < deadline);
				expect(reply).toContain("Process exited with code");
				for (const pid of [parent, child]) expect(() => process.kill(pid, 0)).toThrow();
				expect(existsSync(join(directory, "complete.json"))).toBe(false);
			} finally {
				await session.close();
			}
		} finally {
			connection?.destroy();
			stream?.destroy();
			server.close();
			await execution.close();
			rmSync(cwd, { force: true, recursive: true });
		}
	},
	10_000,
);

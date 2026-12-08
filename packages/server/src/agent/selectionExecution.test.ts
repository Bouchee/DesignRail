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
				const marker = `/workspace '${cwd}' ${session.resolveSandboxPath("/workspace")} 中文"`;
				const script =
					"import os,sys,time; assert os.getenv('OPENAI_API_KEY') is None; assert os.environ['PATH']=='/usr/bin:/bin'; time.sleep(.12); sys.stdout.buffer.write(sys.argv[1].encode()+b'x'*int(sys.argv[2]))";
				const signal = new AbortController().signal;
				for (const size of [1024 ** 2 - 1, 1024 ** 2 + 1, 4 * 1024 ** 2]) {
					const bytes = size - Buffer.byteLength(marker);
					const result = await execution.run(
						session,
						() => ["-c", script, marker, String(bytes)],
						signal,
					);
					expect(result).toEqual({ exitCode: 0, raw: marker + "x".repeat(bytes) });
				}
				await expect(
					execution.run(session, () => ["-c", script, marker, String(4 * 1024 ** 2)], signal),
				).rejects.toThrow("output_limit");
				const pids = join(cwd, "pids");
				const controller = new AbortController();
				const aborted = execution.run(
					session,
					() => [
						"-c",
						[
							"import os, time, sys",
							"f = open(sys.argv[1], 'a', buffering=1)",
							"f.write(str(os.getpid())+'\\n')",
							"if os.fork() == 0:",
							"    f.write(str(os.getpid())+'\\n')",
							"    if os.fork() == 0: f.write(str(os.getpid())+'\\n')",
							"time.sleep(30)",
						].join("\n"),
						pids,
					],
					controller.signal,
				);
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
				for (const pid of ids) expect(() => process.kill(pid, 0)).toThrow();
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
				const cancelled = execution
					.run(
						session,
						() => ["-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).touch()", markerPath],
						early.signal,
					)
					.catch((error: unknown) => error);
				await entered.promise;
				early.abort();
				release.resolve();
				expect(await cancelled).toBeInstanceOf(Error);
				expect(existsSync(markerPath)).toBe(false);
				session.exec = firstExec;
				await expect(
					execution.run(session, () => ["-c", "import time; time.sleep(30)"], signal, 150),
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
	12_000,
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
		const server = createServer((socket) => {
			connection = socket;
			socket.write(`${challenge}\n`);
			let data = "";
			socket.on("data", (bytes) => {
				data += bytes.toString("ascii");
				const newline = data.indexOf("\n");
				if (newline < 0) return;
				const line = data.slice(0, newline);
				data = data.slice(newline + 1);
				if (line === createHmac("sha256", token).update(challenge).digest("hex")) {
					socket.write("grant\n");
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
			writeFileSync(
				join(directory, "request.json"),
				JSON.stringify({
					args: [
						"-c",
						[
							"import os,sys,time",
							"if os.fork() == 0: open(sys.argv[1], 'w').write(str(os.getpid()))",
							"time.sleep(30)",
						].join("\n"),
						marker,
					],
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
			server.close();
			await execution.close();
			rmSync(cwd, { force: true, recursive: true });
		}
	},
	10_000,
);

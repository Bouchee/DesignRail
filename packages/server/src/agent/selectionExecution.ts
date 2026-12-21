import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type JSONRPCMessage,
	ReadBuffer,
	serializeMessage,
	type Transport,
} from "@modelcontextprotocol/client";
import type { UnixLocalSandboxSession } from "@openai/agents/sandbox/local";
import { selectionSupervisor } from "./selectionSupervisor";

// The SDK command stream truncates large replies. MCP has a dedicated authenticated socket.
class SelectionTransport implements Transport {
	onclose: Transport["onclose"];
	onerror: Transport["onerror"];
	onmessage: Transport["onmessage"];
	private readonly stream: Socket;
	private closing = false;
	get closedByClient() {
		return this.closing;
	}
	constructor(stream: Socket) {
		this.stream = stream;
	}
	async start() {
		const reader = new ReadBuffer({ maxBufferSize: 16 * 1024 * 1024 });
		this.stream.on("close", () => this.onclose?.());
		this.stream.on("data", (chunk: Buffer) => {
			try {
				reader.append(chunk);
				for (let msg = reader.readMessage(); msg; msg = reader.readMessage()) this.onmessage?.(msg);
			} catch {
				this.stream.destroy();
				this.onerror?.(new Error("Invalid selection MCP frame"));
			}
		});
	}
	async send(message: JSONRPCMessage) {
		if (!this.stream.writable) throw new Error("Selection MCP stream closed");
		this.stream.write(serializeMessage(message));
	}
	async close() {
		this.closing = true;
		if (this.stream.writable) this.stream.end();
	}
}

function removeScratch(scratchPath: string, owned: number) {
	const original = fstatSync(owned, { bigint: true });
	const current = lstatSync(scratchPath, { bigint: true, throwIfNoEntry: false });
	if (
		current &&
		(current.dev !== original.dev || current.ino !== original.ino || !current.isDirectory())
	)
		throw new Error("Selection scratch directory changed");
	if (current) rmSync(scratchPath, { recursive: true });
}

async function reap(
	session: UnixLocalSandboxSession,
	result: Awaited<ReturnType<UnixLocalSandboxSession["exec"]>>,
) {
	if (result.sessionId === undefined) return result.exitCode ?? undefined;
	const deadline = Date.now() + 4_000;
	do {
		const reply = await session.writeStdin({
			sessionId: result.sessionId,
			chars: "",
			yieldTimeMs: 50,
		});
		const status = reply.split("\n", 3)[2];
		const exit = /^Process exited with code (-?\d+)$/.exec(status ?? "");
		if (exit) return Number(exit[1]);
		if (status !== `Process running with session ID ${result.sessionId}`) break;
	} while (Date.now() < deadline);
	throw new Error("Selection SDK process did not settle");
}

function signalGroup(group: number, signal: NodeJS.Signals | 0) {
	try {
		process.kill(-group, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		return false;
	}
}

async function reapLostGroup(group: number) {
	if (!signalGroup(group, "SIGKILL")) return;
	const end = Date.now() + 2_000;
	while (Date.now() < end) {
		if (!signalGroup(group, 0)) return;
		await Bun.sleep(20);
	}
	if (signalGroup(group, 0)) throw new Error("Selection process group did not exit");
}

export function createSelectionExecution(python: string, cwd: string) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "designrail-selection-"));
	const supervisor = join(root, "supervisor.py");
	writeFileSync(supervisor, selectionSupervisor, { mode: 0o600, flag: "wx" });
	const environment = {
		DESIGNRAIL_SELECTION_ROOT: root,
		DESIGNRAIL_SELECTION_PYTHON: python,
		DESIGNRAIL_SELECTION_SUPERVISOR: supervisor,
	};
	let active: Promise<unknown> | undefined;

	async function execute<T>(
		session: UnixLocalSandboxSession,
		command: string,
		call: (transport: Transport) => Promise<T>,
		signal: AbortSignal,
		timeoutMs: number,
		scratch: boolean,
	) {
		signal.throwIfAborted();
		const operation = randomBytes(16).toString("hex");
		const directory = join(root, operation);
		mkdirSync(directory, { mode: 0o700 });
		const token = randomBytes(32);
		const done = Promise.withResolvers<string>();
		let peer: Socket | undefined;
		let stream: Socket | undefined;
		let result: Promise<T> | undefined;
		let group: number | undefined;
		let confirmed = false;
		let cancelled = false;
		let disconnected = false;
		const connections = new Set<Socket>();
		const server = createServer((socket) => {
			connections.add(socket);
			socket.on("error", () => socket.destroy());
			socket.on("close", () => {
				connections.delete(socket);
				if (socket === peer) done.resolve("disconnect");
			});
			const challenge = randomBytes(32).toString("hex");
			const expected = createHmac("sha256", token).update(challenge).digest();
			let buffer = "";
			socket.setTimeout(2_000, () => socket.destroy());
			socket.write(`${challenge}\n`);
			socket.on("data", function authenticate(chunk: Buffer) {
				buffer += chunk.toString("ascii");
				if (buffer.length > 256) return void socket.destroy();
				let newline = buffer.indexOf("\n");
				while (newline >= 0) {
					const line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					if (socket !== peer) {
						if (
							cancelled ||
							stream ||
							!/^[a-f0-9]{64}$/.test(line) ||
							!timingSafeEqual(expected, Buffer.from(line, "hex"))
						)
							return void socket.destroy();
						socket.setTimeout(0);
						if (!peer) {
							peer = socket;
							socket.write("grant\n");
						} else {
							stream = socket;
							socket.off("data", authenticate);
							server.close();
							for (const other of connections)
								if (other !== peer && other !== stream) other.destroy();
							stream.write("stream\n");
							return;
						}
					} else if (group === undefined && /^group [1-9][0-9]{0,8}$/.test(line)) {
						group = Number(line.slice(6));
						if (cancelled || !stream) {
							socket.write("cancel\n");
							return;
						}
						socket.write("run\n");
						const transport = new SelectionTransport(stream);
						stream.once("close", () => {
							if (!transport.closedByClient && !cancelled) {
								disconnected = true;
								cancel();
							}
						});
						result = Promise.resolve()
							.then(() => call(transport))
							.finally(() => transport.close());
						void result.catch(() => {
							if (!cancelled && !confirmed) cancel();
						});
					} else if (group !== undefined && /^done (ok|timeout|failed|cancelled)$/.test(line)) {
						confirmed = true;
						done.resolve(line.slice(5));
					} else {
						socket.destroy();
					}
					newline = buffer.indexOf("\n");
				}
			});
		});
		function revoke() {
			cancelled = true;
			if (!peer) done.resolve("cancelled");
			server.close();
			for (const socket of connections) {
				if (socket === peer) socket.write("cancel\n");
				else socket.destroy();
			}
		}
		let deadline: ReturnType<typeof setTimeout> | undefined;
		let cleanupDeadline: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		function cancel() {
			revoke();
			cleanupDeadline ??= setTimeout(() => done.resolve("cleanup_timeout"), 4_000);
		}
		let launched: ReturnType<UnixLocalSandboxSession["exec"]> | undefined;
		let sdkExit: number | undefined;
		const scratchName = `.mcp-${operation}`;
		const scratchPath = join(cwd, scratchName);
		let owned: number | undefined;
		try {
			const listening = Promise.withResolvers<void>();
			server.once("error", listening.reject);
			server.listen(0, "127.0.0.1", listening.resolve);
			await listening.promise;
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Selection control listener unavailable");
			if (scratch) {
				mkdirSync(scratchPath, { mode: 0o700 });
				// Keep the inode allocated so a replacement directory cannot reuse its identity.
				owned = openSync(
					scratchPath,
					constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
				);
			}
			writeFileSync(
				join(directory, "request.json"),
				JSON.stringify({
					command,
					scratch,
					port: address.port,
					token: token.toString("hex"),
					timeout_ms: timeoutMs,
				}),
				{ mode: 0o600, flag: "wx" },
			);
			signal.addEventListener("abort", cancel, { once: true });
			signal.throwIfAborted();
			deadline = setTimeout(() => {
				timedOut = true;
				cancel();
			}, timeoutMs);
			launched = session.exec({
				cmd: `exec "$DESIGNRAIL_SELECTION_PYTHON" -I -B "$DESIGNRAIL_SELECTION_SUPERVISOR" ${operation}`,
				workdir: cwd,
				shell: "/bin/sh",
				login: false,
				tty: false,
				yieldTimeMs: 50,
			});
			const first = await launched;
			if (first.sessionId === undefined && first.exitCode !== 0) done.resolve("launch_failed");
			const reason = await done.promise;
			sdkExit = await reap(session, first);
			signal.throwIfAborted();
			if (disconnected) throw new Error("Selection MCP disconnected before completion.");
			if (cancelled && !timedOut && confirmed && result) await result;
			if (timedOut || reason !== "ok" || sdkExit !== 0 || !confirmed || !result)
				throw new Error(
					`Selection execution failed (${timedOut ? "timeout" : reason}); read the current workflow before retrying.`,
				);
			return await result;
		} finally {
			clearTimeout(deadline);
			clearTimeout(cleanupDeadline);
			signal.removeEventListener("abort", cancel);
			revoke();
			for (const socket of connections) socket.destroy();
			try {
				try {
					if (group !== undefined && !confirmed) await reapLostGroup(group);
				} finally {
					if (launched && sdkExit === undefined) {
						await launched.catch(() => undefined);
						await session.stop();
					}
				}
			} finally {
				try {
					if (owned !== undefined) {
						removeScratch(scratchPath, owned);
					}
				} finally {
					if (owned !== undefined) closeSync(owned);
					rmSync(directory, { force: true, recursive: true });
				}
			}
		}
	}

	return {
		environment,
		get running() {
			return active !== undefined;
		},
		async run<T>(
			session: UnixLocalSandboxSession,
			command: string,
			call: (transport: Transport) => Promise<T>,
			signal: AbortSignal,
			{ timeoutMs = 60_000, scratch = false }: { timeoutMs?: number; scratch?: boolean } = {},
		) {
			if (active) throw new Error("Wait for the previous selection command to finish");
			const pending = execute(session, command, call, signal, timeoutMs, scratch);
			active = pending;
			try {
				return await pending;
			} finally {
				active = undefined;
			}
		},
		async close() {
			await active?.catch(() => undefined);
			rmSync(root, { recursive: true, force: true });
		},
	};
}

export type SelectionExecution = ReturnType<typeof createSelectionExecution>;

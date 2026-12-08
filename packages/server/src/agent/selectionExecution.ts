import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UnixLocalSandboxSession } from "@openai/agents/sandbox/local";
import { z } from "zod";
import { selectionSupervisor } from "./selectionSupervisor";

const limit = 4 * 1024 * 1024;
const completion = z.strictObject({
	operation: z.string(),
	exit_code: z.number().int(),
	bytes: z.number().int().min(0).max(limit),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

function privateFile(path: string, maxBytes: number) {
	if (realpathSync(path) !== path) throw new Error("Invalid private selection result path");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		if (
			!info.isFile() ||
			info.uid !== process.getuid?.() ||
			(info.mode & 0o777) !== 0o600 ||
			info.nlink !== 1 ||
			info.size > maxBytes
		)
			throw new Error("Invalid private selection result file");
		const raw = readFileSync(fd);
		const after = fstatSync(fd);
		if (raw.length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs)
			throw new Error("Selection result changed during read");
		return raw;
	} finally {
		closeSync(fd);
	}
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
	const root = mkdtempSync(join(realpathSync(tmpdir()), "raildesign-selection-"));
	const supervisor = join(root, "supervisor.py");
	writeFileSync(supervisor, selectionSupervisor, { mode: 0o600, flag: "wx" });
	const environment = {
		DESIGNRAIL_SELECTION_ROOT: root,
		DESIGNRAIL_SELECTION_PYTHON: python,
		DESIGNRAIL_SELECTION_SUPERVISOR: supervisor,
	};
	let active: Promise<unknown> | undefined;

	async function execute(
		session: UnixLocalSandboxSession,
		build: (directory: string) => string[],
		signal: AbortSignal,
		timeoutMs: number,
	) {
		signal.throwIfAborted();
		const operation = randomBytes(16).toString("hex");
		const directory = join(root, operation);
		mkdirSync(directory, { mode: 0o700 });
		const token = randomBytes(32);
		const done = Promise.withResolvers<string>();
		let peer: Socket | undefined;
		let group: number | undefined;
		let confirmed = false;
		let cancelled = false;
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
			socket.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("ascii");
				if (buffer.length > 256) return void socket.destroy();
				let newline = buffer.indexOf("\n");
				while (newline >= 0) {
					const line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					if (socket !== peer) {
						if (
							cancelled ||
							peer ||
							!/^[a-f0-9]{64}$/.test(line) ||
							!timingSafeEqual(expected, Buffer.from(line, "hex"))
						)
							return void socket.destroy();
						peer = socket;
						socket.setTimeout(0);
						server.close();
						for (const other of connections) if (other !== peer) other.destroy();
						socket.write("grant\n");
					} else if (group === undefined && /^group [1-9][0-9]{0,8}$/.test(line)) {
						group = Number(line.slice(6));
						socket.write(cancelled ? "cancel\n" : "run\n");
					} else if (
						group !== undefined &&
						/^done (ok|timeout|output_limit|cancelled)$/.test(line)
					) {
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
		try {
			const args = build(directory);
			const listening = Promise.withResolvers<void>();
			server.once("error", listening.reject);
			server.listen(0, "127.0.0.1", listening.resolve);
			await listening.promise;
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Selection control listener unavailable");
			writeFileSync(
				join(directory, "request.json"),
				JSON.stringify({
					args,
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
			if (timedOut || reason !== "ok" || sdkExit !== 0 || !confirmed)
				throw new Error(
					`Selection execution failed (${timedOut ? "timeout" : reason}); read the current workflow before retrying.`,
				);
			const record = completion.parse(
				JSON.parse(privateFile(join(directory, "complete.json"), 1024).toString("utf8")),
			);
			const raw = privateFile(join(directory, "result"), limit);
			if (
				record.operation !== operation ||
				record.bytes !== raw.length ||
				record.sha256 !== createHash("sha256").update(raw).digest("hex")
			)
				throw new Error("Selection result receipt mismatch");
			return {
				exitCode: record.exit_code,
				raw: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
			};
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
				rmSync(directory, { force: true, recursive: true });
			}
		}
	}

	return {
		environment,
		async run(
			session: UnixLocalSandboxSession,
			build: (directory: string) => string[],
			signal: AbortSignal,
			timeoutMs = 60_000,
		) {
			if (active) throw new Error("Wait for the previous selection command to finish");
			const pending = execute(session, build, signal, timeoutMs);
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

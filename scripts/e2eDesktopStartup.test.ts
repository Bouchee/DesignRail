import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reapProcess } from "@thinkrail/artifact-tests";
import { startDesktopHost } from "../e2e/desktopStartup";

const stayAlive = "setTimeout(() => {}, 30_000);";
let dir: string;
let ready: string;
let warning: ReturnType<typeof spyOn<typeof console, "warn">>;
const launched: Bun.Subprocess[] = [];

beforeEach(() => {
	warning = spyOn(console, "warn").mockImplementation(() => {});
	dir = mkdtempSync(join(tmpdir(), "designrail-desktop-startup-"));
	ready = join(dir, "desktop.ready.json");
});

afterEach(async () => {
	warning.mockRestore();
	for (const proc of launched.splice(0))
		if (proc.exitCode === null && proc.signalCode === null) await reapProcess(proc);
	rmSync(dir, { recursive: true, force: true });
});

function launch(source: string) {
	const proc = Bun.spawn([process.execPath, "-e", source], { stdout: "ignore", stderr: "ignore" });
	launched.push(proc);
	return proc;
}

test("a live desktop that misses readiness is reaped with its child before relaunch", async () => {
	const childPidFile = join(dir, "child.pid");
	writeFileSync(ready, JSON.stringify({ origin: "stale", mode: "host" }));
	const started = await startDesktopHost(
		() => {
			if (launched.length === 0) {
				return launch(`const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(stayAlive)}]);
				require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid)); ${stayAlive}`);
			}
			expect(launched[0]?.exitCode ?? launched[0]?.signalCode).toBeTruthy();
			const childPid = Number(readFileSync(childPidFile, "utf8"));
			expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
			expect(() => process.kill(childPid, 0)).toThrow();
			const proc = launch(stayAlive);
			writeFileSync(ready, JSON.stringify({ origin: "http://127.0.0.1:9183", mode: "host" }));
			return proc;
		},
		ready,
		1_000,
	);
	expect(launched).toHaveLength(2);
	expect(warning).toHaveBeenCalledOnce();
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("timed out on attempt 1"));
	expect(launched[1]).toBe(started.desktop);
	expect(started.origin).toBe("http://127.0.0.1:9183");
});

test("a second desktop readiness timeout reaps the launcher and fails", async () => {
	await expect(startDesktopHost(() => launch(stayAlive), ready, 100)).rejects.toThrow(
		"desktop host ready",
	);
	expect(launched).toHaveLength(2);
	expect(warning).toHaveBeenCalledTimes(2);
	expect(warning).toHaveBeenLastCalledWith(expect.stringContaining("timed out on attempt 2"));
	expect(launched.every((proc) => proc.exitCode !== null || proc.signalCode !== null)).toBe(true);
});

test("an exited launcher or a ready-file read failure ends the first attempt", async () => {
	await expect(startDesktopHost(() => launch("process.exit(7)"), ready)).rejects.toThrow(
		"exited before ready with 7",
	);
	expect(launched).toHaveLength(1);
	await expect(
		startDesktopHost(() => {
			mkdirSync(ready);
			return launch(stayAlive);
		}, ready),
	).rejects.toThrow("is unreadable");
	expect(launched).toHaveLength(2);
	expect(warning).not.toHaveBeenCalled();
	expect(launched.every((proc) => proc.exitCode !== null || proc.signalCode !== null)).toBe(true);
});

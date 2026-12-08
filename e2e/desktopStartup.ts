import { rmSync } from "node:fs";
import { reapProcess, waitForDocument } from "@thinkrail/artifact-tests";

function hostOrigin(document: unknown): string | undefined {
	if (typeof document !== "object" || document === null) return undefined;
	const { origin, mode } = document as { origin?: unknown; mode?: unknown };
	return typeof origin === "string" && mode === "host" ? origin : undefined;
}

function displayStatus(): string {
	if (process.platform !== "linux") return "no X display in use";
	try {
		const result = Bun.spawnSync(["xdpyinfo"], {
			timeout: 5_000,
			stdout: "ignore",
			stderr: "ignore",
		});
		return result.success ? "the X display answers" : "the X display does not answer";
	} catch {
		return "xdpyinfo is unavailable";
	}
}

export async function startDesktopHost(
	launch: () => Bun.Subprocess,
	readyFile: string,
	timeoutMs = 30_000,
): Promise<{ desktop: Bun.Subprocess; origin: string }> {
	for (let attempt = 1; ; attempt++) {
		rmSync(readyFile, { force: true });
		const desktop = launch();
		try {
			const origin = await waitForDocument(readyFile, hostOrigin, {
				timeoutMs,
				what: "desktop host ready",
				exited: desktop.exited,
				exitError: (code) => new Error(`desktop host exited before ready with ${code}`),
			});
			return { desktop, origin };
		} catch (error) {
			if (desktop.exitCode !== null || desktop.signalCode !== null) throw error;
			const timedOut =
				error instanceof Error &&
				error.cause instanceof DOMException &&
				error.cause.name === "TimeoutError";
			if (timedOut)
				console.warn(
					`::warning::desktop host readiness timed out on attempt ${attempt} (${displayStatus()})`,
				);
			await reapProcess(desktop);
			if (attempt === 2 || !timedOut) throw error;
		}
	}
}

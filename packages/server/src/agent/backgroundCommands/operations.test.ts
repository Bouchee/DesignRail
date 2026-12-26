import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")(
	"a background command and its descendants die when the host is killed outright",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "designrail-command-orphan-"));
		const effect = join(directory, "effect");
		try {
			const host = Bun.spawn(
				[
					process.execPath,
					"-e",
					`const { createShellOperations } = await import(${JSON.stringify(`${import.meta.dir}/operations.ts`)});
					await createShellOperations({}).exec(${JSON.stringify(`(echo started; sleep 1; touch '${effect}') & sleep 30`)}, ${JSON.stringify(directory)}, { onData: data => process.stdout.write(data) });`,
				],
				{ stdout: "pipe", stderr: "inherit" },
			);
			const ack = await host.stdout.getReader().read();
			host.kill("SIGKILL");
			await host.exited;
			expect(new TextDecoder().decode(ack.value).trim()).toBe("started");
			await Bun.sleep(2_000);
			expect(existsSync(effect)).toBe(false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	15_000,
);

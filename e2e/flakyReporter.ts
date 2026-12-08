import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FullConfig, Reporter, Suite } from "@playwright/test/reporter";

export default class FlakyMarkerReporter implements Reporter {
	private folder: string | undefined;
	private suite?: Suite;

	constructor({ outputFolder }: { outputFolder?: string } = {}) {
		this.folder = outputFolder;
	}

	onBegin(config: FullConfig, suite: Suite): void {
		this.suite = suite;
		if (this.folder && config.configFile) {
			this.folder = resolve(dirname(config.configFile), this.folder);
		}
	}

	onEnd(): void {
		const titles =
			this.suite
				?.allTests()
				.filter((test) => test.outcome() === "flaky")
				.map((test) => test.titlePath().filter(Boolean).join(" › "))
				.sort() ?? [];
		const folder = this.folder ?? "playwright-report";
		const marker = join(folder, "FLAKY.txt");
		if (titles.length === 0) {
			rmSync(marker, { force: true });
			return;
		}
		mkdirSync(folder, { recursive: true });
		writeFileSync(marker, `${titles.join("\n")}\n`);
	}

	printsToStdio(): boolean {
		return false;
	}
}

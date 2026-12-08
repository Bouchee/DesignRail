import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FullConfig, Suite, TestCase } from "@playwright/test/reporter";
import FlakyMarkerReporter from "../e2e/flakyReporter";

test("the report lists retry-only passes and a clean rerun clears the marker", () => {
	const root = mkdtempSync(join(tmpdir(), "raildesign-flaky-report-"));
	const file = join(root, "report", "FLAKY.txt");
	const config = { configFile: join(root, "e2e", "playwright.config.ts") } as FullConfig;
	const run = (outcomes: ReturnType<TestCase["outcome"]>[]) => {
		const suite = {
			allTests: () =>
				outcomes.map((outcome, index) => ({
					outcome: () => outcome,
					titlePath: () => ["", "chromium", `case ${index}`],
				})),
		} as Suite;
		const reporter = new FlakyMarkerReporter({ outputFolder: "../report" });
		reporter.onBegin(config, suite);
		reporter.onEnd();
	};
	try {
		run(["expected", "flaky", "unexpected", "skipped"]);
		expect(readFileSync(file, "utf8")).toBe("chromium › case 1\n");
		run(["expected"]);
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

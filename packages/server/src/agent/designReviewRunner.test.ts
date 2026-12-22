import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDesignReview } from "./designReviewRunner";

test("rejects an SDK entry linked outside the trusted installation", async () => {
	const root = mkdtempSync(join(tmpdir(), "review-distribution-"));
	try {
		const dist = join(root, "distribution");
		mkdirSync(join(dist, "design-review"), { recursive: true });
		const outside = join(root, "untrusted.mjs");
		writeFileSync(outside, "throw new Error('unexpected import')");
		symlinkSync(outside, join(dist, "design-review", "agents-sdk.mjs"));
		await expect(
			runDesignReview(dist, {
				model: "unused",
				modelSettings: {},
				signal: new AbortController().signal,
				publicTask: "Review the submitted scheme.",
				report: "Draft",
				evidence: [],
			}),
		).rejects.toThrow("Invalid installed design review distribution");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("review distribution rejects stale catalogs before import", async () => {
	const { reviewRoot } = await import("./workflowInstallation");
	const root = realpathSync(mkdtempSync(join(tmpdir(), "review-layout-")));
	try {
		mkdirSync(join(root, "design-review"));
		mkdirSync(join(root, "distribution"));
		for (const name of ["agents-sdk.mjs", "core.mjs", "review.mjs", "review-prompt.txt"])
			writeFileSync(join(root, "design-review", name), "");
		const manifest = join(root, "distribution", "active-skills.json");
		writeFileSync(manifest, JSON.stringify({ catalog_version: "2.4.0", skills: [] }));
		expect(() => reviewRoot(root)).toThrow("Invalid installed design review distribution");
		writeFileSync(manifest, JSON.stringify({ catalog_version: "2.6.0", skills: [] }));
		expect(reviewRoot(root)).toBe(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

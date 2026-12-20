import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeDesignResult } from "./designMcp";
import { parseWithExactNumbers } from "./schemeTools";
import { admissionContextFor } from "./skillAdmission";
import { createWorkflowHost } from "./workflowHost";

test("engineering results require complete and consistent text and structured data", () => {
	const text =
		'{"ok":true,"outcome_kind":"ok","catalog_version":"2.2.0","available":[],"missing":[],"sample":[9007199254740993,15.0]}';
	const result = {
		content: [{ type: "text", text }],
		structuredContent: JSON.parse(text),
		isError: false,
	};
	const { raw } = decodeDesignResult("design_capabilities", result);
	expect(JSON.stringify(parseWithExactNumbers(raw))).toBe(text);
	for (const change of [
		{ content: [] },
		{ content: [{ type: "text", text: "测".repeat(700000) }] },
		{ structuredContent: undefined },
		{ isError: true },
		{ content: [{ type: "text", text: text.slice(0, -1) }] },
		{ structuredContent: { ...result.structuredContent, ok: false } },
		{ structuredContentTruncated: true },
	]) {
		expect(() => decodeDesignResult("design_capabilities", { ...result, ...change })).toThrow();
	}
	expect(() => decodeDesignResult("scheme_draft_contract", result)).toThrow();
});

const data = process.env.DESIGN_MCP_TEST_DATA;
test.skipIf(!data)(
	"trusted project reads the installed design bundle in one turn and rejects stale grants",
	async () => {
		const old = process.env.THINKRAIL_DATA_DIR;
		const cwd = mkdtempSync(join(tmpdir(), "design-mcp-test-"));
		if (!data) throw new Error("missing test installation");
		process.env.THINKRAIL_DATA_DIR = data;
		const controller = new AbortController();
		const grant = {
			cwd,
			workspaceId: "project",
			signal: controller.signal,
			assertActive() {
				controller.signal.throwIfAborted();
			},
		};
		let trusted = false;
		const skills = {
			...grant,
			admission: () => ({ ...admissionContextFor(undefined), trusted, resourceTrusted: trusted }),
		};
		const host = createWorkflowHost(grant, skills, true);
		try {
			await expect(host.readDesign("design_capabilities")).rejects.toThrow("not trusted");
			trusted = true;
			const caps = await host.readDesign("design_capabilities");
			expect(caps.data.available).toContain("scheme_draft_contract");
			const draft = await host.readDesign("scheme_draft_contract");
			expect(draft.data.rules).toHaveLength(3);
			expect(readdirSync(cwd)).toEqual([]);
			const disabled = createWorkflowHost(grant, skills);
			await expect(disabled.readDesign("design_capabilities")).rejects.toThrow("unavailable");
			const abort = new AbortController();
			abort.abort();
			await expect(host.readDesign("design_capabilities", abort.signal)).rejects.toThrow();
			trusted = false;
			await expect(host.readDesign("design_capabilities")).rejects.toThrow("not trusted");
			controller.abort();
			await expect(host.readDesign("design_capabilities")).rejects.toThrow();
		} finally {
			await host.closeDesign();
			await host.closeDesign();
			if (old === undefined) delete process.env.THINKRAIL_DATA_DIR;
			else process.env.THINKRAIL_DATA_DIR = old;
			rmSync(cwd, { recursive: true, force: true });
		}
	},
);

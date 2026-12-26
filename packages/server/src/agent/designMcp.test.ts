import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeDesignResult } from "./designMcp";
import { admissionContextFor } from "./skillAdmission";
import { createWorkflowHost } from "./workflowHost";
import { parseWithExactNumbers } from "./workflowJson";

test("engineering results require complete and consistent text and structured data", () => {
	const text =
		'{"ok":true,"outcome_kind":"ok","catalog_version":"2.8.0","available":[],"missing":[],"sample":[9007199254740993,15.0]}';
	const result = {
		content: [{ type: "text", text }],
		structuredContent: JSON.parse(text),
		isError: false,
	};
	const { raw } = decodeDesignResult("design_capabilities", result);
	expect(JSON.stringify(parseWithExactNumbers(raw))).toBe(text);
	for (const version of ["2.7.0", "3.0.0"]) {
		const other = text.replace("2.8.0", version);
		expect(() =>
			decodeDesignResult("design_capabilities", {
				content: [{ type: "text", text: other }],
				structuredContent: JSON.parse(other),
				isError: false,
			}),
		).toThrow("Invalid engineering MCP contract");
	}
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
			for (const mode of ["exploratory", "formal"] as const) {
				const draft = await host.readDesign("scheme_draft_contract", undefined, mode);
				expect(draft.data.mode).toBe(mode);
				expect(draft.data.rules).not.toHaveLength(0);
			}
			await expect(
				host.perform(undefined, () =>
					host.requirements("requirements_prepare", {
						new_session: true,
						message_text: "测".repeat(350000),
					}),
				),
			).rejects.toThrow("1 MiB");
			await expect(
				host.perform(undefined, () =>
					host.exploration("scheme_preview", { input: { title: "测".repeat(350000) } }),
				),
			).rejects.toThrow("1 MiB");
			expect(() => host.scheme("scheme_status", {})).toThrow("authorized workflow");
			for (const name of [
				"scheme_status",
				"scheme_read_view",
				"scheme_start",
				"scheme_export",
			] as const) {
				const invalid = await host.perform(undefined, () => host.scheme(name, {}));
				expect(invalid.data.error).toEqual({ code: "invalid_arguments" });
			}
			const tasks = await host.perform(undefined, () => host.exploration("scheme_tasks", {}));
			expect(tasks.data.tasks).toEqual([]);
			expect(tasks.data.persistence_ready).toBe(true);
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

test("safe draft diagnostics expose only known paths and rules for requirements_apply", () => {
	const packet = (path: string, rule: string) => {
		const data = {
			ok: false,
			outcome_kind: "failed",
			error: { code: "invalid_arguments", path, rule, message: "/private/secret", value: "secret" },
		};
		return {
			isError: true,
			structuredContent: data,
			content: [{ type: "text", text: JSON.stringify(data) }],
		};
	};
	const path = "/draft/operations/0/definition/content_role";
	const generic = /^Engineering MCP request failed: invalid_arguments$/;
	for (const [field, rule] of [
		[path, "enum"],
		["/draft/operations/0/question_id", "required"],
		["/draft/unresolved_items/5/sources", "minItems"],
		["/draft/unresolved_items/0/sources", "required"],
	] as const) {
		const result = packet(field, rule);
		expect(() => decodeDesignResult("requirements_apply", result)).toThrow(field);
		expect(() => decodeDesignResult("requirements_prepare", result)).toThrow(generic);
		expect(decodeDesignResult("scheme_apply", result).data.error).toEqual({
			code: "invalid_arguments",
		});
	}
	for (const bad of [
		packet("/private/secret", "enum"),
		packet(`${path}\n`, "enum"),
		packet(path.replace("content_role", "secret"), "enum"),
		packet(path.replace("0", "1".repeat(500)), "enum"),
		packet(path, "secret"),
		packet(path, "minItems"),
		packet("/draft/unresolved_items/0/question_id", "required"),
		packet("/draft/operations/0/private", "required"),
	])
		expect(() => decodeDesignResult("requirements_apply", bad)).toThrow(generic);
});

test("requirements responses distinguish pending approval, committed failures and broken envelopes", () => {
	const packet = (data: Record<string, unknown>, isError = false) => ({
		isError,
		content: [{ type: "text", text: JSON.stringify(data) }],
		structuredContent: data,
	});
	const pending = {
		reason: "required_user",
		outcome_kind: "needs_user",
		session_id: "session-1234567890abcdef",
	};
	expect(decodeDesignResult("requirements_apply", packet(pending)).data).toEqual(pending);
	const failure = {
		ok: false,
		reason: "blocked",
		outcome_kind: "blocked",
		confirmation: "committed",
		delivery: { status: "failed" },
		error: "io_error",
	};
	expect(decodeDesignResult("requirements_decide", packet(failure, true)).data).toEqual(failure);
	for (const value of [
		packet(pending, true),
		packet({ ...pending, outcome_kind: "ok" }),
		packet(failure),
		packet({ ...failure, outcome_kind: "ok" }, true),
		packet(
			{
				ok: false,
				outcome_kind: "failed",
				error: { code: "invalid_arguments", message: "private" },
			},
			true,
		),
	]) {
		expect(() => decodeDesignResult("requirements_apply", value)).toThrow();
	}
});

const packet = (data: Record<string, unknown>) => ({
	structuredContent: data,
	content: [{ type: "text", text: JSON.stringify(data) }],
	isError: data.ok === false,
});

test("specialist errors report domain status without private diagnostics", () => {
	const issue = { code: "quantity_out_of_range", message: "/private/data/secret" };
	const invalid = decodeDesignResult(
		"pressure_vessel_design",
		packet({ ok: true, outcome_kind: "ok", report: { status: "invalid_input", issue } }),
	);
	expect(invalid.data).toEqual({
		report: { status: "invalid_input", issue: { code: issue.code } },
	});
	expect(invalid.raw).not.toContain(issue.message);
	expect(() =>
		decodeDesignResult(
			"catalog_query",
			packet({
				ok: false,
				outcome_kind: "failed",
				error: { code: "catalog_unavailable", message: issue.message },
			}),
		),
	).toThrow(/^Engineering MCP request failed: catalog_unavailable$/);
});

test("exploration distinguishes staged saves and bounds repair diagnostics", () => {
	const partial = { ok: true, outcome_kind: "ok", saved: false, missing: ["draft"] };
	expect(() => decodeDesignResult("scheme_save_direction", packet(partial))).toThrow();
	const staged = { ...partial, saved: true, staged: true };
	expect(decodeDesignResult("scheme_save_direction", packet(staged)).data).toEqual(staged);
	const diagnose = (extra: Record<string, unknown>) =>
		decodeDesignResult(
			"scheme_save_direction",
			packet({
				ok: false,
				outcome_kind: "failed",
				error: { code: "invalid_arguments", message: "private", ...extra },
			}),
		).data.error;
	const details = {
		fields: ["local_key"],
		current_task_version: 3,
		issues: [{ path: "/draft/candidates/0", rule: "required" }],
	};
	expect(diagnose(details)).toEqual({ code: "invalid_arguments", ...details });
	for (const bad of [
		{ fields: ["/private/file"] },
		{ current_task_version: -1 },
		{ issues: [{ path: "/draft/../private", rule: "enum" }] },
		{ issues: Array(6).fill(details.issues[0]) },
	]) {
		expect(diagnose(bad)).toEqual({ code: "invalid_arguments" });
	}

	for (const kind of ["blocked", "failed"]) {
		const result = decodeDesignResult(
			"scheme_save_direction",
			packet({
				ok: false,
				outcome_kind: kind,
				...(kind === "blocked" ? { reason: "blocked" } : {}),
				error: { code: "stale_preview", message: "private" },
				retry: ["private"],
			}),
		);
		expect(result.data.error).toEqual({ code: "stale_preview" });
		expect(JSON.stringify(result.data)).not.toContain("private");
	}
	for (const value of [
		{ ok: true, outcome_kind: "failed" },
		{ ok: false, outcome_kind: "ok" },
		{ ok: false, outcome_kind: "blocked", reason: "blocked", error: { code: "/private/file" } },
	]) {
		expect(() => decodeDesignResult("scheme_preview", packet(value))).toThrow();
	}
});

test("formal validation returns distinct service codes without draft values, paths or raw messages", () => {
	const decode = (
		message: string,
		name: "scheme_apply" | "scheme_save_direction" = "scheme_apply",
	) => {
		const data = {
			ok: false,
			reason: "blocked",
			outcome_kind: "blocked",
			error: { code: "invalid_design", message },
		};
		return decodeDesignResult(name, {
			content: [{ type: "text", text: JSON.stringify(data) }],
			structuredContent: data,
			isError: true,
		});
	};
	const issue = { code: "MISSING_REFERENCE", message: "private-value", path: "/private/file" };
	const result = decode(
		JSON.stringify([
			issue,
			issue,
			{ ...issue, code: "UNKNOWN_UNIT" },
			{ ...issue, code: "bad /private" },
		]),
	);
	expect(result.data.error).toEqual({
		code: "invalid_design",
		issues: ["MISSING_REFERENCE", "UNKNOWN_UNIT"],
	});
	expect(result.raw).not.toContain("private");
	const save = decode(
		JSON.stringify([issue, { ...issue, path: "/candidates/0/Secret-Value/key_parameters" }]),
		"scheme_save_direction",
	);
	expect(save.data.error).toEqual({
		code: "invalid_design",
		issues: ["MISSING_REFERENCE", "MISSING_REFERENCE /candidates/0/*/key_parameters"],
	});
	expect(save.raw).not.toContain("Secret");
	expect(save.raw).not.toContain("private");
	for (const message of ["invalid input", "{}", "[null]", "[{", "[]"])
		expect(decode(message).data.error).toEqual({ code: "invalid_design" });
});

test("formal scheme results keep precise values and expose only verified repair identifiers", () => {
	const packet = (text: string, isError = false) => ({
		content: [{ type: "text", text }],
		structuredContent: JSON.parse(text),
		isError,
	});
	const pending =
		'{"ok":true,"reason":"required_user","outcome_kind":"needs_user","sample":[9007199254740993,15.0]}';
	expect(
		JSON.stringify(parseWithExactNumbers(decodeDesignResult("scheme_apply", packet(pending)).raw)),
	).toBe(pending);
	const blocked = (message: string) =>
		packet(
			JSON.stringify({
				ok: false,
				reason: "blocked",
				outcome_kind: "blocked",
				error: { code: "fact_value_mismatch", message, diagnostics: "private" },
			}),
			true,
		);
	expect(decodeDesignResult("scheme_apply", blocked("span")).data.error).toEqual({
		code: "fact_value_mismatch",
		message: "span",
	});
	expect(decodeDesignResult("scheme_apply", blocked("/private/input")).raw).not.toContain(
		"private",
	);
	expect(
		decodeDesignResult(
			"scheme_export",
			packet(
				'{"ok":false,"outcome_kind":"failed","error":{"code":"destination_exists","message":"private"}}',
				true,
			),
		).data.error,
	).toEqual({ code: "destination_exists" });
	expect(() => decodeDesignResult("scheme_status", packet('{"outcome_kind":"ok"}'))).toThrow();
	expect(() =>
		decodeDesignResult("scheme_apply", packet(pending.replace("needs_user", "ok"))),
	).toThrow();
});

test("selection admits frozen decisions and redacts failures from the private sandbox", () => {
	const shown = { ok: true, reason: "required_user", outcome_kind: "needs_user" };
	expect(decodeDesignResult("selection_status", packet(shown)).data).toEqual(shown);
	expect(() =>
		decodeDesignResult("selection_decide", packet({ ...shown, outcome_kind: "ok" })),
	).toThrow();
	const failure = {
		ok: false,
		outcome_kind: "failed",
		error: { code: "selection_input_mismatch", message: "private" },
	};
	expect(decodeDesignResult("selection_start", packet(failure)).data).toEqual({
		...failure,
		error: { code: "selection_input_mismatch" },
	});
});

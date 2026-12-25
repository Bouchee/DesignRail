import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { runMcpSession } from "./supervisor.js";
import {
	checkCapabilitiesVersion,
	SESSION_ID_RE,
	TASK_ID_RE,
	validateGuardedWrite,
} from "./validation.js";

const fail = (code) => ({ ok: false, code });
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;

// Each decision gets a fresh supervised call. Never leave a service running while waiting for a person.
export async function proposeDirections({
	projectPath,
	prompt,
	title,
	taskId: existingId,
	version: expectedVersion,
	known_conditions = [],
	assumptions = [],
	open_items = [],
	directions,
	signal,
	inScope,
	confirmPreview,
	chooseDirection,
}) {
	if (
		!nonempty(prompt) ||
		!nonempty(title) ||
		!Array.isArray(directions) ||
		!directions.length ||
		!directions.every((row) => nonempty(row?.title) && nonempty(row?.mechanism))
	)
		return fail("invalid_proposal");
	const existing = existingId !== undefined || expectedVersion !== undefined;
	if (
		existing &&
		(!TASK_ID_RE.test(existingId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
	)
		return fail("invalid_task");
	const root = realpathSync(projectPath);
	const initial = statSync(root);
	const input = structuredClone({
		prompt,
		title,
		known_conditions,
		assumptions,
		open_items,
		directions: directions.map(
			({
				title,
				mechanism,
				prerequisites = [],
				tradeoffs = [],
				limitations = [],
				change_conditions = [],
				missing_calculations = [],
			}) => ({
				title,
				mechanism,
				prerequisites,
				tradeoffs,
				limitations,
				change_conditions,
				missing_calculations,
			}),
		),
	});
	const target = existing
		? { design_task_id: existingId, expected_task_version: expectedVersion }
		: {};
	async function write(operation, args) {
		signal.throwIfAborted();
		const current = statSync(root);
		if (
			realpathSync(projectPath) !== root ||
			initial.dev !== current.dev ||
			initial.ino !== current.ino
		)
			return fail("project_changed");
		const { value } = await runMcpSession({ projectPath: root, signal }, async ({ callTool }) => {
			const caps = await callTool("design_capabilities");
			const gate = checkCapabilitiesVersion(caps.structuredContent);
			if (caps.isError || !gate.compatible) return fail(gate.reason ?? "capabilities_failed");
			const tasks = await callTool("scheme_tasks");
			if (
				tasks.isError ||
				tasks.structuredContent?.ok !== true ||
				tasks.structuredContent.persistence_ready !== true
			)
				return fail("persistence_unavailable");
			if (!inScope()) return fail("session_changed");
			const result = await callTool(operation, args);
			const body = result.structuredContent;
			if (result.isError || body?.ok !== true)
				return fail(body?.error?.code ?? body?.code ?? "operation_failed");
			return body;
		});
		return value;
	}
	signal.throwIfAborted();
	if ((await confirmPreview(structuredClone({ projectPath: root, ...target, ...input }))) !== true)
		return fail("preview_declined");
	const created = await write("scheme_preview", { input, ...target });
	if (!created.ok) return created;
	const { design_task_id: taskId, version, preview_digest: digest, preview } = created;
	if (
		!TASK_ID_RE.test(taskId) ||
		(existing && (taskId !== existingId || version !== expectedVersion + 1)) ||
		preview?.title !== input.title ||
		!["known_conditions", "assumptions", "open_items"].every(
			(key) =>
				Array.isArray(preview[key]) &&
				isDeepStrictEqual(
					preview[key].map(({ item_id, assumption_id, ...content }) => content),
					input[key],
				),
		) ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		typeof digest !== "string" ||
		!/^sha256:[0-9a-f]{64}$/.test(digest) ||
		preview?.preview_digest !== digest ||
		preview.design_task_id !== taskId ||
		!nonempty(preview.rendered_summary) ||
		preview.directions?.length !== input.directions.length ||
		!preview.directions.every(
			(row, i) =>
				row.order === i + 1 &&
				nonempty(row.direction_id) &&
				Object.entries(input.directions[i]).every(([key, value]) =>
					isDeepStrictEqual(row[key], value),
				),
		)
	)
		return fail("invalid_preview");
	signal.throwIfAborted();
	const index = await chooseDirection({
		projectPath: root,
		taskId,
		version,
		digest,
		summary: preview.rendered_summary,
		directions: preview.directions,
	});
	if (index === null)
		return { ok: true, code: "preview_only", taskId, version, previewDigest: digest };
	const gate = validateGuardedWrite({
		operation: "scheme_save_direction",
		explicitApproval: Number.isInteger(index),
		previewDigest: digest.slice(7),
		expectedTaskVersion: version,
		selectIndex: index,
	});
	if (!gate.ok || index > preview.directions.length) return fail("invalid_selection");
	const row = preview.directions[index - 1];
	const saved = await write("scheme_save_direction", {
		design_task_id: taskId,
		preview_digest: digest,
		expected_task_version: version,
		select_index: index,
		direction_id: row.direction_id,
		message_text: `暂存第 ${index} 项`,
	});
	if (!saved.ok) return { ...saved, taskId };
	const receipt = saved.staged_directions?.find((v) => v.direction_id === row.direction_id);
	const sessionId = saved.workflows?.generation?.session_id;
	if (
		saved.design_task_id !== taskId ||
		saved.saved !== true ||
		saved.staged !== true ||
		!SESSION_ID_RE.test(sessionId) ||
		receipt?.preview_digest !== digest ||
		receipt.select_index !== index ||
		receipt.staged_digest !== saved.staged_digest ||
		!nonempty(saved.staged_digest) ||
		!Number.isSafeInteger(saved.version) ||
		saved.version <= version
	)
		return { ...fail("unverified_save"), taskId };
	return {
		ok: true,
		code: "staged",
		taskId,
		version: saved.version,
		sessionId,
		previewDigest: digest,
		stagedDigest: saved.staged_digest,
		selected: { index, directionId: row.direction_id, title: row.title, mechanism: row.mechanism },
	};
}

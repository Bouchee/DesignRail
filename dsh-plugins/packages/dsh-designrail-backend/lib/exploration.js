import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pendingBinding, requirementSummary, runChange } from "./changes.js";
import { runMcpSession } from "./supervisor.js";
import { checkCapabilitiesVersion, TASK_ID_RE, validationIssues } from "./validation.js";
import { readViewPages } from "./workflow.js";

const fail = (code) => ({ ok: false, code });
const labels = {
	save: "补全并保存暂存方向",
	retire: "撤销当前预览的全部暂存方向",
	prepare: "记录本轮需求原文并关联任务",
	apply: "录入待确认需求",
	revise: "修订探索方案",
};

function stagedSummary(task) {
	if (task.workflows?.generation?.mode !== "exploratory") return [];
	return (
		task.staged_directions?.map(
			({ select_index, direction_id, title, mechanism, preview_digest, staged_digest }) => ({
				select_index,
				direction_id,
				title,
				mechanism,
				preview_digest,
				staged_digest,
			}),
		) ?? []
	);
}

async function requirements(call, sessionId, detail) {
	if (sessionId) {
		const response = await call("requirements_status", {
			session_id: sessionId,
		});
		const status = response.structuredContent;
		if (response.isError || !status?.ok || status.session_id !== sessionId)
			return "requirements_status_failed";
		const ref = status.presentation_ref;
		if (ref) {
			const view = await readViewPages(call, "requirements", {
				sessionId,
				path: ref.path,
				sha256: ref.sha256,
			});
			if (!view.ok) return "requirements_read_failed";
			Object.assign(detail, requirementSummary(JSON.parse(view.text)));
		}
	}
}

export async function explore(
	{ action, taskId, version, payload, directionId },
	{ projectPath, signal, inScope, prompt, choose, session: dshSession },
) {
	const root = realpathSync(projectPath);
	const before = statSync(root);
	const active = () => {
		signal.throwIfAborted();
		const now = statSync(root);
		return (
			inScope() &&
			realpathSync(projectPath) === root &&
			now.dev === before.dev &&
			now.ino === before.ino
		);
	};
	let input;
	if (payload !== undefined) {
		try {
			input = JSON.parse(payload);
		} catch {
			return fail("invalid_json");
		}
		if (!input || typeof input !== "object" || Array.isArray(input)) return fail("invalid_payload");
	}
	if (
		action !== "inspect" &&
		(!TASK_ID_RE.test(taskId) || !Number.isSafeInteger(version) || version < 1)
	)
		return fail("invalid_task");
	if (directionId !== undefined && (action !== "save" || typeof directionId !== "string"))
		return fail("invalid_direction");
	if (
		action === "save" &&
		input &&
		!Object.hasOwn(input, "candidates") &&
		Object.keys(input).length
	)
		input.candidates = [{}];
	if (action === "save" && (!Array.isArray(input?.candidates) || input.candidates.length !== 1))
		return fail("one_candidate_required");
	if (["apply", "revise"].includes(action) && !input) return fail("missing_payload");
	if (!["save", "apply", "revise", "impact"].includes(action) && input)
		return fail("unexpected_payload");
	const options = { projectPath: root, signal };
	async function session(fn) {
		const { value } = await runMcpSession(options, async ({ callTool }) => {
			const caps = await callTool("design_capabilities");
			if (caps.isError || !checkCapabilitiesVersion(caps.structuredContent).compatible)
				return fail("capabilities_failed");
			if (!active()) return fail("session_changed");
			return fn(callTool);
		});
		return value;
	}
	const saveArgs = (direction, binding) => ({
		continuation_digest: binding.continuation_digest,
		design_task_id: taskId,
		expected_task_version: version,
		preview_digest: direction.preview_digest,
		select_index: direction.select_index,
		direction_id: direction.direction_id,
		message_text: prompt,
		draft: input,
	});
	const info = await session(async (call) => {
		const review = taskId !== undefined;
		const list = await call(
			"scheme_tasks",
			review ? { design_task_id: taskId, include_history: action === "inspect" } : {},
		);
		const body = list.structuredContent;
		if (list.isError || !body?.ok || !Array.isArray(body.tasks)) return fail("tasks_unavailable");
		const tasks = body.tasks.map((t) => ({
			taskId: t.design_task_id,
			title: t.title,
			version: t.version,
			revision: t.workflows?.generation?.revision,
			...(review
				? {
						preview_summary: t.preview_summary,
						preview_digest: t.preview_digest,
						preview_status: t.preview_status,
						current_basis: t.current_basis,
					}
				: {}),
		}));
		const task = body.tasks.find((t) => t.design_task_id === taskId);
		const workflows = task?.workflows;
		const generation = workflows?.generation;
		if (task?.error || (task?.preview_digest && !Array.isArray(task.staged_directions)))
			return fail("task_unavailable");
		if (action === "inspect") {
			if (taskId !== undefined && !tasks.some((t) => t.taskId === taskId))
				return fail("unknown_task");
			const detail = {};
			if (generation?.mode === "exploratory") {
				detail.staged = task.staged_directions ?? [];
				if (generation.design_ref) {
					const view = await readViewPages(call, "scheme", {
						sessionId: generation.session_id,
						path: generation.design_ref.path,
						sha256: generation.design_ref.sha256,
					});
					if (!view.ok) return fail("generation_read_failed");
					detail.design = JSON.parse(view.text);
				}
			}
			if (task) {
				detail.preview_input = task.preview_input;
				detail.preview_history = task.preview_history;
				detail.decision = task.decision;
				detail.retired_directions = task.retired_directions;
				detail.user_inputs = task.user_inputs;
				for (const entry of detail.staged ?? []) {
					const link = task.direction_bases?.[entry.direction_id];
					if (!link || link.staged_digest !== entry.staged_digest || !entry.draft)
						return fail("stale_preview");
					entry.basis = link.basis;
					entry.basis_changed = link.changed;
				}
			}
			const issue = await requirements(call, workflows?.requirements?.session_id, detail);
			if (issue) return fail(issue);
			const contract = await call("scheme_draft_contract", {
				mode: "exploratory",
			});
			if (contract.isError || !contract.structuredContent?.ok) return fail("contract_unavailable");
			return {
				ok: true,
				action,
				tasks,
				...detail,
				contract: contract.structuredContent,
			};
		}
		const row = tasks.find((t) => t.taskId === taskId && t.version === version);
		if (!row) return fail("stale_task");
		if (task.pending_operation) return fail("operation_pending");
		if (action !== "impact" && body.persistence_ready !== true)
			return fail("persistence_unavailable");
		if (action === "prepare" || action === "apply") {
			const staged = stagedSummary(task);
			if (staged?.length) {
				if (
					!row.current_basis ||
					staged.some((d) => !task.direction_bases?.[d.direction_id]?.continuation_digest)
				)
					return fail("continuation_unavailable");
				row.staged = staged;
			}
		}
		if (action === "save" || action === "retire") {
			const staged = stagedSummary(task);
			if (!staged?.length) return fail("no_staged_direction");
			if (action === "retire") {
				if (
					!staged[0].preview_digest ||
					staged.some(
						(s) =>
							!s.direction_id || !s.staged_digest || s.preview_digest !== staged[0].preview_digest,
					)
				)
					return fail("stale_preview");
				return { ok: true, row: { ...row, staged } };
			}
			if (directionId === undefined && staged.length !== 1) return fail("direction_required");
			row.direction =
				directionId === undefined ? staged[0] : staged.find((d) => d.direction_id === directionId);
			if (!row.direction) return fail("unknown_direction");
			row.binding = task.direction_bases?.[row.direction.direction_id];
			if (
				!row.binding?.continuation_digest ||
				row.binding.staged_digest !== row.direction.staged_digest
			)
				return fail("stale_preview");
			if (row.binding.changed) {
				const issue = await requirements(call, workflows?.requirements?.session_id, row);
				if (issue) return fail(issue);
			}
			const checked = await call("scheme_check_direction", saveArgs(row.direction, row.binding));
			const check = checked.structuredContent;
			if (checked.isError || !check?.ok)
				return {
					...fail(check?.error?.code ?? "check_failed"),
					...validationIssues(check?.error),
				};
			if (
				check.design_task_id !== taskId ||
				check.version !== version ||
				check.preview_digest !== row.direction.preview_digest ||
				check.direction_id !== row.direction.direction_id ||
				typeof check.partial !== "boolean" ||
				!Array.isArray(check.missing)
			)
				return fail("invalid_check");
			const prior = task.staged_directions.find(
				(d) => d.direction_id === row.direction.direction_id,
			);
			const { name, operating_principle } = {
				...prior.draft.candidates[0],
				...input.candidates[0],
			};
			row.candidate = { name, operating_principle };
			if (check.unchanged === true) {
				if (
					!check.partial ||
					!check.staged_digest ||
					check.staged_digest !== row.direction.staged_digest
				)
					return fail("invalid_check");
				return {
					ok: true,
					action,
					code: "staged",
					taskId,
					version,
					directionId: check.direction_id,
					stagedDigest: check.staged_digest,
					missing: check.missing,
					title: name,
					unchanged: true,
				};
			}
			row.partial = check.partial;
			row.missing = check.missing;
		}
		const recovery =
			action === "prepare" && !workflows?.requirements && dshSession
				? pendingBinding(await dshSession.readEvents(), taskId, body.project_identity?.project_id)
				: undefined;
		if (recovery)
			row.pending_binding = {
				sessionId: recovery.sessionId,
				segments: recovery.context.segments,
			};
		return { ok: true, row, recovery };
	});
	if (!info.ok || action === "inspect" || info.unchanged) return info;
	if (action !== "impact") {
		if (!Object.hasOwn(labels, action)) return fail("invalid_action");
		const label = info.recovery
			? "仅补关联上次已记录的需求原文"
			: action === "save" && info.row.partial
				? "暂存本次修改"
				: labels[action];
		const detail = JSON.stringify({ project: root, ...info.row, prompt, input }, null, 2);
		const question = info.row.binding?.changed
			? `需求依据已变化。是否按显示的新条件继续这一方向并${label}？原预览保留，其他方向不变。`
			: `${label}？`;
		if (
			(await choose("exploration", `${question}仅限探索，不作正式确认。`, detail, [
				"取消",
				label,
			])) !== 1
		)
			return fail("change_declined");
	}
	if (!active()) return fail("session_changed");
	if (action !== "save" && action !== "retire") {
		const result = await runChange({
			...options,
			inScope: active,
			taskId,
			version,
			action,
			message: prompt,
			draft: input,
			revision: input,
			hypothesis: input,
			recovery: info.recovery,
			expectedBasis: info.row.current_basis,
		});
		return { ...result, action };
	}
	return session(async (call) => {
		const snapshot = await call("scheme_tasks", { design_task_id: taskId });
		const current = snapshot.structuredContent?.tasks?.find((t) => t.design_task_id === taskId);
		if (snapshot.isError || !snapshot.structuredContent?.ok || current?.version !== version)
			return fail("stale_task");
		const staged = stagedSummary(current);
		if (!active()) return fail("session_changed");
		if (action === "retire") {
			if (!isDeepStrictEqual(staged, info.row.staged)) return fail("stale_preview");
			const digest = staged[0].preview_digest;
			const response = await call("scheme_reject_decision", {
				design_task_id: taskId,
				preview_digest: digest,
				expected_task_version: version,
				message_text: prompt,
			});
			const r = response.structuredContent;
			if (response.isError || !r?.ok) return fail(r?.error?.code ?? "retire_failed");
			if (
				r.design_task_id !== taskId ||
				r.preview_digest !== digest ||
				r.version !== version + 1 ||
				r.preview_decision?.status !== "rejected" ||
				!r.preview_decision.retired_drafts_ref ||
				r.staged_directions?.length !== 0
			)
				return fail("unverified_retirement");
			return {
				ok: true,
				action,
				code: "retired",
				taskId,
				version: r.version,
				retired: staged.map((d) => d.direction_id),
			};
		}
		const row = info.row.direction;
		if (!staged?.some((s) => isDeepStrictEqual(s, row))) return fail("stale_preview");
		if (!isDeepStrictEqual(current.direction_bases?.[row.direction_id], info.row.binding))
			return fail("stale_preview_source");
		const reply = await call("scheme_save_direction", saveArgs(row, info.row.binding));
		const data = reply.structuredContent;
		if (reply.isError || !data?.ok)
			return {
				...fail(data?.error?.code ?? "save_failed"),
				...validationIssues(data?.error),
			};
		if (data.staged) {
			const part = data.staged_directions?.find((d) => d.direction_id === row.direction_id);
			if (
				!info.row.partial ||
				data.saved !== true ||
				data.design_task_id !== taskId ||
				!Number.isSafeInteger(data.version) ||
				data.version < version ||
				!part?.staged_digest ||
				part.staged_digest !== data.staged_digest ||
				part.preview_digest !== row.preview_digest ||
				part.select_index !== row.select_index ||
				part.title !== row.title ||
				part.mechanism !== row.mechanism ||
				!isDeepStrictEqual(part.missing, info.row.missing) ||
				data.workflows?.generation?.session_id !== current.workflows.generation.session_id
			)
				return fail("unverified_save");
			return {
				ok: true,
				action,
				code: "staged",
				taskId,
				version: data.version,
				directionId: part.direction_id,
				stagedDigest: part.staged_digest,
				missing: part.missing,
				title: part.draft.candidates[0].name,
			};
		}
		const op = data.operation;
		const candidate = op?.candidate_refs?.find(
			(c) => c.concept_scheme_id === data.concept_scheme_id,
		);
		if (
			!data.saved ||
			data.design_task_id !== taskId ||
			!Number.isSafeInteger(data.version) ||
			data.version <= version ||
			op?.direction_id !== row.direction_id ||
			op.preview_digest !== row.preview_digest ||
			op.select_index !== row.select_index ||
			op.concept_scheme_id !== data.concept_scheme_id ||
			!candidate?.concept_scheme_id ||
			!Number.isSafeInteger(data.generation_revision) ||
			data.generation_revision < 1 ||
			data.workflows?.generation?.revision !== data.generation_revision ||
			data.workflows.generation.mode !== "exploratory" ||
			!op.scheme_set_ref ||
			!isDeepStrictEqual(op.scheme_set_ref, data.workflows.generation.design_ref) ||
			op.generation_session_id !== data.workflows.generation.session_id
		)
			return fail("unverified_save");
		const view = await readViewPages(call, "scheme", {
			sessionId: op.generation_session_id,
			path: op.scheme_set_ref.path,
			sha256: op.scheme_set_ref.sha256,
		});
		if (!view.ok) return fail("save_read_failed");
		const doc = JSON.parse(view.text);
		const saved = doc.schemes?.find((c) => c.concept_scheme_id === candidate.concept_scheme_id);
		if (
			doc.revision !== data.generation_revision ||
			!saved ||
			saved.revision !== candidate.revision ||
			saved.name !== info.row.candidate.name ||
			saved.operating_principle !== info.row.candidate.operating_principle
		)
			return fail("unverified_save");
		return {
			ok: true,
			action,
			code: "saved",
			taskId,
			version: data.version,
			candidateId: candidate.concept_scheme_id,
			revision: data.generation_revision,
			title: saved.name,
		};
	});
}

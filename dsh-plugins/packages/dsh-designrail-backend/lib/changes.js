import { runMcpSession } from "./supervisor.js";
import {
	checkCapabilitiesVersion,
	SESSION_ID_RE,
	TASK_ID_RE,
	validationIssues,
} from "./validation.js";
import { readViewPages } from "./workflow.js";

function questionSummary(questions) {
	return questions.map(({ question_id, question, target_requirement_ids, blocks_handoff }) => ({
		question_id,
		question,
		target_requirement_ids,
		blocks_handoff,
	}));
}

export function requirementSummary(presentation) {
	return {
		questions: questionSummary(presentation.questions),
		requirements: presentation.requirements.map(({ requirement_id, status, definition }) => ({
			requirement_id,
			status,
			statement: definition.statement,
		})),
	};
}

export async function runChange({
	projectPath,
	signal,
	inScope,
	action,
	taskId,
	version,
	message,
	draft,
	revision,
	hypothesis,
}) {
	const result = { ok: false, completed: [], taskId, version };
	const fail = (code) => ({ ...result, code });
	if (
		!TASK_ID_RE.test(taskId) ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		!["prepare", "apply", "impact", "revise"].includes(action)
	)
		return fail("invalid_change");
	if (
		(action === "prepare" || action === "revise") &&
		(typeof message !== "string" || !message.trim())
	)
		return fail("missing_message");
	const task = { design_task_id: taskId };
	try {
		const { value } = await runMcpSession({ projectPath, signal }, async ({ callTool }) => {
			const caps = await callTool("design_capabilities");
			if (caps.isError || !checkCapabilitiesVersion(caps.structuredContent).compatible)
				return fail("capabilities_failed");
			async function current() {
				const list = await callTool("scheme_tasks");
				const body = list.structuredContent;
				if (list.isError || body?.ok !== true || !Array.isArray(body.tasks)) return;
				if (action !== "impact" && body.persistence_ready !== true) return;
				return body.tasks.find((t) => t.design_task_id === taskId && t.version === result.version);
			}
			async function call(name, args) {
				if (!(await current())) {
					result.code = "stale_task";
					return;
				}
				signal.throwIfAborted();
				if (inScope() !== true) {
					result.code = "session_changed";
					return;
				}
				result.pending = name;
				const response = await callTool(name, args);
				const body = response.structuredContent;
				if (response.isError || !body || body.ok === false) {
					result.code = body?.error?.code ?? body?.reason ?? "operation_failed";
					Object.assign(
						result,
						validationIssues(
							body?.reason === "blocked" && Array.isArray(body.issues) ? body : body?.error,
						),
					);
					return;
				}
				delete result.pending;
				result.completed.push(name);
				return body;
			}
			const row = await current();
			if (!row) return fail("stale_task");
			const sid = row.workflows?.requirements?.session_id;
			if (action === "prepare") {
				const data = await call("requirements_prepare", {
					...(sid ? { session_id: sid } : { new_session: true }),
					message_text: message,
				});
				if (!data) return result;
				if (!SESSION_ID_RE.test(data.session_id) || (sid && sid !== data.session_id))
					return fail("invalid_session");
				result.sessionId = data.session_id;
				if (!sid) {
					const bound = await call("scheme_task_bind", {
						...task,
						requirements_session_id: data.session_id,
					});
					if (!bound) return result;
					if (
						bound.design_task_id !== taskId ||
						bound.workflows?.requirements?.session_id !== data.session_id ||
						bound.version !== version + 1
					)
						return fail("invalid_binding");
					result.version = bound.version;
				}
				if (!data.draft_template) return fail("missing_draft_context");
				const {
					draft_template,
					operation_example,
					segments,
					unprocessed_segment_ids,
					draft_contract,
					value_contract,
				} = data;
				result.context = {
					questions: questionSummary(data.questions),
					draft_template,
					operation_example,
					segments,
					unprocessed_segment_ids,
					draft_contract,
					value_contract,
				};
				return { ...result, ok: true };
			}
			if (action === "apply") {
				if (!SESSION_ID_RE.test(sid) || !draft?.context_id)
					return fail("invalid_requirements_context");
				result.sessionId = sid;
				const applied = await call("requirements_apply", { session_id: sid, draft });
				if (!applied) return result;
				if (
					applied.session_id !== sid ||
					!applied.presentation ||
					applied.reason !== "required_user"
				)
					return fail("invalid_presentation");
				result.presentationId = applied.presentation.presentation_id;
				Object.assign(result, requirementSummary(applied.presentation));
				// A staged direction has no scheme against which to evaluate this change.
				if (!row.workflows?.generation?.design_ref)
					return {
						...result,
						ok: true,
						impact: { available: false, reason: "missing_generation" },
					};
			}
			if (action === "revise") {
				const { candidate_id, expected_revision, revision_input } = revision ?? {};
				if (
					!candidate_id ||
					!Number.isSafeInteger(expected_revision) ||
					expected_revision < 1 ||
					!revision_input
				)
					return fail("invalid_revision");
				const updated = await call("scheme_revise_direction", {
					expected_task_version: version,
					...task,
					candidate_id,
					expected_revision,
					revision_input,
					message_text: message,
				});
				if (!updated) return result;
				const refs = updated.operation?.candidate_refs;
				if (
					updated.design_task_id !== taskId ||
					updated.saved !== true ||
					updated.concept_scheme_id !== candidate_id ||
					updated.operation?.kind !== "revise_direction" ||
					updated.operation.generation_session_id !== row.workflows?.generation?.session_id ||
					!updated.operation.scheme_set_ref ||
					!Number.isSafeInteger(updated.version) ||
					updated.version < version ||
					!refs?.some(
						(r) => r.concept_scheme_id === candidate_id && r.revision === expected_revision + 1,
					)
				)
					return fail("invalid_revision_receipt");
				result.version = updated.version;
				const view = await readViewPages(callTool, "scheme", {
					path: updated.operation.scheme_set_ref.path,
					sha256: updated.operation.scheme_set_ref.sha256,
					sessionId: updated.operation.generation_session_id,
				});
				if (!view.ok) return fail("revision_read_failed");
				const document = JSON.parse(view.text);
				const candidate = document.schemes?.find((c) => c.concept_scheme_id === candidate_id);
				if (
					document.revision !== updated.operation.generation_revision ||
					document.revision !== updated.generation_revision ||
					candidate?.revision !== expected_revision + 1
				)
					return fail("invalid_revision_receipt");
				result.revision = candidate.revision;
				result.recalculation = updated.recalculation;
			}
			const hypothetical = action === "impact" && hypothesis != null;
			const impact = await call("scheme_impact", {
				...task,
				...(hypothetical ? { input: hypothesis } : {}),
			});
			if (!impact) return result;
			if (
				impact.design_task_id !== taskId ||
				impact.hypothetical !== hypothetical ||
				!Array.isArray(impact.findings)
			)
				return fail("invalid_impact");
			result.impact = {
				hypothetical,
				confirmation: impact.confirmation,
				findings: impact.findings,
			};
			return { ...result, ok: true };
		});
		return value;
	} catch {
		return fail(signal?.aborted ? "cancelled" : "transport_failed");
	}
}

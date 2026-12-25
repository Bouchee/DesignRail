import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decisionTool, explorationTool, proposalTool } from "./engineering-profile.js";
import { redactText } from "./redact.js";
import { runMcpSession } from "./supervisor.js";
import { checkCapabilitiesVersion, SESSION_ID_RE, TASK_ID_RE } from "./validation.js";
import { readViewPages } from "./workflow.js";

const digest = (text) => createHash("sha256").update(text).digest("hex");
const engineering = new Set([proposalTool, decisionTool, explorationTool]);

function evidence(id, data) {
	const text = JSON.stringify(data, (_, v) => (typeof v === "string" ? redactText(v) : v));
	return { id, source: `${id}.json`, sha256: digest(text), text, required: true };
}

function publicText(parts) {
	if (!Array.isArray(parts) || parts.some((p) => p.type !== "text" || typeof p.text !== "string"))
		throw new Error("review_unsupported_content");
	const text = parts.map((p) => p.text).join("\n");
	if (redactText(text) !== text) throw new Error("review_sensitive_content");
	return text;
}

function extract(events) {
	const tasks = new Set(),
		sessions = new Set(),
		tools = [],
		messages = [];
	let report, turn, repair;
	for (const { type, data } of events) {
		if (type === "turn/start") {
			turn = { id: data.turn, users: [], calls: new Map(), results: [] };
			continue;
		}
		if (!turn) continue;
		if (type === "user/message" && data.source?.kind === "user") turn.users.push(data.content);
		if (type === "user/message" && data.source?.kind === "designrail-review") {
			if (turn.repair) throw new Error("review_not_ready");
			turn.repair = { attemptId: data.source.attemptId, messageId: data.id, turn: turn.id };
		}
		if (data.turn !== turn.id) continue;
		if (type === "assistant/message") turn.answer = data.message.content;
		if (type === "tool/call" && engineering.has(data.name)) turn.calls.set(data.callId, data);
		if (type === "tool/result" && turn.calls.has(data.message.toolCallId)) {
			const call = turn.calls.get(data.message.toolCallId);
			const record = { tool: call.name, ok: false };
			turn.results.push(record);
			if (data.error || data.message.isError) continue;
			try {
				const value = JSON.parse(data.message.content[0].text);
				record.ok = value.ok === true;
				for (const key of [
					"action",
					"code",
					"version",
					"revision",
					"candidateId",
					"receiptDigest",
					"scope",
					"presentationId",
				]) {
					if (["string", "number"].includes(typeof value[key])) record[key] = value[key];
				}
				if (!record.ok) continue;
				if (TASK_ID_RE.test(value.taskId)) record.taskId = value.taskId;
				if (call.name === proposalTool && value.previewDigest)
					record.previewDigest = value.previewDigest;
				if (
					call.name === explorationTool &&
					["impact", "apply"].includes(value.action) &&
					value.impact?.hypothetical === false
				)
					record.currentImpact = true;
				if (value.action === "inspect" && call.name === explorationTool) {
					const { taskId } = JSON.parse(call.arguments);
					const inspected = value.tasks?.find((t) => t.taskId === taskId);
					if (TASK_ID_RE.test(taskId) && inspected) {
						record.taskId = taskId;
						if (inspected.preview_digest) record.previewDigest = inspected.preview_digest;
						if (value.preview_history?.length)
							record.historyDigests = value.preview_history.map((p) => p.preview_digest);
					}
				}
				if (SESSION_ID_RE.test(value.sessionId)) record.sessionId = value.sessionId;
			} catch {
				record.ok = false;
			}
		}
		if (type !== "turn/end") continue;
		if (turn.repair && turn.users.length) throw new Error("review_not_ready");
		if (data.reason?.kind === "completed" && (turn.users.length || turn.repair)) {
			repair = turn.repair;
			messages.push(...turn.users.map(publicText));
			const parts = turn.answer?.filter((p) => p.type !== "reasoning");
			report = parts?.length ? publicText(parts) : null;
			for (const item of turn.results) {
				if (item.ok && item.taskId) tasks.add(item.taskId);
				if (item.ok && item.sessionId) sessions.add(item.sessionId);
				tools.push(item);
			}
		} else if (turn.users.length) report = null;
		turn = null;
	}
	if (turn || !messages.length || !report?.trim()) throw new Error("review_not_ready");
	return { publicTask: messages.join("\n\n"), report, tasks, sessions, tools, repair };
}

function unavailable() {
	throw new Error("review_evidence_unavailable");
}

export function currentImpact(row, schemes, impact) {
	if (
		impact.design_task_id !== row.design_task_id ||
		impact.hypothetical !== false ||
		impact.scheme_revision !== row.workflows.generation.revision ||
		!Array.isArray(impact.findings)
	)
		unavailable();
	const generation = row.workflows.generation.snapshot_ref;
	const req = impact.snapshots?.requirements;
	if (
		!generation?.sha256 ||
		!isDeepStrictEqual(generation, impact.snapshots?.generation) ||
		!SESSION_ID_RE.test(row.workflows.requirements.session_id) ||
		!/^[a-f0-9]{64}$/.test(req?.sha256 ?? "") ||
		!isDeepStrictEqual(req, row.workflows.requirements.snapshot_ref)
	)
		unavailable();
	const findings = impact.findings.map(
		({
			candidate_id,
			candidate_revision,
			analysis_id,
			status,
			reason,
			changed_refs,
			missing_basis,
		}) => {
			const candidate = schemes.find(
				(s) => s.concept_scheme_id === candidate_id && s.revision === candidate_revision,
			);
			if (
				!candidate ||
				!(candidate.analyses.length
					? candidate.analyses.some((a) => a.analysis_id === analysis_id)
					: analysis_id === null) ||
				!["review_required", "invalidated", "retained"].includes(status)
			)
				unavailable();
			return {
				candidate_id,
				candidate_revision,
				analysis_id,
				status,
				changed_refs,
				missing_basis,
				reason: typeof reason === "string" ? reason : undefined,
			};
		},
	);
	return {
		hypothetical: false,
		scheme_revision: impact.scheme_revision,
		conflicts: impact.conflicts,
		findings,
	};
}

// A frozen preview records alternatives, not a selection or an engineering approval.
function previewEvidence(row, tools) {
	const task = row.design_task_id;
	const referenced = new Set(
		tools.filter((t) => t.taskId === task && t.ok && t.previewDigest).map((t) => t.previewDigest),
	);
	for (const t of tools)
		if (t.taskId === task && t.ok) for (const key of t.historyDigests ?? []) referenced.add(key);
	const saved = row.saved_directions ?? [];
	for (const d of saved) referenced.add(d.preview_digest);
	if (!row.preview) {
		if (row.preview_digest || referenced.size) unavailable();
		return {};
	}
	if (row.preview.preview_digest !== row.preview_digest || !row.preview_status) unavailable();
	const seen = new Set();
	function project(p) {
		if (
			p.design_task_id !== task ||
			!/^sha256:[0-9a-f]{64}$/.test(p.preview_digest) ||
			seen.has(p.preview_digest) ||
			!Array.isArray(p.directions) ||
			!p.directions.length ||
			!p.directions.every(
				(d, i) => d.order === i + 1 && d.direction_id && d.title && d.mechanism,
			) ||
			![p.known_conditions, p.assumptions, p.open_items].every(Array.isArray)
		)
			unavailable();
		if (p.decision && p.decision.preview_digest !== p.preview_digest) unavailable();
		seen.add(p.preview_digest);
		const {
			preview_digest,
			preview_version,
			title,
			known_conditions,
			assumptions,
			open_items,
			directions,
		} = p;
		return {
			preview_digest,
			preview_version,
			title,
			known_conditions,
			assumptions,
			open_items,
			directions,
			decision: p.decision,
			retired_directions: p.retired_directions,
		};
	}
	const preview = project({
		...row.preview,
		decision: row.decision,
		retired_directions: row.retired_directions,
	});
	const history = (row.preview_history ?? [])
		.filter((p) => referenced.has(p.preview_digest))
		.map(project);
	if ([...referenced].some((key) => !seen.has(key))) unavailable();
	for (const d of saved)
		if (
			![preview, ...history].some(
				(p) =>
					p.preview_digest === d.preview_digest &&
					p.directions.some((v) => v.direction_id === d.direction_id),
			)
		)
			unavailable();
	return {
		preview,
		preview_status: row.preview_status,
		current_basis: row.current_basis,
		user_inputs: row.user_inputs,
		preview_history: history,
		saved_directions: saved,
	};
}

async function projectEvidence(callTool, tasks, sessions, tools) {
	async function read(name, args) {
		const { structuredContent: value, isError } = await callTool(name, args);
		if (isError || !value?.ok) unavailable();
		return value;
	}
	if (!checkCapabilitiesVersion(await read("design_capabilities")).compatible) unavailable();
	const result = [];
	const list = await read("scheme_tasks");
	for (const row of list.tasks) {
		const { design_task_id: taskId, workflows: linked } = row;
		if (!tasks.has(taskId) && !Object.values(linked ?? {}).some((w) => sessions.has(w?.session_id)))
			continue;
		if (!linked || !Number.isSafeInteger(row.version)) unavailable();
		const query = { design_task_id: taskId, include_history: true };
		const detail = await read("scheme_tasks", query);
		const current = detail.tasks?.[0];
		if (
			!list.project_identity?.project_id ||
			detail.project_identity?.project_id !== list.project_identity.project_id ||
			detail.tasks?.length !== 1 ||
			current?.design_task_id !== taskId ||
			current.version !== row.version ||
			current.error ||
			current.pending_operation
		)
			unavailable();
		const workflows = current.workflows;
		if (
			!workflows ||
			Object.keys(linked).some((key) => linked[key]?.session_id !== workflows[key]?.session_id)
		)
			unavailable();
		const item = {
			...previewEvidence(current, tools),
			taskId,
			title: row.title,
			version: row.version,
			requirements: null,
			scheme_set: null,
			selection: null,
		};
		const before =
			workflows.generation?.design_ref &&
			workflows.requirements &&
			tools.some((t) => t.ok && t.taskId === taskId && t.currentImpact)
				? await read("scheme_impact", { design_task_id: taskId })
				: null;
		for (const key of ["generation", "requirements", "selection"]) {
			const bound = workflows[key];
			if (!bound) continue;
			const host = key === "generation" ? "scheme" : key;
			const sessionId = bound.session_id;
			const status = await read(`${host}_status`, { session_id: sessionId });
			if (status.session_id !== sessionId) unavailable();
			async function document(ref) {
				const page = await readViewPages(callTool, host, {
					sessionId,
					path: ref.path,
					sha256: ref.sha256,
				});
				if (!page.ok || digest(page.text) !== ref.sha256) unavailable();
				return JSON.parse(page.text);
			}
			if (key === "generation") {
				if (status.revision !== bound.revision || status.run_id !== bound.run_id) unavailable();
				item.generation = {
					revision: status.revision,
					mode: status.mode,
					staged: status.has_staged,
					paired: status.has_pair,
				};
				const parts = current.staged_directions ?? [];
				if (status.has_staged !== parts.length > 0) unavailable();
				if (status.has_staged) {
					if (!status.staged_digest || current.staged_digest !== status.staged_digest)
						unavailable();
					item.generation.directions = parts.map((staged) => {
						const { direction_id, select_index, title, mechanism, preview_digest, staged_digest } =
							staged;
						const original = item.preview?.directions[select_index - 1];
						const basis = current.direction_bases?.[direction_id];
						if (
							!staged.draft ||
							!staged_digest ||
							basis?.staged_digest !== staged_digest ||
							item.preview_status === "rejected" ||
							preview_digest !== item.preview?.preview_digest ||
							original?.direction_id !== direction_id ||
							original?.title !== title ||
							original?.mechanism !== mechanism
						)
							unavailable();
						return {
							direction_id,
							select_index,
							title,
							mechanism,
							preview_digest,
							staged_digest,
							draft: staged.draft,
							missing: staged.missing,
							basis_changed: basis.changed,
							basis: basis.basis,
						};
					});
				}
				if (bound.design_ref) item.scheme_set = await document(bound.design_ref);
			} else {
				const view = status.presentation_ref ? await document(status.presentation_ref) : null;
				item[key] = {
					sessionId,
					reason: status.reason,
					version: status.version,
					phase: status.phase,
					view,
				};
			}
		}
		if (before) {
			const impact = await read("scheme_impact", { design_task_id: taskId });
			if (
				!impact.project_id ||
				impact.project_id !== list.project_identity?.project_id ||
				!isDeepStrictEqual(before, impact)
			)
				unavailable();
			item.impact = currentImpact(current, item.scheme_set.schemes, impact);
		}
		if (!isDeepStrictEqual(detail, await read("scheme_tasks", query))) unavailable();
		result.push(item);
	}
	for (const taskId of tasks) if (!result.some((item) => item.taskId === taskId)) unavailable();
	return result;
}

export async function prepareReviewInput({ session, projectPath, signal }) {
	signal.throwIfAborted();
	const { publicTask, report, tasks, sessions, tools, repair } = extract(
		await session.readEvents(),
	);
	const records =
		tasks.size || sessions.size
			? (
					await runMcpSession({ projectPath, signal }, ({ callTool }) =>
						projectEvidence(callTool, tasks, sessions, tools),
					)
				).value
			: [];
	signal.throwIfAborted();
	const projectBound = records.length > 0;
	const sources = [evidence("tools", tools), evidence("project", { projectBound, tasks: records })];
	// Redaction may mask different source digests identically. Bind the unredacted records locally.
	const version = digest(
		JSON.stringify([publicTask, report, records, sources.map((s) => s.sha256)]),
	);
	return { publicTask, report, evidence: sources, version, projectBound, repair };
}

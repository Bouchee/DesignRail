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
				if (
					call.name === explorationTool &&
					["impact", "apply"].includes(value.action) &&
					value.impact?.hypothetical === false
				)
					record.currentImpact = true;
				if (value.action === "inspect" && call.name === explorationTool) {
					const { taskId } = JSON.parse(call.arguments);
					if (TASK_ID_RE.test(taskId) && value.tasks?.some((t) => t.taskId === taskId))
						record.taskId = taskId;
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
		req.path !==
			".requirements/" +
				row.workflows.requirements.session_id +
				"/snapshots/" +
				req.sha256.slice(0, 32) +
				".json"
	)
		unavailable();
	const findings = impact.findings.map(
		({ candidate_id, candidate_revision, analysis_id, status, reason }) => {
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
				reason: typeof reason === "string" ? reason : undefined,
			};
		},
	);
	return { hypothetical: false, scheme_revision: impact.scheme_revision, findings };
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
		const { design_task_id: taskId, workflows } = row;
		if (
			!tasks.has(taskId) &&
			!Object.values(workflows ?? {}).some((w) => sessions.has(w?.session_id))
		)
			continue;
		if (!workflows || !Number.isSafeInteger(row.version)) unavailable();
		const item = {
			taskId,
			title: row.title,
			version: row.version,
			requirements: null,
			scheme_set: null,
			selection: null,
		};
		// scheme_tasks retains the binding-time requirements snapshot after apply.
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
				if (status.has_staged) {
					const snapshot = await document(bound.snapshot_ref);
					if (
						!snapshot.staged_ref ||
						"sha256:" + snapshot.staged_ref.sha256 !== status.staged_digest
					)
						unavailable();
					const parts = await document(snapshot.staged_ref);
					item.generation.directions = Object.values(parts.directions).map(
						({ direction_id, select_index, title, mechanism }) => ({
							direction_id,
							select_index,
							title,
							mechanism,
						}),
					);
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
			item.impact = currentImpact(row, item.scheme_set.schemes, impact);
		}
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
	const version = digest(JSON.stringify([publicTask, report, sources.map((s) => s.sha256)]));
	return { publicTask, report, evidence: sources, version, projectBound, repair };
}

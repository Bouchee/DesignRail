import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { runMcpSession } from "./supervisor.js";
import { checkCapabilitiesVersion, SESSION_ID_RE } from "./validation.js";
import { readViewPages } from "./workflow.js";

const fail = (code) => ({ ok: false, code });
const digest = (value) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const validIds = (ids) =>
	ids.length > 0 &&
	ids.every((id) => typeof id === "string" && id.length > 0) &&
	new Set(ids).size === ids.length;

// Insert whitespace only outside JSON strings. Keep original decimal and integer tokens.
export function formatPresentation(text) {
	let depth = 0;
	const line = () => "\n" + "  ".repeat(depth);
	return text.replace(/"(?:[^"\\]|\\.)*"|\s+|[{}[\],:]/g, (token) => {
		if (token.startsWith('"')) return token;
		if (token === ":") return ": ";
		if (token === ",") return "," + line();
		if (token === "[" || token === "{") {
			depth++;
			return token + line();
		}
		if (token === "]" || token === "}") {
			depth--;
			return line() + token;
		}
		return "";
	});
}

// Group only references the frozen checks actually cite. The service decides applicability.
function* scopedRows(view, adopted) {
	for (const check of view.check_report?.candidate_checks ?? []) {
		const candidate = view.design.schemes.find((c) => c.local_key === check.local_key);
		if (!candidate) continue;
		for (const result of check.requirement_results) {
			const { requirement_ref, target_ref } = result;
			for (const row of result.conclusions ?? []) {
				if (!row.mechanical_scope || row.candidate_key !== check.local_key) continue;
				const bound = row.adopted_targets.some(
					(t) => t.requirement_ref === requirement_ref && t.target_ref === target_ref,
				);
				if (bound !== adopted) continue;
				yield { candidate, result, row };
			}
		}
	}
}

export function adoptionGroups(view, adopted = false) {
	const groups = new Map();
	for (const { candidate, result, row } of scopedRows(view, adopted)) {
		const candidate_id = candidate.concept_scheme_id;
		const { requirement_ref, target_ref } = result;
		const { conclusion } = row;
		const key = JSON.stringify([candidate_id, requirement_ref, conclusion]);
		if (!groups.has(key))
			groups.set(key, { candidate_id, requirement_ref, conclusion, targets: [] });
		const { targets } = groups.get(key);
		if (!targets.includes(target_ref)) targets.push(target_ref);
	}
	return [...groups.values()];
}

// Only the post-decision projection needs the exact JSON spelling of measured values and limits.
export function parseAdoptionView(text) {
	return JSON.parse(text, (key, value, context) => {
		if (key !== "value" && key !== "limit") return value;
		return typeof value === "number" ? context.source : null;
	});
}

export function adoptionFacts(view, adoption) {
	const targets = new Map();
	let facts;
	for (const { candidate, result, row } of scopedRows(view, true)) {
		const id = result.target_ref;
		if (
			candidate.concept_scheme_id !== adoption.candidate_id ||
			result.requirement_ref !== adoption.requirement_ref ||
			row.conclusion !== adoption.conclusion ||
			!adoption.targets.includes(id)
		)
			continue;
		const criterion = row.mechanical_scope.criterion;
		const analysis = candidate.analyses.find((a) => a.analysis_id === row.analysis_id);
		const current = {
			candidateName: candidate.name,
			subject: analysis?.subject ?? null,
			value: row.value ?? null,
			unit: row.unit ?? null,
			limit:
				criterion && Object.hasOwn(criterion, "limit")
					? criterion.limit
					: (criterion?.value ?? null),
			limitUnit:
				criterion && Object.hasOwn(criterion, "unit") ? criterion.unit : (row.unit ?? null),
			direction: ["min", "max"].includes(criterion?.direction) ? criterion.direction : null,
			verdict: ["pass", "fail"].includes(row.status) ? row.status : null,
		};
		if (facts && !isDeepStrictEqual(facts, current)) return null;
		if (targets.has(id) && targets.get(id) !== result.status) return null;
		facts = current;
		targets.set(id, result.status);
	}
	if (!facts || targets.size !== adoption.targets.length) return null;
	return { ...facts, targets: adoption.targets.map((id) => ({ id, status: targets.get(id) })) };
}

async function decide(host, state, view, detail, choose, engineeringOnly) {
	const ask = async (name, question, labels, body = detail) => {
		const selection = await choose(name, question, body, ["取消", ...labels]);
		return Number.isInteger(selection) ? labels[selection - 1] : undefined;
	};
	if (host === "requirements") {
		if (
			!view.confirmable_ids?.length ||
			!(await ask("baseline", "确认冻结展示中的全部可确认需求？", ["确认需求基线"]))
		)
			return;
		return {
			action: "confirm",
			args: { decision: "confirm", presentation_id: view.presentation_id },
		};
	}
	const args = { presentation_digest: view.presentation_digest };
	if (host === "selection") {
		if (state.phase === "policy_presented" && view.kind === "policy" && view.decidable === true) {
			if (!(await ask("policy", "确认此评价政策并生成排名？", ["确认评价政策"]))) return;
			return { action: "policy", args: { ...args, purpose: "policy" } };
		}
		if (state.phase !== "recommendation_presented" || view.kind !== "selection") return;
		const ids = view.ranking.map((row) => row.alternative_id);
		if (!validIds(ids)) return;
		const id = await ask("selection", "选择候选。保留所示适用范围和风险。", ids);
		if (!id) return;
		return {
			action: "selection",
			args: { ...args, purpose: "selection", candidate_id: id },
			candidateIds: [id],
		};
	}
	const ids = view.candidate_refs.map((row) => row.concept_scheme_id);
	if (!validIds(ids)) return;
	const labels = { review: "提交评审", analysis: "用于分析", selection: "授权优选" };
	const purposes = view.purposes.filter((k) => Object.hasOwn(labels, k));
	const groups = engineeringOnly && state.mode === "formal" ? adoptionGroups(view) : [];
	if (groups.length) {
		labels.adopt = "核对专项采纳";
		purposes.push("adopt");
	}
	const purposeLabel = await ask(
		"purpose",
		"选择方案用途。此步不提交。",
		purposes.map((k) => labels[k]),
	);
	const purpose = purposes.find((k) => labels[k] === purposeLabel);
	if (!purpose) return;
	if (purpose === "adopt") {
		const choices = groups.map((g, i) =>
			[
				String(i + 1),
				view.design.schemes.find((c) => c.concept_scheme_id === g.candidate_id).name,
				g.requirement_ref,
				g.targets.join(" · "),
			].join(" / "),
		);
		const choice = await ask(
			"adoption",
			"选择一组专项依据和目标，下一步核对原件",
			choices,
			JSON.stringify(groups, null, 2),
		);
		const adoption = groups[choices.indexOf(choice)];
		if (!adoption) return;
		return { action: "adopt", args: { ...args, purpose, adoption } };
	}
	const selected = [];
	const confirm = "确认" + purposeLabel;
	while (true) {
		const remaining = ids.filter((id) => !selected.includes(id));
		if (selected.length >= (purpose === "selection" ? 2 : 1)) remaining.push(confirm);
		if (!remaining.length) return;
		const id = await ask(
			"scope" + selected.length,
			"逐项选择候选并确认用途",
			remaining,
			detail + "\n" + purposeLabel + " · 已选 " + selected.join(", "),
		);
		if (!id) return;
		if (id === confirm) break;
		selected.push(id);
	}
	return {
		action: purpose === "selection" ? "authorize_selection" : purpose,
		args: { ...args, purpose, candidate_id: selected },
		candidateIds: selected,
	};
}

export async function reviewPending({
	projectPath,
	prompt,
	host,
	sessionId,
	signal,
	inScope,
	choose,
	engineeringOnly = false,
}) {
	if (
		!["requirements", "scheme", "selection"].includes(host) ||
		!prompt?.trim() ||
		(sessionId !== undefined && !SESSION_ID_RE.test(sessionId))
	)
		return fail("invalid_arguments");
	const root = realpathSync(projectPath),
		initial = statSync(root);
	const active = () => {
		signal.throwIfAborted();
		const current = statSync(root);
		return (
			inScope() &&
			realpathSync(projectPath) === root &&
			initial.dev === current.dev &&
			initial.ino === current.ino
		);
	};
	async function run(fn, confirmAdoption) {
		if (!active()) return fail("session_changed");
		const { value } = await runMcpSession(
			{
				projectPath: root,
				signal,
				confirmAdoption,
				timeoutMs: confirmAdoption ? 120000 : undefined,
			},
			async ({ callTool }) => {
				const caps = await callTool("design_capabilities");
				if (caps.isError || !checkCapabilitiesVersion(caps.structuredContent).compatible)
					return fail("capabilities_failed");
				return fn(callTool);
			},
		);
		return value;
	}
	async function status(callTool, id) {
		const res = await callTool(host + "_status", { session_id: id });
		const s = res.structuredContent;
		return !res.isError &&
			s?.ok === true &&
			s.session_id === id &&
			s.reason === "required_user" &&
			s.presentation_ref
			? s
			: null;
	}
	if (sessionId === undefined) {
		const listed = await run(async (callTool) => {
			const res = await callTool(host + "_sessions");
			if (res.isError || !res.structuredContent?.sessions) return fail("sessions_unavailable");
			const ids = [];
			for (const row of res.structuredContent.sessions) {
				const id = typeof row === "string" ? row : row.session_id;
				if (SESSION_ID_RE.test(id) && (await status(callTool, id))) ids.push(id);
			}
			return { ok: true, ids };
		});
		if (!listed.ok) return listed;
		if (!listed.ids.length) return fail("no_pending_decision");
		const i =
			listed.ids.length === 1
				? 1
				: await choose("session", "选择要查看的待决会话", root, ["取消", ...listed.ids]);
		sessionId = listed.ids[i - 1];
		if (!sessionId) return fail("decision_declined");
	}
	const readFrozen = (parse = JSON.parse) =>
		run(async (callTool) => {
			const state = await status(callTool, sessionId);
			if (!state) return fail("no_pending_decision");
			const ref = state.presentation_ref;
			const page = await readViewPages(callTool, host, { sessionId, ...ref });
			if (!page.ok || createHash("sha256").update(page.text).digest("hex") !== ref.sha256)
				return fail("invalid_presentation");
			const view = parse(page.text);
			if (
				host === "requirements"
					? !state.presentation_id || view.presentation_id !== state.presentation_id
					: !digest(state.presentation_digest) ||
						view.presentation_digest !== state.presentation_digest
			)
				return fail("invalid_presentation");
			return { ok: true, state, view, text: page.text };
		});
	const frozen = await readFrozen();
	if (!frozen.ok) return frozen;
	const { state, view, text } = frozen;
	const detail = [
		root,
		host,
		sessionId,
		state.presentation_ref.sha256,
		formatPresentation(text),
	].join("\n");
	const decision = await decide(host, state, view, detail, choose, engineeringOnly);
	if (!decision) return fail("decision_declined");
	const { action, args, candidateIds } = decision;
	if (action === "adopt") {
		const { adoption } = args;
		let confirmed;
		const confirm = async (message, formSignal) => {
			if (!active() || formSignal.aborted) return false;
			const answer = await choose(
				"adopt",
				"确认将专项原件用于列出的全部目标？不代表方案通过或授权优选。",
				[root, sessionId, message].join("\n"),
				["取消", "确认采纳全部所列目标"],
				formSignal,
			);
			confirmed = answer === 1 && !formSignal.aborted && active();
			return confirmed;
		};
		const posted = await run(
			(call) => call("scheme_decide", { session_id: sessionId, message_text: prompt, ...args }),
			confirm,
		);
		if (confirmed === false) return fail("decision_declined");
		const data = posted.structuredContent;
		if (posted.isError || data?.ok !== true)
			return fail(data?.error?.code ?? posted.code ?? "decision_failed");
		if (!confirmed || data.session_id !== sessionId || data.revision !== state.revision + 1)
			return fail("unverified_decision");
		const next = await readFrozen(parseAdoptionView);
		if (
			!next.ok ||
			next.state.revision !== data.revision ||
			next.view.presentation_digest !== data.decision_context?.presentation_digest ||
			next.view.presentation_digest === view.presentation_digest
		)
			return fail("unverified_decision");
		const facts = adoptionFacts(next.view, adoption);
		if (!facts) return fail("unverified_decision");
		return {
			ok: true,
			code: "adopted",
			host,
			sessionId,
			action,
			revision: data.revision,
			presentationDigest: next.view.presentation_digest,
			facts,
			eligibility: next.view.design.candidate_eligibility.find(
				(c) => c.concept_scheme_id === adoption.candidate_id,
			)?.status,
			adoption,
		};
	}
	return run(async (callTool) => {
		const latest = await status(callTool, sessionId);
		if (
			!latest ||
			latest.presentation_ref.sha256 !== state.presentation_ref.sha256 ||
			latest.revision !== state.revision ||
			latest.baseline_version !== state.baseline_version ||
			latest.committed_policy_revision !== state.committed_policy_revision
		)
			return fail("stale_presentation");
		if (!active()) return fail("session_changed");
		const res = await callTool(host + "_decide", {
			session_id: sessionId,
			message_text: prompt,
			...args,
		});
		const data = res.structuredContent;
		if (res.isError || data?.ok === false)
			return fail(data?.error?.code ?? data?.code ?? "decision_failed");
		if (data?.session_id !== sessionId) return fail("unverified_decision");
		let receiptDigest;
		if (action === "policy") {
			if (data.phase !== "recommendation_presented" || data.presentation?.kind !== "selection")
				return fail("unverified_decision");
			receiptDigest = data.presentation.evaluation_ref?.digest;
		} else {
			const pair = action === "selection" ? data.selection : data.pair;
			if (pair?.receipt?.committed !== true) return fail("unverified_decision");
			if (
				action === "selection" &&
				(pair.document.authority !== "user" ||
					pair.document.candidate_ref?.concept_scheme_id !== args.candidate_id)
			)
				return fail("unverified_decision");
			if (host === "scheme") {
				const record = pair.document.confirmation;
				if (
					record?.presentation_digest !== args.presentation_digest ||
					record.purpose !== args.purpose ||
					JSON.stringify(record.candidate_refs.map((r) => r.concept_scheme_id)) !==
						JSON.stringify(candidateIds)
				)
					return fail("unverified_decision");
			}
			receiptDigest = pair.receipt.content_digest;
		}
		if (!digest(receiptDigest)) return fail("unverified_decision");
		return {
			ok: true,
			code: "recorded",
			host,
			sessionId,
			action,
			receiptDigest,
			candidateIds,
			scope: data.selection_scope,
		};
	});
}

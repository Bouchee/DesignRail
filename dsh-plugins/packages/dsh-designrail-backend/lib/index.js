import { z } from "zod";
import { classifyExportKind, verifyControlledDelivery } from "./delivery.js";
import {
	appendPluginRecord,
	pluginRecordOf,
	RemoteError,
	TypertRemoteService,
} from "./dsh-adapter.js";
import { guardEngineeringProfile, restrictEngineeringAgents } from "./engineering-profile.js";
import { registerEngineeringTools } from "./engineering-tools.js";
import { truncateUtf8 } from "./redact.js";
import { ReportReviews } from "./review-service.js";
import { runMcpWithAudit } from "./supervisor.js";
import {
	checkCapabilitiesVersion,
	computeExpectedInputDigest,
	SESSION_ID_RE,
	SHA256_RE,
	validateGuardedWrite,
} from "./validation.js";
import { extractD52Summary, inspectProjectReadOnly, readViewPages } from "./workflow.js";

export const BINDING_RECORD_TYPE = "plugin:designrail/binding";

function extractViewRef(status) {
	const candidates = [
		status?.presentation_ref,
		status?.view,
		status?.current_view,
		status?.presentation,
	];
	for (const cand of candidates) {
		if (cand && typeof cand.path === "string" && typeof cand.sha256 === "string") {
			return { path: cand.path, sha256: cand.sha256 };
		}
	}
	if (typeof status?.view_path === "string" && typeof status?.view_sha256 === "string") {
		return { path: status.view_path, sha256: status.view_sha256 };
	}
	return null;
}

const reviewFindings = z.array(
	z.object({
		kind: z.enum(["error", "uncertain"]),
		location: z.string(),
		basis: z.string(),
		difference: z.string(),
		action: z.string(),
	}),
);
const reviewRecord = z.strictObject({
	ok: z.literal(true),
	status: z.enum([
		"running",
		"pass",
		"revise",
		"incomplete",
		"failed",
		"stale",
		"unavailable",
		"cancelled",
	]),
	version: z.string().regex(/^[a-f0-9]{64}$/),
	reportDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
	attemptId: z.string().uuid(),
	summary: z.string().optional(),
	findings: reviewFindings.optional(),
	phase: z.enum(["review", "repair", "recheck"]).optional(),
	repairAttempted: z.boolean().optional(),
	initialReview: z
		.object({
			reportDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
			summary: z.string(),
			findings: reviewFindings,
		})
		.optional(),
	evidence: z
		.array(
			z.object({ id: z.string(), source: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
		)
		.optional(),
	error: z.string().optional(),
});

export class DesignRailBackend extends TypertRemoteService {
	static Config = z.object({ engineeringOnly: z.boolean().optional() });

	constructor(ctx, config = {}) {
		super(ctx, "designrail");
		if (config.engineeringOnly === true) guardEngineeringProfile(ctx);
		this.host = ctx;
		this.activeControllers = new Set();
		if (config.engineeringOnly === true) {
			let domain;
			this.reviews = new ReportReviews({
				resolve: (id) => {
					const session = ctx.get("sessions")?.get(id);
					const cwd = ctx.get("workingDirectory");
					const sandbox = ctx.get("sandboxPolicy");
					if (
						!session?.header.cwd ||
						!cwd ||
						cwd.host(session) ||
						!sandbox ||
						!["workspace-write", "danger-full-access"].includes(sandbox.resolve({ session }).mode)
					)
						return null;
					return { session, projectPath: cwd.get(session), agent: ctx.get("agents")?.get(id) };
				},
				records: async () => {
					domain ??= ctx.get("storageDomain").open({
						name: "designrail_reviews",
						version: 1,
						tables: { reviews: { valueSchema: reviewRecord } },
					});
					return (await domain).table("reviews");
				},
			});
			ctx.effect(
				() => () => {
					this.reviews.close();
					return domain?.then(
						(d) => d.close(),
						() => {},
					);
				},
				"designrail: close report reviews",
			);
		}
		ctx.inject(
			["tools", "userQuestions", "workingDirectory", "agents", "sandboxPolicy"],
			(scope) => {
				registerEngineeringTools(scope, this.activeControllers, config.engineeringOnly === true);
				if (config.engineeringOnly === true) restrictEngineeringAgents(scope);
			},
		);
		ctx.effect(
			() => () => {
				for (const controller of this.activeControllers) {
					controller.abort();
				}
				this.activeControllers.clear();
			},
			"dsh-designrail-backend: abort active design-mcp sessions",
		);
	}

	async ping() {
		return {
			ok: true,
			plugin: "dsh-designrail-backend",
			version: "0.1.0",
			mode: "phase-r",
		};
	}

	async inspectProject(projectPath) {
		const controller = new AbortController();
		this.activeControllers.add(controller);
		try {
			const { value, teardown } = await runMcpWithAudit(
				{ projectPath, timeoutMs: 20_000, signal: controller.signal },
				async ({ callTool }) => {
					const capabilities = await callTool("design_capabilities", {});
					const tasks = await callTool("scheme_tasks", {});
					return {
						capabilities: capabilities.structuredContent,
						tasks: tasks.structuredContent,
					};
				},
			);
			const versionCheck = checkCapabilitiesVersion(value.capabilities);
			return {
				ok: value.capabilities?.ok !== false && value.tasks?.ok !== false,
				projectPath,
				compatible: versionCheck.compatible,
				versionReason: versionCheck.reason,
				capabilities: value.capabilities,
				tasks: value.tasks,
				teardown: {
					pgid: teardown?.pgid ?? 0,
					groupReaped: teardown?.groupReaped === true,
					scratchRemoved: teardown?.scratchRemoved === true,
					stderr: teardown?.stderr ?? "",
				},
			};
		} catch (err) {
			throw new RemoteError(
				"designrail/inspect-failed",
				err instanceof Error ? err.message : String(err),
				{ projectPath },
			);
		} finally {
			this.activeControllers.delete(controller);
		}
	}

	async recoverProject(projectPath) {
		const controller = new AbortController();
		this.activeControllers.add(controller);
		try {
			const { value, teardown } = await runMcpWithAudit(
				{ projectPath, timeoutMs: 25_000, signal: controller.signal },
				async ({ callTool }) => {
					const snapshot = await inspectProjectReadOnly(callTool, { projectPath });
					const fullPreviews = [];
					for (const host of ["requirements", "scheme", "selection"]) {
						const sessions = snapshot.hosts?.[host]?.sessions ?? [];
						for (const row of sessions) {
							const ref = extractViewRef(row.status);
							if (!ref) continue;
							const page = await readViewPages(callTool, host, {
								sessionId: row.sessionId,
								path: ref.path,
								sha256: ref.sha256,
							});
							if (page.ok) {
								fullPreviews.push({
									host,
									sessionId: row.sessionId,
									path: ref.path,
									sha256: ref.sha256,
									pages: page.pages,
									text: page.text,
								});
							}
						}
					}
					const d52 = extractD52Summary(fullPreviews, snapshot.hosts);
					const previews = fullPreviews.map((p) => ({ ...p, text: truncateUtf8(p.text, 8192) }));
					return { snapshot, previews, d52 };
				},
			);
			return {
				...value.snapshot,
				previews: value.previews,
				d52: value.d52,
				teardown: {
					pgid: teardown?.pgid ?? 0,
					groupReaped: teardown?.groupReaped === true,
					scratchRemoved: teardown?.scratchRemoved === true,
					stderr: teardown?.stderr ?? "",
				},
			};
		} catch (err) {
			throw new RemoteError(
				"designrail/recover-failed",
				err instanceof Error ? err.message : String(err),
				{ projectPath },
			);
		} finally {
			this.activeControllers.delete(controller);
		}
	}

	async reviewReport(input) {
		if (!this.reviews) return { ok: false, status: "unavailable" };
		return this.reviews.request(input);
	}

	async inspectDelivery(input) {
		const controlled =
			input?.delivery && input?.projectPath
				? verifyControlledDelivery(input.projectPath, input.delivery)
				: null;
		const delivery = controlled ?? {
			status: "unverified",
			reason: "no_trusted_review_executor",
			controlledPass: false,
		};
		const exportClassification = classifyExportKind(input?.ordinaryExport ?? null, {
			controlledDelivery: controlled,
		});
		return { ok: true, delivery, exportClassification };
	}

	async inspectReviewEvidence(input) {
		const projectPath = input?.projectPath;
		const sessionId = input?.sessionId;
		const reviewPairSha256 = input?.reviewPairSha256;
		const snapshotSha256 = input?.snapshotSha256;
		if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
			throw new RemoteError(
				"designrail/invalid-session-id",
				"sessionId must match session-<16 lowercase hex>.",
				{},
			);
		}
		if (typeof reviewPairSha256 !== "string" || !SHA256_RE.test(reviewPairSha256)) {
			throw new RemoteError(
				"designrail/invalid-review-pair-sha",
				"reviewPairSha256 must be 64 lowercase hex characters.",
				{},
			);
		}
		if (typeof snapshotSha256 !== "string" || !SHA256_RE.test(snapshotSha256)) {
			throw new RemoteError(
				"designrail/invalid-snapshot-sha",
				"snapshotSha256 must be 64 lowercase hex characters.",
				{},
			);
		}
		const controller = new AbortController();
		this.activeControllers.add(controller);
		try {
			const { value, teardown } = await runMcpWithAudit(
				{ projectPath, timeoutMs: 20_000, signal: controller.signal },
				async ({ callTool }) => {
					const res = await callTool("scheme_review_evidence", {
						session_id: sessionId,
						review_pair_sha256: reviewPairSha256,
						snapshot_sha256: snapshotSha256,
					});
					return res.structuredContent ?? {};
				},
			);
			return {
				ok: value?.ok !== false,
				evidence: value,
				teardown: {
					pgid: teardown?.pgid ?? 0,
					groupReaped: teardown?.groupReaped === true,
					scratchRemoved: teardown?.scratchRemoved === true,
					stderr: teardown?.stderr ?? "",
				},
			};
		} catch (err) {
			throw new RemoteError(
				"designrail/review-evidence-failed",
				err instanceof Error ? err.message : String(err),
				{ projectPath, sessionId },
			);
		} finally {
			this.activeControllers.delete(controller);
		}
	}

	async listLoadedSessions() {
		const sessions = this.host.get("sessions");
		if (!sessions) {
			return { ok: false, sessionIds: [], error: "sessions service unavailable" };
		}
		let ids = [];
		if (typeof sessions.list === "function") {
			const rows = sessions.list();
			ids = Array.isArray(rows)
				? rows.map((r) => (typeof r === "string" ? r : r?.id)).filter(Boolean)
				: [];
		} else if (typeof sessions.keys === "function") {
			ids = Array.from(sessions.keys()).map(String);
		}
		return { ok: true, sessionIds: ids, error: null };
	}

	async validateWrite(request) {
		const verdict = validateGuardedWrite(request);
		return { ...verdict, serverEnforced: true };
	}

	async computeInputDigest(input) {
		try {
			const expectedInputDigest = computeExpectedInputDigest(
				input.messageText,
				input.baselineReceipt,
				input.schemeSetReceipt,
			);
			return { ok: true, expectedInputDigest };
		} catch (err) {
			throw new RemoteError(
				"designrail/invalid-digest-input",
				err instanceof Error ? err.message : String(err),
				{},
			);
		}
	}

	async recordBinding(input) {
		const sessions = this.host.get("sessions");
		if (!sessions || typeof sessions.get !== "function") {
			return {
				ok: false,
				seq: null,
				type: BINDING_RECORD_TYPE,
				ignorable: true,
				error: "sessions service unavailable",
			};
		}
		const session = sessions.get(input.sessionId);
		if (!session) {
			return {
				ok: false,
				seq: null,
				type: BINDING_RECORD_TYPE,
				ignorable: true,
				error: `session not loaded: ${input.sessionId}`,
			};
		}
		const payload = {
			schemaVersion: 1,
			projectPath: input.projectPath,
			taskId: input.taskId,
			presentationSha256: input.presentationSha256 ?? null,
		};
		const seq = appendPluginRecord(session, BINDING_RECORD_TYPE, payload);
		return { ok: true, seq: Number(seq), type: BINDING_RECORD_TYPE, ignorable: true, error: null };
	}

	async readBindings(sessionId) {
		const sessions = this.host.get("sessions");
		if (!sessions || typeof sessions.get !== "function") {
			return { ok: false, records: [], error: "sessions service unavailable" };
		}
		const session = sessions.get(sessionId);
		if (!session) {
			return { ok: false, records: [], error: `session not loaded: ${sessionId}` };
		}
		const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
		const records = [];
		for (const event of events) {
			const rec = pluginRecordOf(event);
			if (rec && rec.type === BINDING_RECORD_TYPE) {
				records.push({
					seq: Number(rec.seq),
					time: rec.time,
					type: rec.type,
					data: rec.data,
				});
			}
		}
		return { ok: true, records, error: null };
	}
}

export default DesignRailBackend;

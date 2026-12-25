import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { executeReview } from "./review-engine.js";
import { repairReport } from "./review-followup.js";
import { prepareReviewInput } from "./review-input.js";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const unavailable = { ok: false, status: "unavailable" };
const stale = { ok: false, status: "stale" };

function verifiedPass(record, input) {
	return (
		input.projectBound &&
		record.ok === true &&
		typeof record.attemptId === "string" &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			record.attemptId,
		) &&
		typeof record.summary === "string" &&
		record.summary.trim().length > 0 &&
		Array.isArray(record.findings) &&
		record.findings.length === 0 &&
		Array.isArray(record.evidence) &&
		record.evidence.length === input.evidence.length &&
		input.evidence.length > 0 &&
		input.evidence.every(({ id, source, sha256 }) =>
			record.evidence.some(
				(row) => row?.id === id && row.source === source && row.sha256 === sha256,
			),
		)
	);
}

// The session and the host domain are authoritative. Never accept a report or receipt from the RPC caller.
export class ReportReviews {
	constructor({
		resolve,
		records,
		prepare = prepareReviewInput,
		execute = executeReview,
		repair = repairReport,
	}) {
		this.resolve = resolve;
		this.records = records;
		this.prepare = prepare;
		this.execute = execute;
		this.repair = repair;
		this.running = new Map();
		this.controllers = new Set();
		this.closed = false;
	}
	close() {
		this.closed = true;
		for (const controller of this.controllers) controller.abort();
	}
	async request({ sessionId, action, version }) {
		if (this.closed) return unavailable;
		const controller = new AbortController();
		this.controllers.add(controller);
		let launched = false;
		try {
			const current = this.resolve(sessionId);
			if (!current) return unavailable;
			const { session } = current;
			const projectPath = realpathSync(current.projectPath);
			const { dev, ino } = statSync(projectPath);
			const active = () => {
				const now = this.resolve(sessionId);
				if (
					this.closed ||
					now?.session !== session ||
					realpathSync(now.projectPath) !== projectPath
				)
					return false;
				const stat = statSync(projectPath);
				return stat.isDirectory() && stat.dev === dev && stat.ino === ino;
			};
			const key = hash(JSON.stringify([sessionId, projectPath, dev, ino]));
			const pending = this.running.get(key);
			if (action === "cancel") {
				if (!pending || pending.row.version !== version) return stale;
				pending.controller.abort();
				return { ...pending.row, status: "cancelled" };
			}
			if (pending) return pending.row;
			const table = await this.records();
			const read = () => this.prepare({ session, projectPath, signal: controller.signal });
			const input = await read();
			if (!active()) return stale;
			const prior = table.get(key);
			const meta = {
				ok: true,
				version: input.version,
				reportDigest: "sha256:" + hash(input.report),
				preview: input.report.slice(0, 400),
			};
			if (this.running.has(key)) return this.running.get(key).row;
			if (
				prior?.status === "pass" &&
				prior.version === input.version &&
				prior.reportDigest === meta.reportDigest
			) {
				if (verifiedPass(prior, input)) return { ...prior, ...meta };
				return { ...meta, status: "failed", error: "invalid_review_record" };
			}
			if (action === "submit" && version !== input.version) return { ...meta, status: "stale" };
			if (
				action === "submit" &&
				prior?.repairAttempted &&
				prior.version === input.version &&
				prior.reportDigest === meta.reportDigest
			) {
				return prior.status === "running"
					? { ...meta, status: "cancelled", repairAttempted: true }
					: { ...prior, ...meta };
			}
			if (action === "inspect") {
				if (!prior) return { ...meta, status: "ready" };
				if (prior.version !== input.version || prior.reportDigest !== meta.reportDigest)
					return { ...meta, status: "stale" };
				if (prior.status === "running") return { ...meta, status: "cancelled" };
				return { ...prior, ...meta };
			}
			if (action !== "submit") return { ...meta, status: "stale" };
			const row = { ...meta, status: "running", phase: "review", attemptId: randomUUID() };
			this.running.set(key, { row, controller });
			launched = true;
			void this.run({ key, table, row, controller, input, read, active, current }).finally(() => {
				this.running.delete(key);
				this.controllers.delete(controller);
			});
			return row;
		} catch {
			return unavailable;
		} finally {
			if (!launched) this.controllers.delete(controller);
		}
	}
	async run({ key, table, row, controller, input, read, active, current }) {
		const { signal } = controller;
		const { preview, ...record } = row;
		let outcome;
		const check = () => {
			signal.throwIfAborted();
			if (!active()) throw new Error("review_stale");
		};
		const review = async (draft) => {
			check();
			const result = await this.execute({ ...draft, signal });
			check();
			if ((await read()).version !== draft.version) throw new Error("review_stale");
			check();
			if (result.reportDigest !== record.reportDigest) throw new Error("review_failed");
			return result;
		};
		try {
			await table.put(key, record);
			let result = await review(input);
			if (result.status === "revise" && !input.repair) {
				const { summary, findings, reportDigest } = result;
				record.initialReview = { summary, findings, reportDigest };
				record.repairAttempted = true;
				record.phase = "repair";
				Object.assign(row, record);
				await table.put(key, record);
				check();
				const sent = await this.repair({
					session: current.session,
					agent: current.agent,
					signal,
					attemptId: record.attemptId,
					review: result,
				});
				check();
				const next = await read();
				check();
				if (
					next.repair?.attemptId !== record.attemptId ||
					next.repair.messageId !== sent.messageId ||
					next.repair.turn !== sent.turn ||
					next.publicTask !== input.publicTask ||
					next.projectBound !== input.projectBound ||
					JSON.stringify(next.evidence) !== JSON.stringify(input.evidence)
				)
					throw new Error("review_stale");
				record.phase = "recheck";
				record.version = next.version;
				record.reportDigest = "sha256:" + hash(next.report);
				row.phase = record.phase;
				await table.put(key, record);
				result = await review(next);
			}
			outcome =
				result.status === "pass" && !input.projectBound
					? { status: "incomplete", error: "project_evidence_missing", evidence: result.evidence }
					: result;
		} catch (error) {
			outcome = {
				status:
					error?.message === "review_stale"
						? "stale"
						: error?.message === "review_unavailable"
							? "unavailable"
							: "failed",
			};
		}
		if (signal.aborted) outcome = { status: "cancelled" };
		if (this.closed) return;
		try {
			await table.put(key, { ...record, ...outcome });
			if (signal.aborted && outcome.status !== "cancelled")
				await table.put(key, { ...record, status: "cancelled" });
		} catch {
			// A persisted running marker cannot become an approval if storage fails.
		}
	}
}

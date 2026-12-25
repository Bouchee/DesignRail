import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

function installedReview(root) {
	if (!root || !isAbsolute(root) || realpathSync(root) !== root) throw new Error("invalid_root");
	const dir = join(root, "design-review");
	for (const path of [
		join(root, "distribution/active-skills.json"),
		...["agents-sdk.mjs", "core.mjs", "review.mjs", "review-prompt.txt"].map((name) =>
			join(dir, name),
		),
	]) {
		if (realpathSync(path) !== path || !statSync(path).isFile())
			throw new Error("invalid_installation");
	}
	const load = createRequire(join(dir, "package.json"));
	// Do not fall back to packages from a parent workspace.
	for (const name of ["openai", "@openai/agents"]) {
		if (!realpathSync(load.resolve(name)).startsWith(join(dir, "node_modules") + sep))
			throw new Error("invalid_dependency");
	}
	return { dir, sdk: load("@openai/agents"), OpenAI: load("openai").default };
}

export async function executeReview({ publicTask, report, evidence = [], signal }) {
	let code = "review_unavailable";
	try {
		signal?.throwIfAborted();
		const {
			DESIGNRAIL_REVIEW_ROOT: root,
			DESIGNRAIL_REVIEW_BASE_URL: baseURL,
			DESIGNRAIL_REVIEW_MODEL: modelName,
			DESIGNRAIL_REVIEW_API_KEY: apiKey,
		} = process.env;
		const url = new URL(baseURL);
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			!apiKey?.trim() ||
			!modelName?.trim()
		)
			throw new Error(code);
		const { dir, sdk, OpenAI } = installedReview(root);
		const { reviewWithAgentsSdk } = await import(pathToFileURL(join(dir, "agents-sdk.mjs")).href);
		const { parseReview } = await import(pathToFileURL(join(dir, "core.mjs")).href);
		const client = new OpenAI({
			baseURL,
			apiKey,
			maxRetries: 0,
			logLevel: "off",
			fetch: (target, options) => fetch(target, { ...options, redirect: "error" }),
		});
		code = "review_failed";
		const result = await reviewWithAgentsSdk({
			sdk,
			model: new sdk.OpenAIResponsesModel(client, modelName),
			publicTask,
			report,
			evidence,
			signal,
		});
		signal?.throwIfAborted();
		const verdict = parseReview(result);
		const reportDigest = "sha256:" + createHash("sha256").update(report).digest("hex");
		if (
			result.report !== report ||
			result.reportDigest !== reportDigest ||
			verdict.status !== result.status
		)
			throw new Error(code);
		const sources = new Map(evidence.map((item) => [item.id, item]));
		const used = result.evidence.map(({ id, source, sha256 }) => {
			const input = sources.get(id);
			if (!input || input.source !== source || input.sha256 !== sha256) throw new Error(code);
			sources.delete(id);
			return { id, source, sha256 };
		});
		if ([...sources.values()].some((item) => item.required)) throw new Error(code);
		const findings = verdict.findings.map(({ kind, location, basis, difference, action }) => ({
			kind,
			location,
			basis,
			difference,
			action,
		}));
		const output = {
			status: verdict.status,
			summary: verdict.summary,
			findings,
			reportDigest,
			evidence: used,
		};
		if (JSON.stringify(output).includes(apiKey)) throw new Error(code);
		return output;
	} catch {
		throw new Error(signal?.aborted ? "review_cancelled" : code);
	}
}

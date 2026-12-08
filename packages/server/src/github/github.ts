import type { GhSetupProblem, GithubAuthStatus } from "@thinkrail/contracts";
import { runBounded } from "../subprocess";

const GH_PROBE_TIMEOUT_MS = 8_000;
const GH_STATUS = [
	"gh",
	"auth",
	"status",
	"--hostname",
	"github.com",
	"--active",
	"--json",
	"hosts",
];
const SIGNED_OUT: GithubAuthStatus = { connected: false };
const UNVERIFIED: GithubAuthStatus = { connected: false, unverified: true };

type GhAuthEntry = { state?: unknown; error?: unknown; login?: unknown; scopes?: unknown };

async function probeGhAuth(): Promise<GithubAuthStatus | "missing"> {
	const result = await runBounded(GH_STATUS, {
		timeoutMs: GH_PROBE_TIMEOUT_MS,
		env: { ...process.env, CLICOLOR_FORCE: "0", GH_FORCE_TTY: undefined },
	});
	if (result.launchFailed) return "missing";
	if (result.ok) return ghAuthFromJson(result.out);
	if (result.timedOut) return UNVERIFIED;
	const report = `${result.out}\n${result.err}`;
	return /^(?:You are not logged into any (?:GitHub hosts|accounts on github\.com)\b|Hostname "github\.com" not found among authenticated GitHub hosts)/im.test(
		report,
	)
		? SIGNED_OUT
		: UNVERIFIED;
}

export function ghAuthFromJson(out: string): GithubAuthStatus {
	let entries: unknown;
	try {
		const hosts = JSON.parse(out).hosts;
		if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return UNVERIFIED;
		entries = hosts["github.com"];
	} catch {
		return UNVERIFIED;
	}
	if (entries === undefined) return SIGNED_OUT;
	const active: GhAuthEntry | undefined = Array.isArray(entries)
		? entries.find((entry) => entry?.active === true)
		: undefined;
	if (active?.state === "success") return signedIn(active.login, active.scopes);
	if (active?.state === "refresh_expired") return SIGNED_OUT;
	if (active?.state === "error" && String(active.error).startsWith("HTTP 401:")) return SIGNED_OUT;
	return UNVERIFIED;
}

function signedIn(login: unknown, scopes: unknown): GithubAuthStatus {
	const status: GithubAuthStatus = { connected: true };
	if (typeof login === "string" && login) status.login = login;
	if (typeof scopes === "string") {
		const parsed = scopes
			.split(",")
			.map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
			.filter(Boolean);
		if (parsed.length > 0) status.scopes = parsed;
	}
	return status;
}

export async function githubAuthStatus(): Promise<GithubAuthStatus> {
	if (process.env.THINKRAIL_GH_OFFLINE === "1") return { connected: false };
	const auth = await probeGhAuth();
	return auth === "missing" ? SIGNED_OUT : auth;
}

export function githubRefresh(): Promise<GithubAuthStatus> {
	return githubAuthStatus();
}

export async function ghSetupProblem(): Promise<GhSetupProblem | null> {
	if (process.env.THINKRAIL_GH_OFFLINE === "1") return null;
	const auth = await probeGhAuth();
	if (auth === "missing") return "missing";
	return auth.connected || auth.unverified ? null : "unauthenticated";
}

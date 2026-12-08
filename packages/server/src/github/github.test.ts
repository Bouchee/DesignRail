import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { GhSetupProblem, GithubAuthStatus } from "@thinkrail/contracts";
import { ghAuthFromJson, ghSetupProblem, githubAuthStatus } from "./github";

const ENV_KEYS = ["THINKRAIL_GH_OFFLINE", "PATH", "CLICOLOR_FORCE", "GH_FORCE_TTY"];
const savedEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
const savedPath = process.env.PATH;
afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const hostEntry = (fields: Record<string, unknown>) =>
	JSON.stringify({
		hosts: {
			"github.com": [
				{
					active: true,
					host: "github.com",
					login: "octocat",
					tokenSource: "keyring",
					gitProtocol: "https",
					...fields,
				},
			],
		},
	});
const SIGNED_IN_JSON = hostEntry({ state: "success", scopes: "gist, read:org, repo, workflow" });
const OFFLINE_JSON = hostEntry({
	state: "error",
	error:
		'Get "https://api.github.com/": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused',
});
const REVOKED_JSON = hostEntry({
	state: "error",
	error: "HTTP 401: Bad credentials (https://api.github.com/)",
});
const NO_ACCOUNT_JSON = '{"hosts":{}}';
const SIGNED_IN: GithubAuthStatus = {
	connected: true,
	login: "octocat",
	scopes: ["gist", "read:org", "repo", "workflow"],
};
const SIGNED_OUT: GithubAuthStatus = { connected: false };
const UNVERIFIED: GithubAuthStatus = { connected: false, unverified: true };

test("THINKRAIL_GH_OFFLINE forces a disconnected status without shelling out", async () => {
	process.env.THINKRAIL_GH_OFFLINE = "1";
	expect(await githubAuthStatus()).toEqual({ connected: false });
});

test("THINKRAIL_GH_OFFLINE suppresses the gh setup probe entirely", async () => {
	process.env.THINKRAIL_GH_OFFLINE = "1";
	expect(await ghSetupProblem()).toBeNull();
});

test("ghAuthFromJson: a refused token refresh signs out; gh's timeout, a 5xx, a GH_TOKEN 401, no active account or non-JSON is unverified", () => {
	expect(ghAuthFromJson(hostEntry({ state: "refresh_expired" }))).toEqual(SIGNED_OUT);
	expect(
		ghAuthFromJson(hostEntry({ state: "timeout", error: "context deadline exceeded" })),
	).toEqual(UNVERIFIED);
	expect(
		ghAuthFromJson(
			hostEntry({ state: "error", error: "HTTP 502: Bad Gateway (https://api.github.com/)" }),
		),
	).toEqual(UNVERIFIED);
	expect(
		ghAuthFromJson(
			hostEntry({
				state: "error",
				tokenSource: "GH_TOKEN",
				error: "non-200 OK status code: 401 Unauthorized",
			}),
		),
	).toEqual(UNVERIFIED);
	expect(ghAuthFromJson(hostEntry({ state: "success", active: false }))).toEqual(UNVERIFIED);
	expect(ghAuthFromJson("not json")).toEqual(UNVERIFIED);
});

type GhReply = { code: number; out?: string };

function writeFakeGh(dir: string, { code, out = "" }: GhReply) {
	const script = [
		"#!/bin/sh",
		'[ "$*" = "auth status --hostname github.com --active --json hosts" ] || exit 2',
		'[ "$CLICOLOR_FORCE" = 0 ] && [ -z "$GH_FORCE_TTY" ] || exit 2',
		`printf '%s\\n' '${out}'`,
		`exit ${code}`,
	];
	writeFileSync(join(dir, "gh"), script.join("\n"), { mode: 0o755 });
}

const cases: [string, GhReply, GhSetupProblem | null, GithubAuthStatus][] = [
	["signed in", { code: 0, out: SIGNED_IN_JSON }, null, SIGNED_IN],
	["no account", { code: 0, out: NO_ACCOUNT_JSON }, "unauthenticated", SIGNED_OUT],
	[
		"explicit sign-out",
		{ code: 1, out: "You are not logged into any GitHub hosts." },
		"unauthenticated",
		SIGNED_OUT,
	],
	["rejected token", { code: 0, out: REVOKED_JSON }, "unauthenticated", SIGNED_OUT],
	["unreachable", { code: 0, out: OFFLINE_JSON }, null, UNVERIFIED],
	["invalid JSON", { code: 0, out: "invalid" }, null, UNVERIFIED],
	["invalid hosts", { code: 0, out: '{"hosts":[]}' }, null, UNVERIFIED],
	["unsupported or failed command", { code: 1 }, null, UNVERIFIED],
];
for (const [name, reply, problem, status] of cases) {
	test.skipIf(process.platform === "win32")(`PR setup and Settings classify ${name}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "trpi-gh-"));
		dirs.push(dir);
		writeFakeGh(dir, reply);
		delete process.env.THINKRAIL_GH_OFFLINE;
		process.env.PATH = dir;
		process.env.CLICOLOR_FORCE = "1";
		process.env.GH_FORCE_TTY = "1";
		expect(await ghSetupProblem()).toBe(problem);
		expect(await githubAuthStatus()).toEqual(status);
	});
}

test.skipIf(process.platform === "win32")("a stalled account check is unverified", async () => {
	const dir = mkdtempSync(join(tmpdir(), "trpi-gh-"));
	dirs.push(dir);
	writeFileSync(join(dir, "gh"), "#!/bin/sh\nexec sleep 30\n");
	chmodSync(join(dir, "gh"), 0o755);
	delete process.env.THINKRAIL_GH_OFFLINE;
	process.env.PATH = `${dir}${delimiter}${savedPath}`;
	jest.useFakeTimers();
	try {
		const status = githubAuthStatus();
		jest.runOnlyPendingTimers();
		jest.useRealTimers();
		expect(await status).toEqual(UNVERIFIED);
	} finally {
		jest.useRealTimers();
	}
});

test("a gh that can't launch: Open PR gets missing, Settings gets a plain sign-out", async () => {
	const empty = mkdtempSync(join(tmpdir(), "trpi-gh-"));
	dirs.push(empty);
	delete process.env.THINKRAIL_GH_OFFLINE;
	process.env.PATH = empty;
	expect(await ghSetupProblem()).toBe("missing");
	expect(await githubAuthStatus()).toEqual(SIGNED_OUT);
});

async function setupProblemAfterPathRepair(gh: GhReply | null): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "trpi-gh-"));
	dirs.push(dir);
	const launchPath = join(dir, "launch-bin");
	const loginPath = join(dir, "login-bin");
	mkdirSync(launchPath);
	mkdirSync(loginPath);
	if (gh !== null) writeFakeGh(loginPath, gh);
	const probe = join(dir, "probe.ts");
	writeFileSync(
		probe,
		`import { ghSetupProblem } from ${JSON.stringify(join(import.meta.dir, "github.ts"))};\n` +
			`process.env.PATH = ${JSON.stringify(`${loginPath}${delimiter}${launchPath}`)};\n` +
			`process.stdout.write(String(await ghSetupProblem()));\n`,
	);
	const env: Record<string, string | undefined> = { ...process.env, PATH: launchPath };
	delete env.THINKRAIL_GH_OFFLINE;
	const child = Bun.spawn([process.execPath, probe], { env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ code, err }).toEqual({ code: 0, err: "" });
	return out;
}

for (const [name, gh, problem] of [
	["signed in", { code: 0, out: SIGNED_IN_JSON }, "null"],
	["signed out", { code: 0, out: NO_ACCOUNT_JSON }, "unauthenticated"],
	["absent", null, "missing"],
] as const) {
	test.skipIf(process.platform === "win32")(
		`ghSetupProblem reads the PATH repaired after launch: gh ${name} -> ${problem}`,
		async () => {
			expect(await setupProblemAfterPathRepair(gh)).toBe(problem);
		},
	);
}

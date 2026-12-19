import { afterEach, expect, test } from "bun:test";
import { applyLocale } from "@thinkrail/locales/react";
import { errorText } from "./errorText";
import { RequestError } from "./requestError";

afterEach(() => applyLocale("en", {}));

test("a known host reason is worded in the interface language with its parameters", async () => {
	const notGit = new RequestError("NOT_GIT", "Not a git repository: /srv/plain", {
		reason: "not-repository",
		params: { path: "/srv/plain" },
	});
	const urlInvalid = new RequestError(
		"PROJECT_CLONE_INVALID",
		"Enter a valid Git repository URL.",
		{
			reason: "url-invalid",
		},
	);
	const destinationExists = new RequestError(
		"PROJECT_CLONE_INVALID",
		"Destination already exists: /srv/taken",
		{
			reason: "destination-exists",
			params: { path: "/srv/taken" },
		},
	);
	expect(errorText(notGit)).toBe("Not a git repository: /srv/plain");
	expect(errorText(destinationExists)).toBe("Destination already exists: /srv/taken");
	await applyLocale("zh-CN", {});
	expect(errorText(notGit)).toBe("不是 Git 仓库：/srv/plain");
	expect(errorText(destinationExists)).toBe("目标路径已存在：/srv/taken");
	await applyLocale("ru", {
		ru: {
			"hostErrors.notGit.notRepository": "Это не Git-репозиторий: {{path}}",
			"hostErrors.projectCloneInvalid.urlInvalid": "Укажите корректный URL Git-репозитория.",
		},
	});
	expect(errorText(notGit)).toBe("Это не Git-репозиторий: /srv/plain");
	expect(errorText(urlInvalid)).toBe("Укажите корректный URL Git-репозитория.");
});

test("a reason the table does not hold for that code keeps the host's message", async () => {
	await applyLocale("ru", {});
	for (const [code, reason] of [
		["NOT_GIT", "future-reason"],
		["NOT_GIT", "constructor"],
		["ALREADY_OPEN", "not-repository"],
	] as const) {
		expect(errorText(new RequestError(code, "The host's own words", { reason }))).toBe(
			"The host's own words",
		);
	}
});

test("a coded error without a detail keeps the host's message", async () => {
	await applyLocale("ru", {});
	expect(errorText(new RequestError("NOT_GIT", "Not a git repository: /srv/old"))).toBe(
		"Not a git repository: /srv/old",
	);
});

test("an uncoded error keeps its message, and nothing at all gives the fallback", async () => {
	await applyLocale("ru", {});
	expect(errorText(new Error("Git clone failed: fatal: unable to access"))).toBe(
		"Git clone failed: fatal: unable to access",
	);
	expect(errorText(undefined, "Could not clone")).toBe("Could not clone");
});

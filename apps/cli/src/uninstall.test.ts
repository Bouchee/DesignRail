import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, posix, resolve, win32 } from "node:path";
import {
	assertSafeDataRemoval,
	parseUninstallArgs,
	parseYesNo,
	RC_BLOCK_BEGIN,
	RC_BLOCK_END,
	resolveUninstallTargets,
	stripRcPathBlock,
} from "./uninstall";

describe("parseUninstallArgs", () => {
	test("defaults to asking about the data dir and confirming", () => {
		expect(parseUninstallArgs([])).toEqual({ yes: false, data: undefined, help: false });
	});

	test("reads the data choice and -y", () => {
		expect(parseUninstallArgs(["--remove-data"]).data).toBe("remove");
		expect(parseUninstallArgs(["--keep-data"]).data).toBe("keep");
		expect(parseUninstallArgs(["-y"]).yes).toBe(true);
		expect(parseUninstallArgs(["--yes", "--remove-data"])).toEqual({
			yes: true,
			data: "remove",
			help: false,
		});
		expect(parseUninstallArgs(["--help"]).help).toBe(true);
	});

	test("rejects a contradictory or unknown flag rather than guessing", () => {
		expect(() => parseUninstallArgs(["--keep-data", "--remove-data"])).toThrow(
			"mutually exclusive",
		);
		expect(() => parseUninstallArgs(["--purge"])).toThrow("Unknown option: --purge");
		expect(parseUninstallArgs(["--keep-data", "--keep-data"]).data).toBe("keep");
	});
});

describe("parseYesNo", () => {
	test("an empty or unrecognized answer keeps the offered default", () => {
		expect(parseYesNo("", false)).toBe(false);
		expect(parseYesNo("  ", true)).toBe(true);
		expect(parseYesNo("maybe", false)).toBe(false);
	});

	test("reads y/yes/n/no in any casing", () => {
		expect(parseYesNo("y", false)).toBe(true);
		expect(parseYesNo(" YES ", false)).toBe(true);
		expect(parseYesNo("N", true)).toBe(false);
		expect(parseYesNo("no", true)).toBe(false);
	});
});

describe("uninstall app state", () => {
	let fixtureRoot: string;
	let fixtureHome: string;
	let fixtureBinary: string;
	let fixturePi: string;
	let fixtureState: string;

	beforeEach(() => {
		fixtureRoot = mkdtempSync(join(tmpdir(), "designrail-uninstall-test-"));
		fixtureHome = join(fixtureRoot, "users", "FixtureHome");
		fixturePi = join(fixtureHome, ".pi");
		fixtureState = join(fixtureHome, "private state ");
		fixtureBinary = join(
			fixtureHome,
			".local",
			"bin",
			process.platform === "win32" ? "DesignRail.exe" : "DesignRail",
		);
		mkdirSync(fixturePi, { recursive: true });
		mkdirSync(fixtureState);
		mkdirSync(dirname(fixtureBinary), { recursive: true });
		writeFileSync(fixtureBinary, "fake installed executable");
		writeFileSync(join(fixturePi, "sessions"), "Pi fixture");
		writeFileSync(join(fixtureState, "projects.json"), "DesignRail fixture");
	});

	afterEach(() => rmSync(fixtureRoot, { recursive: true, force: true }));

	function uninstallFixture(target: string, option: "--remove-data" | "--keep-data") {
		const code = `import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { runUninstall } from ${JSON.stringify(join(import.meta.dir, "uninstall.ts"))};
if (resolve(homedir()) !== resolve(process.env.DESIGNRAIL_TEST_HOME) || /^DesignRail(?:\\.exe)?$/i.test(basename(process.execPath))) {
  throw new Error("Uninstall test did not receive an isolated home and Bun executable");
}
process.exitCode = await runUninstall(process.argv.slice(1), process.env);`;
		return Bun.spawnSync([process.execPath, "--eval", code, "--", "--yes", option], {
			cwd: fixtureRoot,
			env: {
				...process.env,
				DESIGNRAIL_TEST_HOME: fixtureHome,
				HOME: fixtureHome,
				USERPROFILE: fixtureHome,
				ZDOTDIR: fixtureHome,
				XDG_CACHE_HOME: join(fixtureRoot, "cache"),
				THINKRAIL_DATA_DIR: target,
			},
		});
	}

	test("rejects filesystem roots without attempting deletion", () => {
		expect(() => assertSafeDataRemoval(parse(resolve(fixtureRoot)).root, fixtureHome)).toThrow(
			"Refusing to delete app state",
		);
	});

	test.each(["~", "~/..", "~/.pi", "~/.pi/sessions"])(
		"refuses app state removal at %s before touching a disposable install",
		(target) => {
			const result = uninstallFixture(target, "--remove-data");
			expect(result.stderr.toString()).toContain("Refusing to delete app state");
			expect(result.exitCode).toBe(1);
			expect(existsSync(fixtureBinary)).toBe(true);
			expect(existsSync(join(fixturePi, "sessions"))).toBe(true);
		},
	);

	test.skipIf(process.platform === "win32")(
		"checks symlink targets, including missing suffixes",
		() => {
			const alias = join(fixtureRoot, "user-alias");
			symlinkSync(dirname(fixtureHome), alias, "dir");
			const aliasedHome = join(alias, "FixtureHome");
			for (const target of [
				alias,
				aliasedHome,
				join(aliasedHome, ".pi"),
				join(aliasedHome, ".pi", "missing"),
			]) {
				expect(() => assertSafeDataRemoval(target, fixtureHome)).toThrow(
					"Refusing to delete app state",
				);
			}
			expect(() =>
				assertSafeDataRemoval(join(aliasedHome, "new state"), fixtureHome),
			).not.toThrow();
			const result = uninstallFixture(aliasedHome, "--remove-data");
			expect(result.stderr.toString()).toContain("Refusing to delete app state");
			expect(result.exitCode).toBe(1);
			expect(existsSync(fixtureBinary)).toBe(true);
		},
	);

	test.skipIf(process.platform === "win32")(
		"protects Pi's relocated state and its ancestors",
		() => {
			const legacy = join(fixtureRoot, "legacy");
			const actualPi = join(legacy, "pi");
			mkdirSync(legacy);
			renameSync(fixturePi, actualPi);
			symlinkSync(actualPi, fixturePi, "dir");
			for (const target of [legacy, actualPi, join(actualPi, "missing")]) {
				expect(() => assertSafeDataRemoval(target, fixtureHome)).toThrow(
					"Refusing to delete app state",
				);
			}
			expect(() => assertSafeDataRemoval(fixtureState, fixtureHome)).not.toThrow();
		},
	);

	test.skipIf(process.platform === "win32")(
		"reports when uninstall removes a state directory link and keeps its target",
		() => {
			const link = join(fixtureHome, "state link");
			symlinkSync(fixtureState, link, "dir");
			const result = uninstallFixture(link, "--remove-data");
			expect(result.stderr.toString()).toBe("");
			expect(result.exitCode).toBe(0);
			expect(existsSync(link)).toBe(false);
			expect(existsSync(join(fixtureState, "projects.json"))).toBe(true);
			expect(result.stdout.toString()).toContain("Directory link removed. Its target remains.");
			expect(result.stdout.toString()).not.toContain("The workspace worktrees are gone");
		},
	);

	test.each([
		["--keep-data", true],
		["--remove-data", false],
	] as const)("handles %s for a configured state directory", (flag, keepData) => {
		const result = uninstallFixture("~/private state ", flag);
		expect(result.stderr.toString()).toBe("");
		expect(result.exitCode).toBe(0);
		expect(existsSync(fixtureBinary)).toBe(false);
		expect(existsSync(fixtureState)).toBe(keepData);
		expect(existsSync(join(fixtureState, "projects.json"))).toBe(keepData);
		expect(existsSync(join(fixturePi, "sessions"))).toBe(true);
	});
});

describe("resolveUninstallTargets", () => {
	const base = {
		home: "/home/u",
		env: {} as Record<string, string | undefined>,
		execPath: "/usr/bin/bun",
		dataDir: "/home/u/.raildesign",
		stagingRoot: "/home/u/.cache/raildesign",
	};

	test("uses the recorded prefix, and the installers' default without one", () => {
		expect(
			resolveUninstallTargets({
				...base,
				platform: "linux",
				installMeta: { prefix: "/opt/tools" },
			}).binaries,
		).toEqual([posix.join("/opt/tools", "bin", "DesignRail")]);
		expect(
			resolveUninstallTargets({ ...base, platform: "linux", installMeta: {} }).binaries,
		).toEqual([posix.join("/home/u/.local", "bin", "DesignRail")]);
	});

	test("ignores a relative or non-string prefix instead of trusting it", () => {
		for (const prefix of ["relative/dir", "", 7, null]) {
			expect(
				resolveUninstallTargets({ ...base, platform: "linux", installMeta: { prefix } }).binDir,
			).toBe(posix.join("/home/u/.local", "bin"));
		}
	});

	test("adds our own binary when we *are* one — the lost-install.json case", () => {
		expect(
			resolveUninstallTargets({ ...base, platform: "linux", installMeta: {} }).binaries,
		).not.toContain("/usr/bin/bun");
		const targets = resolveUninstallTargets({
			...base,
			platform: "linux",
			execPath: "/opt/elsewhere/bin/DesignRail",
			installMeta: {},
		});
		expect(targets.binaries).toEqual([
			posix.join("/home/u/.local", "bin", "DesignRail"),
			"/opt/elsewhere/bin/DesignRail",
		]);
		expect(
			resolveUninstallTargets({
				...base,
				platform: "linux",
				execPath: posix.join("/home/u/.local", "bin", "DesignRail"),
				installMeta: {},
			}).binaries,
		).toHaveLength(1);
	});

	test("Windows: the .exe name, a rooted recorded prefix, and no rc files", () => {
		const targets = resolveUninstallTargets({
			...base,
			platform: "win32",
			home: "C:\\Users\\u",
			execPath: "D:\\tools\\bin\\DesignRail.exe",
			installMeta: { prefix: "D:\\tools" },
		});
		expect(targets.binaries).toEqual([win32.join("D:/tools", "bin", "DesignRail.exe")]);
		expect(targets.rcFiles).toEqual([]);
		expect(targets.fishFile).toBe("");
	});

	test.each([
		["/c/tools/raildesign", "C:\\tools\\raildesign\\bin\\DesignRail.exe"],
		["/cygdrive/d/tools/raildesign", "D:\\tools\\raildesign\\bin\\DesignRail.exe"],
		["//nas/share/raildesign", "\\\\nas\\share\\raildesign\\bin\\DesignRail.exe"],
	])("normalizes a legacy Windows metadata prefix %s", (prefix, expectedBinary) => {
		const targets = resolveUninstallTargets({
			...base,
			platform: "win32",
			home: "C:\\Users\\u",
			execPath: "C:\\bun\\bun.exe",
			installMeta: { prefix, path_entry_added: false },
		});
		expect(targets.binaries).toEqual([expectedBinary]);
		expect(targets.pathEntryOwned).toBe(false);
	});

	test("the Windows PATH edit is licensed only by install.ps1's own ownership flag", () => {
		const owned = (installMeta: Record<string, unknown>) =>
			resolveUninstallTargets({
				...base,
				platform: "win32",
				home: "C:\\Users\\u",
				installMeta,
			}).pathEntryOwned;
		expect(owned({ prefix: "D:\\tools", path_entry_added: true })).toBe(true);
		expect(owned({ prefix: "D:\\tools", path_entry_added: false })).toBe(false);
		expect(owned({ prefix: "D:\\tools" })).toBe(false);
		expect(owned({})).toBe(false);
		expect(owned({ prefix: "relative\\dir", path_entry_added: true })).toBe(false);
		expect(owned({ path_entry_added: true })).toBe(false);
		expect(owned({ prefix: "D:\\tools", path_entry_added: "yes" })).toBe(false);
	});

	test("Unix never consults the flag — the rc block is its own proof", () => {
		expect(
			resolveUninstallTargets({
				...base,
				platform: "linux",
				installMeta: { prefix: "/opt/tools", path_entry_added: true },
			}).pathEntryOwned,
		).toBe(false);
	});

	test("scans every rc file install.sh could have written, plus $ZDOTDIR", () => {
		const targets = resolveUninstallTargets({
			...base,
			platform: "darwin",
			env: { ZDOTDIR: "/home/u/.config/zsh" },
			installMeta: {},
		});
		expect(targets.rcFiles).toEqual([
			"/home/u/.bashrc",
			"/home/u/.bash_profile",
			"/home/u/.profile",
			"/home/u/.zshrc",
			"/home/u/.config/zsh/.zshrc",
		]);
		expect(targets.fishFile).toBe("/home/u/.config/fish/conf.d/raildesign.fish");
	});

	test("a $ZDOTDIR of $HOME doesn't double-list .zshrc", () => {
		const targets = resolveUninstallTargets({
			...base,
			platform: "linux",
			env: { ZDOTDIR: "/home/u" },
			installMeta: {},
		});
		expect(targets.rcFiles.filter((file) => file.endsWith(".zshrc"))).toEqual(["/home/u/.zshrc"]);
	});
});

describe("stripRcPathBlock", () => {
	const block = `${RC_BLOCK_BEGIN}\nexport PATH="$PATH:/home/u/.local/bin"\n${RC_BLOCK_END}`;

	test("removes the block install.sh appended, blank line included", () => {
		const before = `export EDITOR=vim\n\n${block}\n`;
		expect(stripRcPathBlock(before)).toEqual({
			next: "export EDITOR=vim\n",
			removed: true,
			unterminated: false,
		});
	});

	test("keeps everything around it, and only eats one blank line", () => {
		const before = `a=1\n\n\n${block}\nb=2\n`;
		expect(stripRcPathBlock(before).next).toBe("a=1\n\nb=2\n");
	});

	test("removes a repeated block (an older install left one behind)", () => {
		const result = stripRcPathBlock(`a=1\n${block}\nb=2\n${block}\n`);
		expect(result.next).toBe("a=1\nb=2\n");
		expect(result.removed).toBe(true);
	});

	test("a file without the block is left byte-for-byte alone", () => {
		const before = 'export PATH="$PATH:/home/u/.local/bin"\n';
		expect(stripRcPathBlock(before)).toEqual({
			next: before,
			removed: false,
			unterminated: false,
		});
	});

	test("refuses to rewrite a block with no end marker instead of truncating the file", () => {
		const before = `a=1\n${RC_BLOCK_BEGIN}\nexport PATH="$PATH:/x"\nb=2\n`;
		expect(stripRcPathBlock(before)).toEqual({
			next: before,
			removed: false,
			unterminated: true,
		});
	});
});

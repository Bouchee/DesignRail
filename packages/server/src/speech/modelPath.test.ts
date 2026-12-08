import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { observeLoggedErrors } from "../log";
import { collectStaleModelAliases, prepareModelPath, windowsShortPath } from "./modelPath";

let root: string;
let base: string;
let model: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "speech-model-"));
	const modelDir = join(root, "语音模型");
	mkdirSync(modelDir);
	model = join(modelDir, "模型.gguf");
	writeFileSync(model, "synthetic model");
	base = join(windowsShortPath(root) ?? root, "base");
	mkdirSync(base);
});

afterEach(() => {
	observeLoggedErrors(null);
	rmSync(root, { recursive: true, force: true });
});

function linkAlias() {
	return prepareModelPath(model, {
		platform: "win32",
		bases: [join(root, "missing"), base],
		shortPath: () => null,
	});
}

test("ASCII Windows paths and non-Windows paths are passed through", () => {
	const shortPath = () => {
		throw new Error("unexpected short path lookup");
	};
	const asciiModel = join(base, "model.gguf");
	expect(prepareModelPath(asciiModel, { platform: "win32", shortPath }).path).toBe(asciiModel);
	expect(prepareModelPath(model, { platform: "darwin", shortPath }).path).toBe(model);
	expect(readdirSync(base)).toEqual([]);
});

test("an ASCII short path is used without creating or removing a file", () => {
	const short = join(base, "MODEL.GGU");
	linkSync(model, short);
	const path = prepareModelPath(model, {
		platform: "win32",
		shortPath: () => short,
		bases: [base],
	});
	expect(path.path).toBe(short);
	path.cleanup();
	expect(readdirSync(base)).toEqual(["MODEL.GGU"]);
});

test("a missing base is skipped and the hard link shares the model's file identity", () => {
	const prepared = linkAlias();
	expect(dirname(prepared.path)).toBe(base);
	expect(prepared.path).toMatch(/^[ -~]+$/);
	expect(readFileSync(prepared.path, "utf8")).toBe("synthetic model");
	const alias = lstatSync(prepared.path, { bigint: true });
	const source = lstatSync(model, { bigint: true });
	expect(alias.isSymbolicLink()).toBe(false);
	expect([alias.dev, alias.ino, alias.nlink]).toEqual([source.dev, source.ino, 2n]);
	prepared.cleanup();
	expect(readdirSync(base)).toEqual([]);
	expect(lstatSync(model).nlink).toBe(1);
	expect(readFileSync(model, "utf8")).toBe("synthetic model");
});

test("when alias creation fails the original path and one local code are used", () => {
	const logged: unknown[] = [];
	observeLoggedErrors((_scope, error) => logged.push(error));
	const prepared = prepareModelPath(model, {
		platform: "win32",
		bases: [join(root, "missing")],
		shortPath: () => model,
	});
	expect(prepared.path).toBe(model);
	prepared.cleanup();
	expect(logged).toHaveLength(1);
	expect(logged[0]).toMatchObject({
		code: "SPEECH_MODEL_ALIAS_FAILED",
		message: "no ASCII alias could be made for the model path",
	});
	expect(readFileSync(model, "utf8")).toBe("synthetic model");
});

test("normal cleanup leaves a different file placed at the alias name alone", () => {
	const alias = linkAlias();
	renameSync(alias.path, join(base, "renamed.gguf"));
	writeFileSync(alias.path, "separate file");
	alias.cleanup();
	expect(readFileSync(alias.path, "utf8")).toBe("separate file");
	expect(readFileSync(model, "utf8")).toBe("synthetic model");
});

test("boot cleanup keeps live, new, and unrelated entries", () => {
	const stale = linkAlias().path;
	const live = linkAlias().path;
	const otherHost = live.replace(`speech-${process.pid}-`, `speech-${process.ppid}-`);
	renameSync(live, otherHost);
	const notes = join(base, "notes.gguf");
	writeFileSync(notes, "unrelated");
	const folder = linkAlias().path;
	rmSync(folder);
	mkdirSync(folder);
	const remove = collectStaleModelAliases((owner) => owner === process.pid, { bases: [base] });
	const starting = linkAlias().path;
	remove();
	expect(existsSync(stale)).toBe(false);
	expect(readFileSync(otherHost, "utf8")).toBe("synthetic model");
	expect(readFileSync(starting, "utf8")).toBe("synthetic model");
	expect(readFileSync(notes, "utf8")).toBe("unrelated");
	expect(lstatSync(folder).isDirectory()).toBe(true);
	expect(readFileSync(model, "utf8")).toBe("synthetic model");
});

test.skipIf(process.platform === "win32")("boot cleanup skips symlinks", () => {
	const alias = linkAlias().path;
	rmSync(alias);
	symlinkSync(model, alias);
	collectStaleModelAliases(() => true, { bases: [base] })();
	expect(lstatSync(alias).isSymbolicLink()).toBe(true);
	expect(readFileSync(model, "utf8")).toBe("synthetic model");
});

test.skipIf(process.platform !== "win32")(
	"the native short-path lookup resolves existing names",
	() => {
		const short = windowsShortPath(model);
		expect(short).not.toBeNull();
		expect(realpathSync.native(short ?? "").toLowerCase()).toBe(
			realpathSync.native(model).toLowerCase(),
		);
		expect(windowsShortPath(join(root, "missing"))).toBeNull();
		const prepared = prepareModelPath(model, { bases: [base] });
		expect(prepared.path).toMatch(/^[ -~]+$/);
		expect(readFileSync(prepared.path, "utf8")).toBe("synthetic model");
		prepared.cleanup();
		expect(readdirSync(base)).toEqual([]);
	},
);

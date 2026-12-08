import { dlopen, FFIType, ptr } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { type BigIntStats, linkSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { CodedError } from "@thinkrail/shared/codedError";
import { logger } from "../log";

const log = logger("speech");
const ALIAS_PREFIX = "designrail-speech-";
const ALIAS_NAME =
	/^designrail-speech-([1-9]\d*)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.gguf$/;
const noCleanup = () => {};

export interface PreparedModelPath {
	path: string;
	cleanup: () => void;
}

interface AliasOptions {
	bases?: readonly (string | undefined)[];
	shortPath?: (path: string) => string | null;
}

function isAscii(path: string): boolean {
	for (let index = 0; index < path.length; index += 1) {
		if (path.charCodeAt(index) > 0x7f) return false;
	}
	return true;
}

export function windowsShortPath(path: string): string | null {
	if (process.platform !== "win32") return null;
	try {
		const kernel = dlopen("kernel32.dll", {
			GetShortPathNameW: {
				args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
				returns: FFIType.u32,
			},
		});
		try {
			const input = Buffer.from(`${path}\0`, "utf16le");
			const required = kernel.symbols.GetShortPathNameW(ptr(input), null, 0);
			if (!required) return null;
			const output = Buffer.alloc(required * 2);
			const size = kernel.symbols.GetShortPathNameW(ptr(input), ptr(output), required);
			return size && size < required ? output.toString("utf16le", 0, size * 2) : null;
		} finally {
			kernel.close();
		}
	} catch {
		return null;
	}
}

function asciiBases({ bases, shortPath = windowsShortPath }: AliasOptions): Set<string> {
	const ascii = new Set<string>();
	for (const base of bases ?? [tmpdir(), process.env.ProgramData, process.env.PUBLIC]) {
		if (!base || !isAbsolute(base)) continue;
		const candidate = isAscii(base) ? base : shortPath(base);
		if (candidate && isAscii(candidate)) ascii.add(candidate);
	}
	return ascii;
}

function fileIdentity(path: string): BigIntStats | null {
	try {
		const info = lstatSync(path, { bigint: true });
		if (info.isFile()) return info;
	} catch {}
	return null;
}

function unlinkAlias(path: string, original: BigIntStats): void {
	const current = fileIdentity(path);
	if (current?.dev !== original.dev || current.ino !== original.ino) return;
	try {
		unlinkSync(path);
	} catch {}
}

export function prepareModelPath(
	modelPath: string,
	options: AliasOptions & { platform?: NodeJS.Platform } = {},
): PreparedModelPath {
	const original = { path: modelPath, cleanup: noCleanup };
	if ((options.platform ?? process.platform) !== "win32" || isAscii(modelPath)) return original;

	const short = (options.shortPath ?? windowsShortPath)(modelPath);
	if (short && isAscii(short)) return { path: short, cleanup: noCleanup };

	const identity = fileIdentity(modelPath);
	if (identity) {
		for (const base of asciiBases(options)) {
			const alias = join(base, `${ALIAS_PREFIX}${process.pid}-${randomUUID()}.gguf`);
			try {
				linkSync(modelPath, alias);
				return { path: alias, cleanup: () => unlinkAlias(alias, identity) };
			} catch {}
		}
	}
	log.warn(
		"the speech model path has no ASCII alias",
		new CodedError("SPEECH_MODEL_ALIAS_FAILED", "no ASCII alias could be made for the model path"),
	);
	return original;
}

/** Capture before orphan processes stop, so aliases created during that wait are never cleanup targets. */
export function collectStaleModelAliases(
	isStaleOwner: (owner: number) => boolean,
	options: AliasOptions = {},
): () => void {
	const aliases = new Map<string, BigIntStats>();
	for (const base of asciiBases(options)) {
		let names: string[];
		try {
			names = readdirSync(base);
		} catch {
			continue;
		}
		for (const name of names) {
			const owner = ALIAS_NAME.exec(name)?.[1];
			if (!owner || !isStaleOwner(Number(owner))) continue;
			const path = join(base, name);
			const identity = fileIdentity(path);
			if (identity) aliases.set(path, identity);
		}
	}
	return () => {
		for (const [path, identity] of aliases) unlinkAlias(path, identity);
	};
}

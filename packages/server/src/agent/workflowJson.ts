import { z } from "zod";
export const exactJson = JSON as typeof JSON & {
	parse(
		source: string,
		revive: (key: string, value: unknown, context?: { source: string }) => unknown,
	): unknown;
	rawJSON(source: string): unknown;
	isRawJSON(value: unknown): boolean;
};

export function parseWithExactNumbers(
	raw: string,
	validate?: (value: number, source: string) => void,
) {
	return exactJson.parse(raw, (_key: string, value: unknown, context?: { source: string }) => {
		if (typeof value !== "number") return value;
		if (!context) throw new Error("Exact number source unavailable");
		validate?.(value, context.source);
		return exactJson.rawJSON(context.source);
	});
}

export function inlineObject(raw: string) {
	try {
		const value = parseWithExactNumbers(raw, (number, source) => {
			// The MCP service reads decimal and exponent literals as binary64, but preserves integers.
			if (!/[.eE]/u.test(source)) return;
			const digits = (literal: string) =>
				literal
					.split(/[eE]/u, 1)[0]
					?.replace(/[-.]/gu, "")
					.replace(/^0+|0+$/gu, "");
			if (!Number.isFinite(number) || digits(String(number)) !== digits(source)) throw new Error();
		});
		return z.looseObject({}).parse(value);
	} catch (error) {
		if (error instanceof SyntaxError)
			throw new Error(
				"Invalid JSON syntax. Check braces, brackets, quotes and commas before resubmitting.",
			);
		throw new Error("Use a JSON object with losslessly transferable numbers");
	}
}

// The scheme host serializes a bounded issue list inside error.message or missing[0].
export function schemeIssues(raw: unknown) {
	if (typeof raw !== "string") return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.flatMap((value) => {
		const item = z
			.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/), path: z.string() })
			.safeParse(value);
		return item.success ? [item.data] : [];
	});
}

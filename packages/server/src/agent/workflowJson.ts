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

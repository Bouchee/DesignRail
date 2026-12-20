import { type ToolInputParameters, type ToolOptions, tool } from "@openai/agents";
import { z } from "zod";

// SDK redaction removes the original error. Revalidate only rejected arguments, never execute them.
const schemas = new WeakMap<object, z.ZodType | null>();
export function workflowTool<P extends ToolInputParameters>(options: ToolOptions<P>) {
	const registered = tool(options);
	schemas.set(registered, options.parameters instanceof z.ZodType ? options.parameters : null);
	return registered;
}

export function workflowInputHint(candidate: object, input: string) {
	const schema = schemas.get(candidate);
	if (schema === undefined) return;
	let value: unknown;
	try {
		value = JSON.parse(input);
	} catch {
		return "参数必须是有效的 JSON 对象。";
	}
	if (!schema) return "请按工具的参数结构提交 JSON 对象。";
	const result = schema.safeParse(value);
	if (result.success) return "请按工具的参数结构提交 JSON 对象。";
	const fields = result.error.issues.slice(0, 6).map((issue) => {
		const path = issue.path.join(".") || "参数";
		const expected =
			issue.code === "invalid_type"
				? issue.expected
				: issue.code === "invalid_value"
					? issue.values.join(" | ")
					: issue.code === "invalid_format"
						? issue.format
						: issue.code === "unrecognized_keys"
							? `unrecognized_keys: ${issue.keys.join(" / ")}`
							: issue.code;
		return [path, expected].join(" → ");
	});
	return `请修正参数：${fields.join("，")}`;
}

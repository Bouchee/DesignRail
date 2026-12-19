import { spyOn } from "bun:test";
import * as tools from "./sdkTools";

// Exercise approval checkpoint recovery with a command whose effects can be counted.
export function requireBashApproval() {
	const original = tools.workspaceTools;
	return spyOn(tools, "workspaceTools").mockImplementation((grant, sandbox) => {
		const result = original(grant, sandbox);
		if (!sandbox)
			for (const tool of result) if (tool.name === "bash") tool.needsApproval = async () => true;
		return result;
	});
}

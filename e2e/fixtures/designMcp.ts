import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { E2E_DATA_DIR } from "./paths";

export function installDesignMcp(bundle: string, skills: readonly string[], installed: string[]) {
	mkdirSync(join(E2E_DATA_DIR, "skills"), { recursive: true });
	for (const folder of [
		...skills.map((name) => join("skills", name)),
		"distribution",
		"design-mcp",
	]) {
		const target = join(E2E_DATA_DIR, folder);
		mkdirSync(target);
		installed.push(target);
		cpSync(join(bundle, folder), target, { recursive: true, force: false, errorOnExist: true });
	}
}

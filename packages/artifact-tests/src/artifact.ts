import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { binaryArtifactName } from "@thinkrail/cli/artifact";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

export function binaryArtifactPath(explicit?: string): string {
	return resolve(explicit ?? join(repoRoot, "apps", "cli", "dist", binaryArtifactName()));
}

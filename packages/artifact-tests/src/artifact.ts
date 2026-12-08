import { join, resolve } from "node:path";
import { binaryArtifactName } from "@thinkrail/cli/artifact";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");

export function binaryArtifactPath(explicit?: string): string {
	return resolve(explicit ?? join(repoRoot, "apps", "cli", "dist", binaryArtifactName()));
}

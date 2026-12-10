import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { binaryArtifactPath } from "@thinkrail/artifact-tests";
import { artifactHostEnvironment, artifactPlaywrightConfig } from "./artifactPlaywright";
import { E2E_BINARY_CACHE, E2E_BINARY_PORT } from "./fixtures/paths";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const binary = binaryArtifactPath(process.env.THINKRAIL_E2E_BINARY);
if (!existsSync(binary)) {
	throw new Error(`binary not found at ${binary} — run \`bun run build:binary\` first.`);
}
const origin = `http://localhost:${E2E_BINARY_PORT}`;

export default defineConfig({
	...artifactPlaywrightConfig("binary", origin, true),
	webServer: {
		command: `"${binary}" --no-open`,
		cwd: rootDir,
		url: `${origin}/health`,
		reuseExistingServer: false,
		timeout: 120_000,
		env: {
			...artifactHostEnvironment(E2E_BINARY_CACHE),
			THINKRAIL_PORT: String(E2E_BINARY_PORT),
		},
	},
});

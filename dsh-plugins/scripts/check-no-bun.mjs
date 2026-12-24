import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORBIDDEN = [
	{ name: "Bun global", pattern: /\bBun\./ },
	{ name: "bun-pty import", pattern: /bun-pty/ },
	{ name: "bun module import", pattern: /from\s+["']bun["']/ },
];

function walk(dir, out = []) {
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walk(full, out);
		else if (/\.(?:js|mjs|cjs|ts|tsx|jsx)$/.test(name)) out.push(full);
	}
	return out;
}

const files = [
	...walk(join(root, "packages/dsh-designrail-backend/lib")),
	...walk(join(root, "packages/dsh-designrail-frontend/src")),
	...walk(join(root, "packages/dsh-designrail-frontend/lib")),
];

const violations = [];
for (const file of files) {
	const text = readFileSync(file, "utf8");
	for (const rule of FORBIDDEN) {
		if (rule.pattern.test(text)) violations.push(`${file}: ${rule.name}`);
	}
}

if (violations.length > 0) {
	console.error("Forbidden Bun references found:\n" + violations.join("\n"));
	process.exit(1);
}
console.log(`check-no-bun: ${files.length} production files clean`);

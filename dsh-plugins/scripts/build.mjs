import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const feDir = join(root, "packages/dsh-designrail-frontend");
const tokensCss = readFileSync(join(feDir, "src/client/tokens.css"), "utf8");
const cssSource = `${tokensCss}\n${readFileSync(join(feDir, "src/client/workbench.module.css"), "utf8")}`;

// Deterministic CSS Modules compiler (single stylesheet, local class scoping).
const hash = createHash("sha256")
	.update("dsh-designrail-frontend/workbench.module.css")
	.digest("hex")
	.slice(0, 6);
const classMap = {};
const compiledCss = cssSource
	.replace(/\/\*[\s\S]*?\*\//g, "")
	.replace(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g, (_match, name) => {
		const scoped = `dr_${hash}_${name}`;
		classMap[name] = scoped;
		return `.${scoped}`;
	});

const clientEntry = readFileSync(join(feDir, "src/client/entry.js"), "utf8");
const outDir = join(feDir, "lib");
mkdirSync(outDir, { recursive: true });

const bundle = `window.__ModuleLoader__.load({
  id: "dsh-designrail-frontend",
  factory: require => {
    const module = { exports: {} };
    const exports = module.exports;
    const CSS = ${JSON.stringify(classMap)};
    ${clientEntry}
    return module.exports;
  },
  meta: () => ({
    stylesheets: {
      "src/client/workbench.module.css": {
        text: () => ${JSON.stringify(compiledCss)}
      }
    }
  })
});
`;

writeFileSync(join(outDir, "client.js"), bundle, "utf8");
console.log(
	`Built packages/dsh-designrail-frontend/lib/client.js (${Buffer.byteLength(bundle)} bytes, ${Object.keys(classMap).length} CSS classes)`,
);

import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { designCatalogVersion } from "./designMcp";
import { admissionContextFor } from "./skillAdmission";
import { createWorkflowHost } from "./workflowHost";

const server = `import {createInterface} from "node:readline";
import {appendFileSync,existsSync} from "node:fs";
if(process.argv[2]!=="--project" || process.argv[3]!==process.cwd()) process.exit(1);
appendFileSync("starts",process.pid+"\\n");
for await (const line of createInterface({input:process.stdin})){
 const {method,id,params}=JSON.parse(line);
 if(id===undefined)continue;
 appendFileSync("calls",method+"\\n");
 while(existsSync(method==="initialize"?"hold-init":"hold-call")&&method!=="tools/list")await Bun.sleep(5);
 const data={ok:true,outcome_kind:"ok",catalog_version:"${designCatalogVersion}",available:["design_capabilities"],missing:[]};
 const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"test",version:"1"}}:
 method==="tools/list"?{tools:[{name:"design_capabilities",inputSchema:{type:"object"},annotations:{readOnlyHint:true}}]}:
 {structuredContent:data,content:[{type:"text",text:JSON.stringify(data)}]};
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}`;

for (const mode of ["reuse", "connect abort", "call abort", "revoke", "EOF"]) {
	test.skipIf(process.platform === "win32")(
		`engineering MCP ${mode} releases the owned process without replay`,
		async () => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "design lifecycle-")));
			const cwd = join(root, "project");
			const previous = process.env.THINKRAIL_DATA_DIR;
			process.env.THINKRAIL_DATA_DIR = root;
			mkdirSync(cwd);
			mkdirSync(join(root, "design-mcp"));
			writeFileSync(join(root, "server.mjs"), server);
			writeFileSync(
				join(root, "design-mcp/design-mcp"),
				`#!/bin/sh\nexec "${process.execPath}" "${root}/server.mjs" "$@"\n`,
				{ mode: 0o700 },
			);
			const grantController = new AbortController();
			const callController = new AbortController();
			const grant = {
				cwd,
				workspaceId: "project",
				signal: grantController.signal,
				assertActive() {
					grantController.signal.throwIfAborted();
				},
			};
			let trusted = true;
			const host = createWorkflowHost(
				grant,
				{
					...grant,
					admission: () => ({ ...admissionContextFor(undefined), resourceTrusted: trusted }),
				},
				true,
			);
			const read = () => host.readDesign("design_capabilities", callController.signal);
			const lines = (name: string) =>
				existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), "utf8").trim().split("\n") : [];
			const connecting = mode === "connect abort";
			try {
				if (mode === "reuse") {
					await read();
					await read();
				} else {
					const hold = join(cwd, connecting ? "hold-init" : "hold-call");
					writeFileSync(hold, "");
					const pending = read();
					const outcome = pending.catch((error) => error);
					const until = Date.now() + 3000;
					while (!lines("calls").includes(connecting ? "initialize" : "tools/call")) {
						if (Date.now() > until) throw new Error("No MCP request");
						await Bun.sleep(10);
					}
					if (connecting) grantController.abort();
					else if (mode === "call abort") callController.abort();
					else if (mode === "EOF") process.kill(Number(lines("starts")[0]), "SIGKILL");
					else {
						trusted = false;
						rmSync(hold);
					}
					expect(await outcome).toBeInstanceOf(Error);
				}
				await host.closeDesign();
				await host.closeDesign();
				expect(lines("starts")).toHaveLength(1);
				expect(lines("calls").filter((x) => x === "tools/call")).toHaveLength(
					connecting ? 0 : mode === "reuse" ? 2 : 1,
				);
				expect(() => process.kill(Number(lines("starts")[0]), 0)).toThrow();
			} finally {
				grantController.abort();
				await host.closeDesign();
				if (previous === undefined) delete process.env.THINKRAIL_DATA_DIR;
				else process.env.THINKRAIL_DATA_DIR = previous;
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

import { afterEach, beforeEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "@thinkrail/contracts";
import { removeTree } from "@thinkrail/shared/removeTree";
import { saveWorkspaces } from "../persistence";
import * as terminal from "../terminal";
import { getWorkspace, setWorkspacePublisher } from "../workspaces";
import { handleRequest } from "./handlers";

const FOCUS_IN = "\u001b[I";
const FOCUS_OUT = "\u001b[O";
const context = { clientKey: "terminal-activity-client" };
let dataDir: string;
let savedDataDir: string | undefined;
let workspace: Workspace;
let updates: number;

beforeEach(() => {
	savedDataDir = process.env.THINKRAIL_DATA_DIR;
	dataDir = mkdtempSync(join(tmpdir(), "designrail-terminal-activity-"));
	process.env.THINKRAIL_DATA_DIR = dataDir;
	workspace = {
		id: randomUUID(),
		projectId: "terminal-activity-project",
		name: "Parked work",
		branch: "parked-work",
		baseBranch: "main",
		worktreePath: dataDir,
		lastActiveAt: 1,
		settledOverride: "settled",
		settledAt: 2,
	};
	saveWorkspaces([workspace]);
	updates = 0;
	setWorkspacePublisher(() => {
		updates++;
	});
});

afterEach(() => {
	setWorkspacePublisher(null);
	if (savedDataDir === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = savedDataDir;
	removeTree(dataDir);
});

test.each([
	["focus in", FOCUS_IN, true, false],
	["focus out", FOCUS_OUT, true, false],
	["consecutive focus reports", FOCUS_IN + FOCUS_OUT, true, false],
	["empty input", "", true, false],
	["typing", "work", true, true],
	["mixed focus and typing", `${FOCUS_IN}work\r${FOCUS_OUT}`, true, true],
	["partial focus report", "\u001b[", true, true],
	["arrow key", "\u001b[A", true, true],
	["displaced input", "work", false, false],
] as const)(
	"terminal.write preserves %s and attributes activity",
	async (_name, data, accepted, active) => {
		const write = spyOn(terminal, "writeTerminal").mockReturnValue(accepted ? workspace.id : null);
		onTestFinished(() => write.mockRestore());
		const before = getWorkspace(workspace.id);
		expect(await handleRequest("terminal.write", { id: "fixture-pty", data }, context)).toEqual({
			ok: true,
		});
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith("fixture-pty", data, context.clientKey);

		const after = getWorkspace(workspace.id);
		if (active) {
			expect(after.lastActiveAt).toBeGreaterThan(1);
			expect(after.settledOverride).toBeUndefined();
			expect(after.settledAt).toBeUndefined();
			expect(updates).toBe(1);
		} else {
			expect(after).toEqual(before);
			expect(updates).toBe(0);
		}
	},
);

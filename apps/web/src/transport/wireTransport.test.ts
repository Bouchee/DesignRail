import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	CHANGE_MUTATIONS_PROTOCOL_VERSION,
	HOST_UPDATE_RUN_PROTOCOL_VERSION,
	KEYBINDINGS_PROTOCOL_VERSION,
	PLAN_REVIEW_SUBAGENT_PROTOCOL_VERSION,
	PLAN_SUMMARY_GENERATION_PROTOCOL_VERSION,
	type Project,
	REVIEW_RICH_ANCHORS_PROTOCOL_VERSION,
	type SessionStateRecord,
	USER_THEMES_PROTOCOL_VERSION,
	type Workspace,
} from "@thinkrail/contracts";
import type { LoginState } from "../auth";
import { EMPTY_RUNTIME, useAppStore } from "../store";
import * as wireTransport from "./wireTransport";
import {
	applyWorkspaceListRefresh,
	mergeSessionStateRecords,
	supportsChangeMutations,
	supportsHostUpdateRun,
	supportsKeybindings,
	supportsPlanReview,
	supportsPlanSummaryGeneration,
	supportsRichAnchors,
	supportsUserThemes,
	updateKeybindings,
} from "./wireTransport";

test("tool responses bind the exact current run, interaction, revision and call", async () => {
	const requests: [string, unknown][] = [];
	const transport = {
		request: (method: string, params: unknown) => {
			requests.push([method, params]);
			return Promise.resolve({ ok: true });
		},
	} as unknown as ReturnType<typeof wireTransport.getTransport>;
	const spy = spyOn(wireTransport, "getTransport").mockReturnValue(transport);
	const previous = useAppStore.getState().sessions;
	try {
		useAppStore.setState({
			sessions: {
				question: {
					...EMPTY_RUNTIME,
					hostState: {
						execution: "idle",
						runId: "run-1",
						completion: null,
						completionUnread: false,
						queuedCount: 0,
						backgroundWork: false,
						needsInput: {
							kind: "tool-response",
							toolCallId: "call-1",
							interactionId: "interaction-1",
							runId: "run-1",
							revision: 3,
						},
					},
				},
			},
		});
		const response = { answers: ["yes"] };
		await wireTransport.respondToTool("question", "call-1", response);
		expect(requests).toEqual([
			[
				"session.respondToTool",
				{
					sessionId: "question",
					toolCallId: "call-1",
					response,
					runId: "run-1",
					interactionId: "interaction-1",
					revision: 3,
				},
			],
		]);
		await expect(wireTransport.respondToTool("question", "another-call", response)).rejects.toThrow(
			"no longer accepts",
		);
		await expect(
			wireTransport.respondToTool("another-session", "call-1", response),
		).rejects.toThrow("no longer accepts");
		expect(requests).toHaveLength(1);
	} finally {
		spy.mockRestore();
		useAppStore.setState({ sessions: previous });
	}
});

test("user theme files are read only from a host at or beyond their capability version", () => {
	expect(supportsUserThemes(USER_THEMES_PROTOCOL_VERSION)).toBe(true);
	expect(supportsUserThemes(USER_THEMES_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsUserThemes(null)).toBe(false);
});

test("keybindings are written only to a host at or beyond their capability version", () => {
	expect(supportsKeybindings(KEYBINDINGS_PROTOCOL_VERSION)).toBe(true);
	expect(supportsKeybindings(KEYBINDINGS_PROTOCOL_VERSION + 1)).toBe(true);
	expect(supportsKeybindings(KEYBINDINGS_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsKeybindings(null)).toBe(false);
});

describe("updateKeybindings", () => {
	const requests: [string, unknown][] = [];
	let spy: ReturnType<typeof spyOn> | null = null;
	beforeEach(() => {
		requests.length = 0;
		const transport = {
			request: (method: string, params: unknown) => {
				requests.push([method, params]);
				return Promise.resolve({});
			},
		} as unknown as ReturnType<typeof wireTransport.getTransport>;
		spy = spyOn(wireTransport, "getTransport").mockReturnValue(transport);
		useAppStore.setState({ keybindingOverrides: {} });
	});
	afterEach(() => {
		spy?.mockRestore();
		useAppStore.setState({ protocolVersion: null, keybindingOverrides: {} });
	});

	test("refuses an older host without sending anything", async () => {
		useAppStore.setState({ protocolVersion: KEYBINDINGS_PROTOCOL_VERSION - 1 });
		expect(await updateKeybindings({ "search.open": ["Mod+Alt+KeyS"] })).toBe(false);
		expect(requests).toEqual([]);
	});

	test("sends the whole map as one settings update and leaves the store to the broadcast", async () => {
		useAppStore.setState({ protocolVersion: KEYBINDINGS_PROTOCOL_VERSION });
		const keybindings = { "search.open": ["Mod+Alt+KeyS"], "tab.close": [] };
		expect(await updateKeybindings(keybindings)).toBe(true);
		expect(requests).toEqual([["settings.update", { config: { keybindings } }]]);
		expect(useAppStore.getState().keybindingOverrides).toEqual({});
	});
});

test("host update execution is offered only by a host at or beyond the v70 capability", () => {
	expect(supportsHostUpdateRun(HOST_UPDATE_RUN_PROTOCOL_VERSION)).toBe(true);
	expect(supportsHostUpdateRun(HOST_UPDATE_RUN_PROTOCOL_VERSION + 1)).toBe(true);
	expect(supportsHostUpdateRun(HOST_UPDATE_RUN_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsHostUpdateRun(null)).toBe(false);
});

test("change mutations are offered only by a host at or beyond their capability version", () => {
	expect(supportsChangeMutations(CHANGE_MUTATIONS_PROTOCOL_VERSION)).toBe(true);
	expect(supportsChangeMutations(CHANGE_MUTATIONS_PROTOCOL_VERSION + 1)).toBe(true);
	expect(supportsChangeMutations(CHANGE_MUTATIONS_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsChangeMutations(null)).toBe(false);
});

test("rich review anchors are authored only against a host that preserves them", () => {
	expect(supportsRichAnchors(REVIEW_RICH_ANCHORS_PROTOCOL_VERSION)).toBe(true);
	expect(supportsRichAnchors(REVIEW_RICH_ANCHORS_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsRichAnchors(null)).toBe(false);
});

test("plan review is offered only by a host at or beyond the v67 capability", () => {
	expect(supportsPlanReview(PLAN_REVIEW_SUBAGENT_PROTOCOL_VERSION)).toBe(true);
	expect(supportsPlanReview(PLAN_REVIEW_SUBAGENT_PROTOCOL_VERSION + 1)).toBe(true);
	expect(supportsPlanReview(PLAN_REVIEW_SUBAGENT_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsPlanReview(null)).toBe(false);
});

test("auto plan-summary is requested only from a host at or beyond the v69 capability", () => {
	expect(supportsPlanSummaryGeneration(PLAN_SUMMARY_GENERATION_PROTOCOL_VERSION)).toBe(true);
	expect(supportsPlanSummaryGeneration(PLAN_SUMMARY_GENERATION_PROTOCOL_VERSION + 1)).toBe(true);
	// A pre-v69 host serves no todo.generateSummary, so a new client must not issue the request.
	expect(supportsPlanSummaryGeneration(PLAN_SUMMARY_GENERATION_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsPlanSummaryGeneration(null)).toBe(false);
});

function record(sessionId: string, completionId: string): SessionStateRecord {
	return {
		sessionId,
		workspaceId: "workspace",
		projectId: "project",
		state: {
			execution: "idle",
			runId: `run:${sessionId}`,
			needsInput: null,
			completion: { completionId, outcome: "succeeded" },
			completionUnread: true,
			queuedCount: 0,
			backgroundWork: false,
		},
	};
}

test("buffered state replaces its stale snapshot row before activation binding", () => {
	const other = record("other", "completion:other");
	expect(
		mergeSessionStateRecords(
			[record("target", "completion:old"), other],
			[record("target", "completion:newer"), record("target", "completion:latest")],
		),
	).toEqual([record("target", "completion:latest"), other]);
});

describe("the reconnect workspace list refresh", () => {
	const project = (id: string): Project => ({
		id,
		name: id,
		path: `/repos/${id}`,
		slug: id,
		lastOpened: 0,
	});
	const workspace = (id: string, name = id): Workspace => ({
		id,
		projectId: "p1",
		name,
		branch: id,
		baseBranch: "main",
		worktreePath: `/worktrees/${id}`,
	});
	const initial = useAppStore.getInitialState();
	beforeEach(() => useAppStore.setState(initial, true));
	afterEach(() => useAppStore.setState(initial, true));

	function delayedLists() {
		const pending: Array<(rows: Workspace[]) => void> = [];
		const transport = {
			request: () => new Promise<Workspace[]>((resolve) => pending.push(resolve)),
		} as unknown as ReturnType<typeof wireTransport.getTransport>;
		const spy = spyOn(wireTransport, "getTransport").mockReturnValue(transport);
		useAppStore.setState({ status: "connected", connectionGeneration: 1 });
		return {
			load: () =>
				wireTransport.loadWorkspaceRows("p1", (rows) =>
					useAppStore.getState().setWorkspaces("p1", rows, { withoutStats: true }),
				),
			reply: (index: number, rows: Workspace[]) => {
				const resolve = pending[index];
				if (!resolve) throw new Error("no such pending list");
				resolve(rows);
			},
			restore: () => spy.mockRestore(),
		};
	}

	test("stats from superseded requests and prior connections cannot replace newer stats", async () => {
		const lists = delayedLists();
		const row = workspace("w1");
		try {
			const first = lists.load();
			lists.reply(0, [row]);
			await first;
			const second = lists.load();
			lists.reply(2, [row]);
			await second;
			lists.reply(3, [{ ...row, diffStats: { added: 8, removed: 2 } }]);
			await Promise.resolve();
			lists.reply(1, [{ ...row, diffStats: { added: 99, removed: 0 } }]);
			await Promise.resolve();
			expect(useAppStore.getState().workspaces.p1?.[0]?.diffStats?.added).toBe(8);
			const third = lists.load();
			lists.reply(4, [row]);
			await third;
			useAppStore.setState({ connectionGeneration: 2 });
			lists.reply(5, [row]);
			await Promise.resolve();
			expect(useAppStore.getState().workspaces.p1?.[0]?.diffStats?.added).toBe(8);
		} finally {
			lists.restore();
		}
	});

	test.each([{ branch: "other" }, { diffBase: "release" }])(
		"a changed comparison rejects stats carrying either the old or the new snapshot (%j)",
		async (changed) => {
			const lists = delayedLists();
			const row = workspace("w1");
			try {
				for (const [index, response] of [row, { ...row, ...changed }].entries()) {
					const read = lists.load();
					lists.reply(index * 2, [row]);
					await read;
					useAppStore.getState().updateWorkspace({ ...row, ...changed });
					lists.reply(index * 2 + 1, [{ ...response, diffStats: { added: 1, removed: 0 } }]);
					await Promise.resolve();
					expect(useAppStore.getState().workspaces.p1?.[0]).toEqual({ ...row, ...changed });
				}
			} finally {
				lists.restore();
			}
		},
	);

	test("a delayed light list cannot undo a pushed rename or restore a removed row", async () => {
		const lists = delayedLists();
		const row = workspace("w1");
		const removed = workspace("w2");
		try {
			useAppStore.setState({ workspaces: { p1: [row, removed, workspace("missed-removal")] } });
			const read = lists.load();
			useAppStore.getState().updateWorkspace({ ...row, name: "renamed" });
			useAppStore.getState().applyWorkspaceRemoved("p1", removed.id);
			lists.reply(0, [row, removed]);
			expect(await read).toEqual([{ ...row, name: "renamed" }]);
			lists.reply(1, [row, removed]);
			await Promise.resolve();
			expect(useAppStore.getState().workspaces.p1).toEqual([{ ...row, name: "renamed" }]);
		} finally {
			lists.restore();
		}
	});

	test("retires rows the host no longer lists and refreshes the ones it still does", () => {
		useAppStore.setState({
			projects: [project("p1")],
			workspaces: { p1: [workspace("w1"), workspace("w2"), workspace("w3")] },
		});
		applyWorkspaceListRefresh(
			"p1",
			["w1", "w2", "w3"],
			[workspace("w1", "renamed"), workspace("w3")],
		);
		const state = useAppStore.getState();
		expect(state.workspaces.p1?.map((row) => [row.id, row.name])).toEqual([
			["w1", "renamed"],
			["w3", "w3"],
		]);
		expect(state.removedWorkspaceIds.w2).toBe(true);
	});

	test("keeps rows that arrived after the read was sent and adds none of its own", () => {
		useAppStore.setState({
			projects: [project("p1")],
			workspaces: { p1: [workspace("w1"), workspace("w-pushed")] },
		});
		applyWorkspaceListRefresh("p1", ["w1"], [workspace("w1"), workspace("w-unknown")]);
		const state = useAppStore.getState();
		expect(state.workspaces.p1?.map((row) => row.id)).toEqual(["w1", "w-pushed"]);
		expect(state.removedWorkspaceIds["w-pushed"]).toBeUndefined();
	});

	test("adds the chats the Chats container lists that this surface does not hold, never one it saw removed", () => {
		const chat = (id: string): Workspace => ({ ...workspace(id), kind: "chat", branch: "" });
		useAppStore.setState({
			projects: [{ ...project("p1"), kind: "chats" }],
			workspaces: { p1: [chat("c-held"), chat("c-gone")] },
		});
		useAppStore.getState().applyWorkspaceRemoved("p1", "c-deleted-here");
		applyWorkspaceListRefresh(
			"p1",
			["c-held", "c-gone"],
			[chat("c-held"), chat("c-elsewhere"), chat("c-deleted-here")],
		);
		const state = useAppStore.getState();
		expect(state.workspaces.p1?.map((row) => row.id)).toEqual(["c-held", "c-elsewhere"]);
		expect(state.removedWorkspaceIds["c-gone"]).toBe(true);
	});

	test("ignores a reply for a project that closed meanwhile", () => {
		useAppStore.setState({ projects: [], workspaces: { p1: [workspace("w1")] } });
		applyWorkspaceListRefresh("p1", ["w1"], []);
		const state = useAppStore.getState();
		expect(state.workspaces.p1?.map((row) => row.id)).toEqual(["w1"]);
		expect(state.removedWorkspaceIds.w1).toBeUndefined();
	});

	test("cancels the MCP login of a retired workspace like a live removal does", () => {
		const requests: [string, unknown][] = [];
		const transport = {
			request: (method: string, params: unknown) => {
				requests.push([method, params]);
				return Promise.resolve({ ok: true });
			},
		} as unknown as ReturnType<typeof wireTransport.getTransport>;
		const spy = spyOn(wireTransport, "getTransport").mockReturnValue(transport);
		try {
			const login: LoginState = {
				loginId: "login_1",
				providerId: "mcp",
				target: { kind: "mcp", workspaceId: "w2", serverName: "docs" },
				status: "active",
			};
			useAppStore.setState({
				projects: [project("p1")],
				workspaces: { p1: [workspace("w1"), workspace("w2")] },
				activeLogin: login,
			});
			applyWorkspaceListRefresh("p1", ["w1", "w2"], [workspace("w1")]);
			expect(useAppStore.getState().activeLogin).toBeNull();
			expect(requests).toEqual([["provider.loginCancel", { loginId: "login_1" }]]);
		} finally {
			spy.mockRestore();
		}
	});
});

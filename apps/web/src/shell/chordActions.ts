import { FOCUS_GROUP_BINDINGS, type KeybindingId } from "../keybindings";
import { openChatInTab } from "../panels/openChat";
import {
	selectActiveFilePath,
	selectArtifactOutputsOffered,
	selectChatAttended,
	selectHistoryTarget,
	useAppStore,
} from "../store";
import {
	composerTarget,
	focusCenterRegion,
	focusPreviousRegion,
	focusRegionOfKind,
	focusToolBody,
	focusWhenSettled,
	terminalTarget,
	whenSettled,
} from "./regions";
import { hasDismissibleLayer, isInTerminal } from "./shortcutLayers";
import { runActiveTabAction } from "./workbenchCommands";

export function toggleLeftSide(toggleProjectsHome: () => void): void {
	const state = useAppStore.getState();
	const workspaceId = state.activeWorkspaceId;
	if (workspaceId) state.enqueueLayoutIntent({ kind: "toggle-side", workspaceId, side: "left" });
	else toggleProjectsHome();
}

export function toggleRightSide(): void {
	const state = useAppStore.getState();
	const workspaceId = state.activeWorkspaceId;
	if (workspaceId) state.enqueueLayoutIntent({ kind: "toggle-side", workspaceId, side: "right" });
}

export function toggleBottomPanel(): void {
	const state = useAppStore.getState();
	const workspaceId = state.activeWorkspaceId;
	if (workspaceId) state.enqueueLayoutIntent({ kind: "toggle-bottom", workspaceId });
}

export function openChatHistory(): void {
	const state = useAppStore.getState();
	const target = selectHistoryTarget(state);
	if (target) state.requestHistoryOpen(target);
}

export function focusChatComposer(): void {
	const state = useAppStore.getState();
	const target = selectHistoryTarget(state);
	if (!target) return;
	const { workspaceId, sessionId } = target;
	const attended = (current: typeof state) =>
		selectChatAttended(current, workspaceId, sessionId, { ignoreHistory: true });
	if (!attended(state)) void openChatInTab(workspaceId, sessionId);
	let request: typeof state.composerFocusRequest = null;
	whenSettled(
		() => {
			const current = useAppStore.getState();
			if (request) return current.composerFocusRequest === request ? null : target;
			if (!attended(current) || !composerTarget(workspaceId, sessionId)) return null;
			current.requestComposerFocus(workspaceId, sessionId, { dismissHistory: true });
			request = useAppStore.getState().composerFocusRequest;
			return request === null ? target : null;
		},
		() => {},
		() => {
			const current = useAppStore.getState();
			if (request && current.composerFocusRequest === request) current.clearComposerFocusRequest();
		},
	);
}

const GROUP_INDEX = new Map<KeybindingId, number>(
	FOCUS_GROUP_BINDINGS.map((binding, index) => [binding, index]),
);

export function focusCenterGroup(binding: KeybindingId): void {
	const index = GROUP_INDEX.get(binding);
	if (index !== undefined) focusCenterRegion(index);
}

export function focusProjects(toggleProjectsHome: () => void): void {
	const state = useAppStore.getState();
	const workspaceId = state.activeWorkspaceId;
	if (workspaceId) {
		state.requestToolView(workspaceId, "projects", { focus: false });
		focusToolBody("projects");
		return;
	}
	const home = document.querySelector('[data-region-kind="home"]');
	if (!home) return;
	if (home.closest("[inert]")) toggleProjectsHome();
	focusRegionOfKind("home");
}

const ACTIVE_FILE_ROW = '[role="treeitem"][aria-current="true"]';

export function showFiles(mode: "all" | "changed", { activeRow = false } = {}): void {
	const state = useAppStore.getState();
	const workspaceId = state.activeWorkspaceId;
	if (!workspaceId) return;
	state.setFilesMode(mode);
	state.requestToolView(workspaceId, "files", { focus: false });
	const activePath = activeRow && mode === "all" ? selectActiveFilePath(state, workspaceId) : null;
	if (activePath !== null) state.revealInFiles(workspaceId, activePath);
	focusToolBody(
		"files",
		(body) => body.querySelector(`[data-files-mode="${mode}"]`) !== null,
		activePath !== null ? ACTIVE_FILE_ROW : undefined,
	);
}

export function showOutputFile(path: string): boolean {
	const state = useAppStore.getState();
	const workspaceId = state.activeWorkspaceId;
	if (
		!workspaceId ||
		!selectArtifactOutputsOffered(state) ||
		!state.artifactsByWorkspace[workspaceId]?.artifacts.some(
			(artifact) => artifact.path === path && artifact.published && artifact.state === "live",
		)
	)
		return false;
	state.setArtifactsView("outputs");
	state.requestToolView(workspaceId, "artifacts", { focus: false });
	focusToolBody(
		"artifacts",
		(body) => body.querySelector('[data-focus-list="artifacts-published"]') !== null,
		`[data-focus-row="${CSS.escape(path)}"] [data-focus-row-primary]`,
	);
	return true;
}

export function focusTerminal(): void {
	const state = useAppStore.getState();
	const workspaceId = state.activeWorkspaceId;
	if (!workspaceId) return;
	if (isInTerminal(document.activeElement)) {
		if (!focusPreviousRegion()) focusCenterRegion(0);
		return;
	}
	const tabKey =
		state.activeTerminalByWorkspace[workspaceId] ??
		state.terminalsByWorkspace[workspaceId]?.at(-1)?.tabKey ??
		null;
	if (!terminalTarget(tabKey)) {
		if (tabKey === null) state.addTerminal(workspaceId);
		else state.setActiveTerminalTab(workspaceId, tabKey);
	}
	const target = useAppStore.getState().activeTerminalByWorkspace[workspaceId] ?? tabKey;
	focusWhenSettled(() => terminalTarget(target));
}

function dismissTopLayer(): boolean {
	const doc = globalThis.document;
	if (!hasDismissibleLayer(doc)) return false;
	(doc.activeElement ?? doc.body ?? doc).dispatchEvent(
		new KeyboardEvent("keydown", {
			key: "Escape",
			code: "Escape",
			bubbles: true,
			cancelable: true,
		}),
	);
	return true;
}

export function closeActiveItem(): void {
	if (!dismissTopLayer()) runActiveTabAction("tab.close");
}

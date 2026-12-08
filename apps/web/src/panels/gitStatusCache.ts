import type { GitDiffScope, GitStatus } from "@thinkrail/contracts";
import { selectWorkspaceTick, useAppStore } from "../store";
import { getTransport, wsErrorCode } from "../transport";
import { scopeKey } from "./changesModel";

export const GIT_STATUS_CACHE_SIZE = 32;

interface Entry {
	workspaceId: string;
	status: GitStatus;
}

const entries = new Map<string, Entry>();
const pending = new Map<
	string,
	{ workspaceId: string; version: string; promise: Promise<GitStatus> }
>();
let watchingRemovals = false;

const cacheKey = (workspaceId: string, scope: GitDiffScope, targetRef: string) =>
	`${workspaceId}\u0000${scopeKey(scope)}\u0000${targetRef}`;

export function selectGitStatusVersion(
	state: ReturnType<typeof useAppStore.getState>,
	workspaceId: string,
): string {
	return `${state.connectionGeneration}:${state.status}:${selectWorkspaceTick(state, workspaceId)}`;
}

function forgetRemovedWorkspaces(removed: Record<string, true>): void {
	for (const [key, entry] of entries) if (removed[entry.workspaceId]) entries.delete(key);
	for (const [key, read] of pending) if (removed[read.workspaceId]) pending.delete(key);
}

function watchRemovals(): void {
	if (watchingRemovals) return;
	watchingRemovals = true;
	useAppStore.subscribe((state, previous) => {
		if (state.removedWorkspaceIds !== previous.removedWorkspaceIds) {
			forgetRemovedWorkspaces(state.removedWorkspaceIds);
		}
	});
}

function remember(key: string, entry: Entry): void {
	entries.delete(key);
	entries.set(key, entry);
	for (const oldest of entries.keys()) {
		if (entries.size <= GIT_STATUS_CACHE_SIZE) break;
		entries.delete(oldest);
	}
}

export function peekGitStatus(
	workspaceId: string,
	scope: GitDiffScope,
	targetRef: string,
): GitStatus | null {
	const key = cacheKey(workspaceId, scope, targetRef);
	const entry = entries.get(key);
	if (!entry) return null;
	entries.delete(key);
	entries.set(key, entry);
	return entry.status;
}

export async function readGitStatus(
	workspaceId: string,
	scope: GitDiffScope,
	targetRef: string,
): Promise<GitStatus> {
	const key = cacheKey(workspaceId, scope, targetRef);
	const version = selectGitStatusVersion(useAppStore.getState(), workspaceId);
	const existing = pending.get(key);
	if (existing?.version === version) return existing.promise;

	watchRemovals();
	const current = (): boolean =>
		pending.get(key)?.promise === promise &&
		selectGitStatusVersion(useAppStore.getState(), workspaceId) === version &&
		!useAppStore.getState().removedWorkspaceIds[workspaceId];
	const promise: Promise<GitStatus> = getTransport()
		.request("git.status", { workspaceId, scope })
		.then(
			(status) => {
				if (current()) remember(key, { workspaceId, status });
				return status;
			},
			(error: unknown) => {
				if (current() && wsErrorCode(error) === "UNKNOWN_COMMIT") entries.delete(key);
				throw error;
			},
		)
		.finally(() => {
			if (pending.get(key)?.promise === promise) pending.delete(key);
		});
	pending.set(key, { workspaceId, version, promise });
	return promise;
}

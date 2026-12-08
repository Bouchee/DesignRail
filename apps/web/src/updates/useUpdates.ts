import type { HostUpdateNotice } from "@thinkrail/contracts";
import { useState } from "react";
import { useAppStore } from "../store";

export interface UpdatesController {
	state: HostUpdateNotice;
	canRun: boolean;
	requestFailed: boolean;
	runUpdate(): void;
}

export type HostUpdateRunner = () => Promise<unknown>;

export function runHostUpdateRequest(operation: HostUpdateRunner, onError: () => void): void {
	try {
		void operation().catch(() => onError());
	} catch {
		onError();
	}
}

export function useUpdates(hostUpdateRunner: HostUpdateRunner | null): UpdatesController | null {
	const [failedHostRequestFor, setFailedHostRequestFor] = useState<HostUpdateNotice | null>(null);
	const hostUpdate = useAppStore((state) => state.hostUpdate);
	if (!hostUpdate) return null;

	const canRun = hostUpdateRunner !== null && hostUpdate.status !== undefined;
	return {
		state: hostUpdate,
		canRun,
		requestFailed: failedHostRequestFor === hostUpdate,
		runUpdate: () => {
			if (!canRun || !hostUpdateRunner) return;
			setFailedHostRequestFor(null);
			runHostUpdateRequest(hostUpdateRunner, () => setFailedHostRequestFor(hostUpdate));
		},
	};
}

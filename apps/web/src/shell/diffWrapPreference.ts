import { useAppStore } from "../store";
import { preferenceStorage, readPreference, writePreference } from "./preferenceStorage";

const KEY = "diff-wrap-lines";

export function initDiffWrapPersistence(storage = preferenceStorage()): () => void {
	useAppStore.getState().setDiffWrapLines(readPreference(storage, KEY) === "true");
	return useAppStore.subscribe((state, previous) => {
		if (state.diffWrapLines !== previous.diffWrapLines)
			writePreference(storage, KEY, String(state.diffWrapLines));
	});
}

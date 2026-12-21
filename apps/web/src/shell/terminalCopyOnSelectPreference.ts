import { useAppStore } from "../store";
import { preferenceStorage, readPreference, writePreference } from "./preferenceStorage";

const KEY = "terminal-copy-on-select";

export function initTerminalCopyOnSelectPersistence(storage = preferenceStorage()): () => void {
	useAppStore.getState().setTerminalCopyOnSelect(readPreference(storage, KEY) === "true");
	return useAppStore.subscribe((state, previous) => {
		if (state.terminalCopyOnSelect !== previous.terminalCopyOnSelect)
			writePreference(storage, KEY, String(state.terminalCopyOnSelect));
	});
}

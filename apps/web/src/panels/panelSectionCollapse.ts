import { STORAGE_PREFIX } from "../constants/branding";
import { type PanelSectionId, useAppStore } from "../store";
import { getTransport } from "../transport";

const SECTION_IDS: readonly PanelSectionId[] = ["chats", "projects"];

export function parseCollapsedSections(raw: string | null): PanelSectionId[] {
	try {
		if (!raw) return [];
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((id): id is PanelSectionId => SECTION_IDS.includes(id as PanelSectionId));
	} catch {
		return [];
	}
}

interface SectionStorage {
	read: () => string | null;
	write: (value: string) => void;
}

function browserStorage(): SectionStorage | null {
	try {
		const storage = window.localStorage;
		const key = `${STORAGE_PREFIX}collapsed-panel-sections:${getTransport().httpBase()}`;
		return {
			read: () => storage.getItem(key),
			write: (value) => storage.setItem(key, value),
		};
	} catch {
		return null;
	}
}

export function initPanelSectionCollapsePersistence(storage = browserStorage()): () => void {
	if (!storage) return () => {};
	let initial: PanelSectionId[] = [];
	try {
		initial = parseCollapsedSections(storage.read());
	} catch {}
	useAppStore.getState().hydrateCollapsedPanelSections(initial);
	let previous = useAppStore.getState().collapsedPanelSections;
	return useAppStore.subscribe((state) => {
		if (state.collapsedPanelSections === previous) return;
		previous = state.collapsedPanelSections;
		try {
			storage.write(JSON.stringify(Object.keys(previous)));
		} catch {}
	});
}

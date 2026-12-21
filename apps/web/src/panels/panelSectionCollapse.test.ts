import { expect, test } from "bun:test";

import { useAppStore } from "../store";
import {
	initPanelSectionCollapsePersistence,
	parseCollapsedSections,
} from "./panelSectionCollapse";

function memoryAdapter(initial: string | null) {
	const adapter = {
		value: initial,
		read: () => adapter.value,
		write: (value: string) => {
			adapter.value = value;
		},
	};
	return adapter;
}

test("the persisted section list round-trips and drops malformed parts", () => {
	expect(parseCollapsedSections(JSON.stringify(["chats", "projects"]))).toEqual([
		"chats",
		"projects",
	]);
	expect(parseCollapsedSections(JSON.stringify(["chats"]))).toEqual(["chats"]);
	expect(parseCollapsedSections(null)).toEqual([]);
	expect(parseCollapsedSections("{not json")).toEqual([]);
	expect(parseCollapsedSections(JSON.stringify({ chats: true }))).toEqual([]);
	expect(parseCollapsedSections(JSON.stringify(["chats", 3, "bogus", null]))).toEqual(["chats"]);
});

test("persistence hydrates the store and writes later changes back", () => {
	const adapter = memoryAdapter(JSON.stringify(["chats"]));
	useAppStore.setState({ collapsedPanelSections: {} });
	const dispose = initPanelSectionCollapsePersistence(adapter);
	expect(useAppStore.getState().collapsedPanelSections).toEqual({ chats: true });

	useAppStore.getState().togglePanelSection("projects");
	expect(parseCollapsedSections(adapter.value)).toEqual(["chats", "projects"]);
	useAppStore.getState().expandPanelSection("chats");
	expect(parseCollapsedSections(adapter.value)).toEqual(["projects"]);

	dispose();
	useAppStore.getState().togglePanelSection("chats");
	expect(parseCollapsedSections(adapter.value)).toEqual(["projects"]);
});

test("a throwing storage degrades to an in-memory toggle", () => {
	const adapter = {
		read: () => {
			throw new Error("unreadable");
		},
		write: () => {
			throw new Error("unwritable");
		},
	};
	useAppStore.setState({ collapsedPanelSections: {} });
	const dispose = initPanelSectionCollapsePersistence(adapter);
	expect(useAppStore.getState().collapsedPanelSections).toEqual({});
	useAppStore.getState().togglePanelSection("chats");
	expect(useAppStore.getState().collapsedPanelSections).toEqual({ chats: true });
	dispose();
});

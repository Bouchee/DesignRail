import { describe, expect, test } from "bun:test";
import { EN } from "@thinkrail/locales";
import {
	APP_LOCAL_COMMANDS,
	actsIn,
	elementKeyUses,
	KEYBINDINGS,
	type KeybindingId,
	resolveKeybindings,
	SHORTCUT_CATALOG,
	SHORTCUT_SURFACE_TITLES,
	SHORTCUT_SURFACES,
	type ShortcutRow,
	shortcutRows,
} from ".";

const MAC = "MacIntel";
const LINUX = "Linux x86_64";

type ResolveInput = Omit<Parameters<typeof resolveKeybindings>[0], "platform">;

const rowsFor = (platform: string, input: ResolveInput = {}) =>
	shortcutRows({ keybindings: resolveKeybindings({ platform, ...input }) });

const labels = (rows: readonly ShortcutRow[], id: string) =>
	rows.find((row) => row.id === id)?.chords.map((chord) => chord.label);

describe("the shortcut catalog", () => {
	test("lists every app-wide binding under a titled entry", () => {
		const listed = new Set<KeybindingId>(SHORTCUT_CATALOG.flatMap((entry) => entry.bindings ?? []));
		expect(Object.keys(KEYBINDINGS).filter((id) => !listed.has(id as KeybindingId))).toEqual([]);
	});

	test("ids are unique and every title and surface title is an English key", () => {
		const ids = SHORTCUT_CATALOG.map((entry) => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
		const titles = [
			...SHORTCUT_CATALOG.map((entry) => entry.title),
			...Object.values(SHORTCUT_SURFACE_TITLES),
		];
		expect(titles.filter((title) => !Object.hasOwn(EN, title))).toEqual([]);
		expect(SHORTCUT_CATALOG.filter((entry) => !SHORTCUT_SURFACES.includes(entry.surface))).toEqual(
			[],
		);
	});

	test("lists the bottom rail's horizontal keys apart from the side rails' vertical ones", () => {
		const rows = rowsFor(LINUX);
		expect(labels(rows, "rails.up")).toEqual(["↑", "K"]);
		expect(labels(rows, "rails.down")).toEqual(["↓", "J"]);
		expect(labels(rows, "rails.left")).toEqual(["←", "H"]);
		expect(labels(rows, "rails.right")).toEqual(["→", "L"]);
		expect(labels(rows, "rails.firstLast")).toEqual(["Home", "End"]);
		expect(labels(rows, "rails.moveUp")).toEqual(["Alt+Shift+↑"]);
		expect(labels(rows, "rails.moveLeft")).toEqual(["Alt+Shift+←"]);
	});

	test("every app local command has a titled row, and every direction or end row one letter twin", () => {
		const local = new Set(SHORTCUT_CATALOG.flatMap((entry) => entry.local ?? []));
		expect(APP_LOCAL_COMMANDS.filter(({ id }) => !local.has(id)).map(({ id }) => id)).toEqual([]);
		const resolved = resolveKeybindings({ platform: LINUX });
		const twins = SHORTCUT_CATALOG.flatMap((entry) => (entry.twin ? [entry] : []));
		expect(twins.length).toBeGreaterThan(0);
		for (const entry of twins) {
			const scope = resolved.byId.get(entry.twin?.command ?? "")?.scope ?? "";
			expect([entry.id, entry.keys?.length, ["arrows", "reading"].includes(scope)]).toEqual([
				entry.id,
				1,
				true,
			]);
			expect(entry.scope && actsIn(resolved, scope).includes(entry.scope)).toBe(true);
		}
	});

	test("a rebound twin shows on every direction row; inside an element that took it over it shows lost", () => {
		const rows = rowsFor(LINUX, {
			overrides: { "arrows.down": ["KeyU"], "trees.search": ["KeyU"] },
		});
		expect(labels(rows, "transcript.down")).toEqual(["↓", "U"]);
		expect(labels(rows, "trees.down")).toEqual(["↓"]);
		expect(rows.find((row) => row.id === "trees.down")?.conflicts).toEqual([
			{ keys: ["U"], label: "U", winner: "trees.search" },
		]);
		expect(labels(rows, "trees.search")).toEqual(["U"]);
		expect(labels(rows, "arrows.down")).toEqual(["U"]);
	});

	test("lists the trees' letters: hjkl beside the arrows and S for search", () => {
		const rows = rowsFor(LINUX);
		expect(labels(rows, "trees.up")).toEqual(["↑", "K"]);
		expect(labels(rows, "trees.down")).toEqual(["↓", "J"]);
		expect(labels(rows, "trees.expand")).toEqual(["→", "L"]);
		expect(labels(rows, "trees.collapse")).toEqual(["←", "H"]);
		expect(labels(rows, "trees.search")).toEqual(["S"]);
		expect(labels(rows, "trees.searchStep")).toEqual(["↓", "↑"]);
		expect(labels(rows, "trees.searchKeep")).toEqual(["↵"]);
		expect(labels(rows, "trees.searchCancel")).toEqual(["Esc"]);
		expect(labels(rows, "trees.typeAhead")).toBeUndefined();
	});

	test("lists enabled extension commands with their chords, then extra rows, after the catalog", () => {
		const extensions = [
			{
				extension: "hint-mode",
				enabled: true,
				commands: [
					{
						id: "hint-mode.show",
						title: "hintMode.shortcuts.show",
						chords: [
							{ code: "KeyF", key: "f" },
							{ code: "Semicolon", key: ";", mod: true },
						],
					},
				],
			},
		] as const;
		const extra = [
			{
				id: "hint-mode.exit",
				title: "hintMode.shortcuts.exit",
				surface: "general",
				keys: [{ key: "Escape" }],
			},
		] as const;
		const mac = shortcutRows({
			keybindings: resolveKeybindings({ platform: MAC, extensions }),
			extra,
		});
		const linux = rowsFor(LINUX, { extensions });
		expect(labels(mac, "hint-mode.show")).toEqual(["F", "⌘;"]);
		expect(labels(linux, "hint-mode.show")).toEqual(["F", "Ctrl+;"]);
		expect(
			mac
				.filter((row) => row.surface === "general")
				.slice(-2)
				.map((row) => row.id),
		).toEqual(["hint-mode.show", "hint-mode.exit"]);
		expect(labels(rowsFor(LINUX), "hint-mode.show")).toBeUndefined();
		const off = rowsFor(LINUX, { extensions: [{ ...extensions[0], enabled: false }] });
		expect(labels(off, "hint-mode.show")).toBeUndefined();
	});

	test("shows effective chords: an override at once, an unbound command not at all", () => {
		const rows = rowsFor(LINUX, {
			overrides: { "search.open": ["Mod+Alt+KeyS"], "files.findInFiles": [] },
		});
		expect(labels(rows, "search.open")).toEqual(["Ctrl+Alt+S"]);
		expect(labels(rows, "files.findInFiles")).toBeUndefined();
		const group = rowsFor(LINUX, { overrides: { "focus.group2": ["Mod+Alt+Digit2"] } });
		expect(labels(group, "focus.group")?.slice(0, 3)).toEqual(["Ctrl+1", "Ctrl+Alt+2", "Ctrl+3"]);
	});

	test("carries a losing chord as a conflict with its winner, not as an active chord", () => {
		const rows = rowsFor(LINUX, {
			extensions: [
				{
					extension: "notes",
					enabled: true,
					commands: [
						{
							id: "notes.open",
							title: "hintMode.shortcuts.show",
							chords: [
								{ code: "KeyK", key: "k", mod: true },
								{ code: "KeyO", key: "o", mod: true, alt: true },
							],
						},
					],
				},
			],
			overrides: { "view.toggleLeft": ["Mod+KeyL"] },
		});
		const notes = rows.find((row) => row.id === "notes.open");
		expect(notes?.chords.map((chord) => chord.label)).toEqual(["Ctrl+Alt+O"]);
		expect(notes?.conflicts).toEqual([
			{ keys: ["Ctrl", "K"], label: "Ctrl+K", winner: "search.open" },
		]);
		const composer = rows.find((row) => row.id === "focus.composer");
		expect(composer?.chords).toEqual([]);
		expect(composer?.conflicts).toEqual([
			{ keys: ["Ctrl", "L"], label: "Ctrl+L", winner: "view.toggleLeft" },
		]);
		expect(rows.find((row) => row.id === "search.open")?.conflicts).toEqual([]);
	});

	test("a custom settings chord appears without a host menu reservation", () => {
		const rows = rowsFor(LINUX, { overrides: { "search.open": ["Mod+Comma"] } });
		expect(labels(rows, "search.open")).toEqual(["Ctrl+,"]);
	});

	test("lists the transcript's and the strips' letters beside the arrows they repeat", () => {
		const rows = rowsFor(LINUX);
		expect(labels(rows, "transcript.up")).toEqual(["↑", "K"]);
		expect(labels(rows, "transcript.expand")).toEqual(["→", "L"]);
		expect(labels(rows, "transcript.page")).toEqual(["PgUp", "PgDn", "Space", "Shift+Space"]);
		expect(labels(rows, "transcript.first")).toEqual(["Home", "G"]);
		expect(labels(rows, "transcript.last")).toEqual(["End", "Shift+G"]);
		expect(labels(rows, "reader.down")).toEqual(["↓", "J"]);
		expect(labels(rows, "reader.bottom")).toEqual(["End", "Shift+G"]);
		expect(labels(rows, "reader.back")).toEqual(["Esc"]);
		expect(labels(rows, "tabs.previous")).toEqual(["←", "H"]);
		expect(labels(rows, "tabs.next")).toEqual(["→", "L"]);
		expect(labels(rows, "composer.enterTranscript")).toEqual(["Ctrl+↑"]);
		expect(labels(rowsFor(MAC), "composer.enterTranscript")).toEqual(["⌘↑"]);
	});

	test("takes table chords from the table, never chords a browser does not deliver", () => {
		const browser = rowsFor(LINUX);
		expect(labels(browser, "workspace.new")).toEqual(["Ctrl+Alt+N"]);
		expect(labels(browser, "tab.close")).toEqual(["Ctrl+Alt+W"]);
		expect(labels(browser, "shortcuts.open")).toEqual(["Ctrl+?"]);
		expect(labels(browser, "focus.group")).toEqual(["Ctrl+1–9"]);
	});

	test("lists the review surfaces' cursor, comment and composer keys", () => {
		const mac = rowsFor(MAC);
		const linux = rowsFor(LINUX);
		expect(labels(linux, "review.cursorUp")).toEqual(["↑", "K"]);
		expect(labels(linux, "review.cursorLeft")).toEqual(["←", "H"]);
		expect(labels(linux, "review.extendUp")).toEqual(["Shift+↑", "Shift+K"]);
		expect(labels(mac, "review.extendDown")).toEqual(["⇧↓", "⇧J"]);
		expect(labels(linux, "review.regionResize")).toEqual([
			"Shift+←",
			"Shift+→",
			"Shift+↑",
			"Shift+↓",
		]);
		expect(labels(linux, "review.swipeFar")).toEqual([
			"Shift+←",
			"Shift+→",
			"PgUp",
			"PgDn",
			"Home",
			"End",
		]);
	});

	test("spells feature keys per platform", () => {
		const mac = rowsFor(MAC);
		const linux = rowsFor(LINUX);
		expect(labels(mac, "review.nextFile")).toEqual(["⌥↓"]);
		expect(labels(linux, "review.nextFile")).toEqual(["Alt+↓"]);
		expect(labels(mac, "review.markViewed")).toEqual(["V"]);
		expect(labels(mac, "search.doubleShift")).toEqual(["⇧⇧"]);
		expect(labels(linux, "search.doubleShift")).toEqual(["Shift+Shift"]);
		expect(labels(mac, "trees.openKept")).toEqual(["⌘↵", "⌘Num ↵"]);
		expect(labels(linux, "group.next")).toEqual(["Ctrl+F6"]);
		expect(labels(mac, "group.next")).toEqual(["⌃F6"]);
		expect(labels(mac, "terminal.copy")).toBeUndefined();
		expect(labels(linux, "terminal.copy")).toEqual(["Ctrl+Shift+C"]);
		expect(labels(mac, "palette.scope")).toEqual(["Tab", "⇧Tab"]);
		expect(labels(linux, "palette.scope")).toEqual(["Tab", "Shift+Tab", "Alt+1–9"]);
	});
});

test("a typed key names the locked element rows that already act on it", () => {
	const ids = (
		key: string,
		shift = false,
		modifiers: { ctrlKey?: boolean; altKey?: boolean } = {},
	) =>
		elementKeyUses(
			{ key, shiftKey: shift, ctrlKey: false, metaKey: false, altKey: false, ...modifiers },
			LINUX,
		).map(({ id }) => id);
	expect(ids("s")).toEqual([]);
	expect(ids("F2")).toEqual([]);
	expect(ids("ArrowDown")).toContain("trees.down");
	expect(ids("Enter")).toContain("trees.open");
	expect(ids("ArrowUp", true)).toContain("review.extendUp");
	expect(ids("ArrowUp", false, { ctrlKey: true })).toEqual([]);
});

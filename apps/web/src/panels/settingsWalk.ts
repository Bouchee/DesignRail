import { TABBABLE_SELECTOR } from "@thinkrail/ui/focus";
import type { WalkAction } from "./settingsKeys";
import { SETTING_ATTR, SETTING_SELECTOR } from "./settingsMarkup";

export interface WalkElement<E> {
	readonly tagName: string;
	readonly parentElement: E | null;
	closest(selector: string): E | null;
	matches(selector: string): boolean;
	querySelectorAll(selector: string): Iterable<E>;
	getAttribute(name: string): string | null;
	hasAttribute(name: string): boolean;
	contains(other: E | null): boolean;
	compareDocumentPosition(other: E): number;
	focus(options?: { preventScroll?: boolean }): void;
	click(): void;
	select?(): void;
	checkVisibility?(): boolean;
}

const FOLLOWING = 4;
const FOCUSABLE = `${TABBABLE_SELECTOR},[tabindex]:not(:disabled)`;
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "email", "number", "password", "tel"]);

export type TextEntryKind = "single" | "multi";

export function textEntryKind<E extends WalkElement<E>>(element: E): TextEntryKind | null {
	if (element.tagName === "TEXTAREA") return "multi";
	if (element.getAttribute("contenteditable") === "true") return "multi";
	if (element.tagName !== "INPUT") return null;
	return TEXT_INPUT_TYPES.has(element.getAttribute("type") ?? "text") ? "single" : null;
}

const shown = <E extends WalkElement<E>>(element: E) => element.checkVisibility?.() ?? true;

const focusable = <E extends WalkElement<E>>(element: E) =>
	shown(element) && element.matches(FOCUSABLE) && !element.matches(":disabled");

const within = <E extends WalkElement<E>>(scope: E, selector: string): E[] =>
	Array.from(scope.querySelectorAll(selector));

export function settingRowOf<E extends WalkElement<E>>(element: E | null): E | null {
	return element?.closest(SETTING_SELECTOR.row) ?? null;
}

export function rowIdOf<E extends WalkElement<E>>(element: E | null): string | null {
	return settingRowOf(element)?.getAttribute(SETTING_ATTR.row) ?? null;
}

function unitOf<E extends WalkElement<E>>(element: E): E | null {
	return element.closest(SETTING_SELECTOR.unit);
}

function treeItems<E extends WalkElement<E>>(row: E): E[] {
	const tree = row.matches(SETTING_SELECTOR.tree)
		? row
		: within(row, SETTING_SELECTOR.tree).find(shown);
	if (!tree) return [];
	return within(tree, SETTING_SELECTOR.treeItem).filter(
		(item) => item.closest(SETTING_SELECTOR.tree) === tree && shown(item),
	);
}

const roving = <E extends WalkElement<E>>(element: E) => element.getAttribute("tabindex") === "-1";

function pick<E extends WalkElement<E>>(candidates: readonly E[]): E | undefined {
	return (
		candidates.find((element) => focusable(element) && !roving(element)) ??
		candidates.find(focusable)
	);
}

export type StopEdge = "first" | "last" | "current";

function treeEntry<E extends WalkElement<E>>(items: readonly E[], edge: StopEdge): E | null {
	if (edge === "current") return pick(items) ?? null;
	return (edge === "first" ? items[0] : items.at(-1)) ?? null;
}

export function stopOf<E extends WalkElement<E>>(row: E, edge: StopEdge = "first"): E | null {
	const items = treeItems(row);
	if (items.length > 0) return treeEntry(items, edge);
	if (focusable(row)) return row;
	return (
		pick(within(row, SETTING_SELECTOR.stop)) ??
		pick(partsOf(row).filter((element) => !element.matches(SETTING_SELECTOR.side))) ??
		pick(partsOf(row)) ??
		null
	);
}

export function rowsOf<E extends WalkElement<E>>(root: E): E[] {
	return within(root, SETTING_SELECTOR.row).filter((row) => shown(row) && stopOf(row) !== null);
}

function partsOf<E extends WalkElement<E>>(unit: E): E[] {
	return within(unit, FOCUSABLE).filter(
		(element) =>
			unitOf(element) === unit &&
			focusable(element) &&
			!element.matches('[aria-hidden="true"], input[type="file"]'),
	);
}

function controlOf<E extends WalkElement<E>>(element: E): E | null {
	const choice = element.closest(SETTING_SELECTOR.choice);
	if (choice && unitOf(choice) === unitOf(element)) return choice;
	return textEntryKind(element) || element.matches('input[type="range"], [role="slider"], select')
		? element
		: null;
}

function controlsOf<E extends WalkElement<E>>(unit: E): E[] {
	const controls = new Set<E>();
	for (const part of partsOf(unit)) {
		const control = controlOf(part);
		if (control) controls.add(control);
	}
	return [...controls];
}

export function sidesOf<E extends WalkElement<E>>(unit: E): E[] {
	const stop = unitStop(unit);
	return partsOf(unit).filter(
		(side) => side !== stop && !controlOf(side) && !side.matches(SETTING_SELECTOR.toggle),
	);
}

export function sideOf<E extends WalkElement<E>>(element: E): E | null {
	const unit = unitOf(element);
	return unit && sidesOf(unit).includes(element) ? element : null;
}

export function resetOf<E extends WalkElement<E>>(unit: E): E | null {
	return sidesOf(unit).find((side) => side.matches(SETTING_SELECTOR.reset)) ?? null;
}

function unitStop<E extends WalkElement<E>>(unit: E): E | null {
	return unit.matches(SETTING_SELECTOR.treeItem) ? unit : stopOf(unit);
}

export function onSettingRow<E extends WalkElement<E>>(target: E): boolean {
	const unit = unitOf(target);
	return unit !== null && unitStop(unit) === target;
}

export function inSettingControl<E extends WalkElement<E>>(target: E): boolean {
	return unitOf(target) !== null && controlOf(target) !== null && !onSettingRow(target);
}

function land<E extends WalkElement<E>>(element: E | null | undefined): boolean {
	if (!element) return false;
	element.focus();
	return true;
}

export function focusUnitStop<E extends WalkElement<E>>(element: E): boolean {
	const unit = unitOf(element);
	return land(unit ? unitStop(unit) : null);
}

function enterControl<E extends WalkElement<E>>(control: E | undefined): boolean {
	if (!control) return false;
	const entry = control.matches(SETTING_SELECTOR.choice)
		? pick(within(control, FOCUSABLE))
		: control;
	if (!entry || !land(entry)) return false;
	if (textEntryKind(entry) === "single") entry.select?.();
	return true;
}

function itemsAround<E extends WalkElement<E>>(target: E): { unit: E; items: E[] } | null {
	const unit = unitOf(target);
	if (!unit || unit === target || !unit.matches(SETTING_SELECTOR.treeItem)) return null;
	const tree = unit.closest(SETTING_SELECTOR.tree);
	return { unit, items: tree ? treeItems(tree) : [] };
}

function neighbourItem<E extends WalkElement<E>>(target: E, delta: 1 | -1): E | null {
	const around = itemsAround(target);
	const index = around ? around.items.indexOf(around.unit) : -1;
	return index < 0 ? null : (around?.items[index + delta] ?? null);
}

function neighbourRow<E extends WalkElement<E>>(root: E, target: E, delta: 1 | -1): E | null {
	const rows = rowsOf(root);
	const current = settingRowOf(target);
	const index = current ? rows.indexOf(current) : -1;
	if (index >= 0) return rows[index + delta] ?? null;
	const follows = (row: E) => (target.compareDocumentPosition(row) & FOLLOWING) !== 0;
	return (delta === 1 ? rows.find(follows) : rows.findLast((row) => !follows(row))) ?? null;
}

export function focusSettingRow<E extends WalkElement<E>>(root: E, rowId: string | null): boolean {
	const rows = rowsOf(root);
	const row = rows.find((candidate) => candidate.getAttribute(SETTING_ATTR.row) === rowId);
	const target = row ?? rows[0];
	return target ? land(stopOf(target, "current")) : false;
}

export interface WalkExits {
	readonly toNav: () => void;
	readonly toResults?: (() => void) | undefined;
}

export function performWalk<E extends WalkElement<E>>(
	root: E,
	target: E,
	action: WalkAction,
	exits: WalkExits,
): boolean {
	const unit = unitOf(target);
	switch (action.kind) {
		case "row": {
			if (!root.contains(target) || rowsOf(root).length === 0) return false;
			if (land(neighbourItem(target, action.delta))) return true;
			const next = neighbourRow(root, target, action.delta);
			if (next) land(stopOf(next, action.delta === 1 ? "first" : "last"));
			return true;
		}
		case "edge": {
			const items = itemsAround(target)?.items;
			if (land(action.edge === "first" ? items?.[0] : items?.at(-1))) return true;
			const rows = rowsOf(root);
			const row = action.edge === "first" ? rows[0] : rows.at(-1);
			return row ? land(stopOf(row, action.edge)) : false;
		}
		case "side": {
			if (!unit) return false;
			const sides = sidesOf(unit);
			const index = sides.indexOf(target);
			if (action.delta === -1) {
				const previous = sides[index - 1] ?? unitStop(unit);
				return previous !== target && land(previous);
			}
			if (index >= 0) {
				land(sides[index + 1]);
				return true;
			}
			if (target === unit && unit.getAttribute("aria-expanded") === "false") {
				unit.click();
				return true;
			}
			if (target === unit && unit.getAttribute("aria-expanded") === "true")
				return performWalk(root, target, { kind: "row", delta: 1 }, exits);
			const control = controlsOf(unit)[0];
			return (
				land(sides[0]) ||
				(controlOf(target) !== control && enterControl(control)) ||
				focusSettingRow(unit, null)
			);
		}
		case "activate": {
			if (!unit) return false;
			const toggle = partsOf(unit).find((part) => part.matches(SETTING_SELECTOR.toggle));
			if (action.space) {
				if (!toggle) return false;
				toggle.click();
				return true;
			}
			if (enterControl(controlsOf(unit)[0])) return true;
			const sides = sidesOf(unit);
			const primary = sides.find((side) => side.hasAttribute("data-focus-row-primary")) ?? toggle;
			if (!primary) return land(sides[0]) || focusSettingRow(unit, null);
			primary.click();
			return true;
		}
		case "along": {
			if (!unit) return false;
			const controls = controlsOf(unit);
			const next = controls[controls.indexOf(controlOf(target) ?? target) + action.delta];
			if (!enterControl(next) && action.delta === -1) land(unitStop(unit));
			return true;
		}
		case "leave-control":
			return focusUnitStop(target);
		case "nav":
			if (target === unit && unit.getAttribute("aria-expanded") === "true") unit.click();
			else exits.toNav();
			return true;
		case "reset": {
			const reset = unit ? resetOf(unit) : null;
			if (!unit || !reset) return false;
			if (target !== unitStop(unit)) focusUnitStop(target);
			reset.click();
			return true;
		}
		case "escape":
			(exits.toResults ?? exits.toNav)();
			return true;
	}
}

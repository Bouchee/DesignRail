import { isImeComposing, twinArrow } from "@thinkrail/ui/keyboard";

export interface SettingsPress {
	readonly key: string;
	readonly altKey: boolean;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly shiftKey: boolean;
	readonly isComposing: boolean;
	readonly keyCode: number;
}

export type WalkKey =
	| "up"
	| "down"
	| "home"
	| "end"
	| "left"
	| "right"
	| "enter"
	| "space"
	| "reset"
	| "escape";

const ARROW_KEYS: Readonly<Record<string, WalkKey>> = {
	ArrowUp: "up",
	ArrowDown: "down",
	ArrowLeft: "left",
	ArrowRight: "right",
	Home: "home",
	End: "end",
	Enter: "enter",
	" ": "space",
	Escape: "escape",
};

const modified = (press: SettingsPress) =>
	press.altKey || press.ctrlKey || press.metaKey || press.shiftKey;

export function walkKey(press: SettingsPress, local: string | null): WalkKey | null {
	if (isImeComposing(press)) return null;
	if (local === "settings.reset") return "reset";
	const twin = twinArrow(local);
	if (twin !== undefined) return ARROW_KEYS[twin] ?? null;
	return modified(press) ? null : (ARROW_KEYS[press.key] ?? null);
}

export interface WalkContext {
	readonly textEntry: boolean;
	readonly multiline: boolean;
	readonly onSide: boolean;
	readonly inControl: boolean;
	readonly onRow: boolean;
	readonly nativeAction: boolean;
}

export type WalkAction =
	| { readonly kind: "row"; readonly delta: 1 | -1 }
	| { readonly kind: "edge"; readonly edge: "first" | "last" }
	| { readonly kind: "side"; readonly delta: 1 | -1 }
	| { readonly kind: "activate"; readonly space: boolean }
	| { readonly kind: "along"; readonly delta: 1 | -1 }
	| { readonly kind: "leave-control" }
	| { readonly kind: "nav" }
	| { readonly kind: "reset" }
	| { readonly kind: "escape" };

export function walkAction(key: WalkKey | null, ctx: WalkContext): WalkAction | null {
	switch (key) {
		case "up":
		case "down":
			return ctx.multiline ? null : { kind: "row", delta: key === "down" ? 1 : -1 };
		case "home":
		case "end":
			return ctx.textEntry ? null : { kind: "edge", edge: key === "home" ? "first" : "last" };
		case "right":
			if (ctx.textEntry) return null;
			return { kind: ctx.inControl ? "along" : "side", delta: 1 };
		case "left":
			if (ctx.textEntry) return null;
			if (ctx.inControl) return { kind: "along", delta: -1 };
			return ctx.onSide ? { kind: "side", delta: -1 } : { kind: "nav" };
		case "enter":
		case "space":
			if (ctx.nativeAction) return null;
			if (ctx.onRow) return { kind: "activate", space: key === "space" };
			return ctx.inControl && !ctx.textEntry ? { kind: "leave-control" } : null;
		case "reset":
			return { kind: "reset" };
		case "escape":
			return ctx.onSide || ctx.inControl ? { kind: "leave-control" } : { kind: "escape" };
		default:
			return null;
	}
}

export type NavAction =
	| { readonly kind: "select"; readonly delta: 1 | -1 }
	| { readonly kind: "edge"; readonly edge: "first" | "last" }
	| { readonly kind: "enter" }
	| { readonly kind: "search" }
	| { readonly kind: "stay" };

export function navAction(press: SettingsPress, local: string | null): NavAction | null {
	if (isImeComposing(press)) return null;
	if (local === "settings.nav.search") return { kind: "search" };
	if (!modified(press) && (press.key === "Enter" || press.key === " ")) return { kind: "enter" };
	switch (walkKey(press, local)) {
		case "up":
			return { kind: "select", delta: -1 };
		case "down":
			return { kind: "select", delta: 1 };
		case "home":
			return { kind: "edge", edge: "first" };
		case "end":
			return { kind: "edge", edge: "last" };
		case "right":
			return { kind: "enter" };
		case "left":
			return { kind: "stay" };
		default:
			return null;
	}
}

export function navIndex(action: NavAction, index: number, count: number): number | null {
	if (count === 0) return null;
	if (action.kind === "edge") return action.edge === "first" ? 0 : count - 1;
	if (action.kind !== "select") return null;
	return Math.min(count - 1, Math.max(0, index + action.delta));
}

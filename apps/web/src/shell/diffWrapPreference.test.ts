import { afterEach, expect, mock, test } from "bun:test";
import { DEFAULT_CONFIG } from "@thinkrail/contracts";
import { useAppStore } from "../store";
import { initDiffWrapPersistence } from "./diffWrapPreference";
import type { PreferenceStorage } from "./preferenceStorage";

function memoryAdapter(initial?: string) {
	const values = new Map(initial === undefined ? [] : [["diff-wrap-lines", initial]]);
	return {
		values,
		read: (key: string) => values.get(key) ?? null,
		write: mock((key: string, value: string) => {
			values.set(key, value);
		}),
	} satisfies PreferenceStorage & { values: Map<string, string> };
}

let stop: (() => void) | undefined;
const initialState = useAppStore.getInitialState();

afterEach(() => {
	stop?.();
	stop = undefined;
	useAppStore.setState(initialState, true);
});

test.each([undefined, "false", "TRUE", "1", "invalid"])(
	"a client with stored value %s keeps wrapping off",
	(value) => {
		useAppStore.getState().setDiffWrapLines(true);
		const adapter = memoryAdapter(value);
		stop = initDiffWrapPersistence(adapter);
		expect(useAppStore.getState().diffWrapLines).toBe(false);
		expect(adapter.write).not.toHaveBeenCalled();
	},
);

test("a stored choice survives host configuration and saves later reading changes", () => {
	const adapter = memoryAdapter("true");
	stop = initDiffWrapPersistence(adapter);
	expect(useAppStore.getState().diffWrapLines).toBe(true);
	useAppStore.getState().applyConfig(DEFAULT_CONFIG);
	useAppStore.getState().setMarkdownOutlineVisible(true);
	expect(useAppStore.getState().diffWrapLines).toBe(true);
	expect(adapter.write).not.toHaveBeenCalled();

	useAppStore.getState().setDiffWrapLines(false);
	expect(adapter.values.get("diff-wrap-lines")).toBe("false");
	useAppStore.getState().setDiffWrapLines(false);
	expect(adapter.write).toHaveBeenCalledTimes(1);
	useAppStore.getState().setDiffWrapLines(true);
	expect(adapter.values.get("diff-wrap-lines")).toBe("true");
	expect(adapter.write).toHaveBeenCalledTimes(2);

	stop();
	useAppStore.getState().setDiffWrapLines(false);
	expect(adapter.values.get("diff-wrap-lines")).toBe("true");
});

test("unavailable preference storage does not prevent changing the reading mode", () => {
	const adapter: PreferenceStorage = {
		read: () => {
			throw new Error("storage unavailable");
		},
		write: () => {
			throw new Error("storage unavailable");
		},
	};
	useAppStore.getState().setDiffWrapLines(true);
	stop = initDiffWrapPersistence(adapter);
	expect(useAppStore.getState().diffWrapLines).toBe(false);
	expect(() => useAppStore.getState().setDiffWrapLines(true)).not.toThrow();
	expect(useAppStore.getState().diffWrapLines).toBe(true);
});

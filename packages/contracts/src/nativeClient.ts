export interface NativeWindowState {
	maximized: boolean;
	fullScreen: boolean;
}

export interface NativeWindowControlsBridge {
	getState(): Promise<NativeWindowState>;
	minimize(): Promise<void>;
	toggleMaximize(): Promise<void>;
	close(): Promise<void>;
	subscribe(listener: (state: NativeWindowState) => void): () => void;
}

export interface NativeNotificationInput {
	title: string;
	subtitle?: string;
	body: string;
	silent?: boolean;
}

export interface NativeNotificationBridge {
	show(input: NativeNotificationInput): void;
	/** Whether the native window holds OS-level focus (true even when DevTools is focused). */
	isWindowFocused?: () => boolean;
}

export const NATIVE_OPEN_FILE_LIMITS = { fileLength: 4096, position: 2_000_000 } as const;

export interface NativeOpenFileRequest {
	file: string;
	line: number;
	column?: number;
}

export function isNativeOpenFileRequest(value: unknown): value is NativeOpenFileRequest {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const { file, line, column } = value as Record<string, unknown>;
	const position = (at: unknown) =>
		typeof at === "number" &&
		Number.isSafeInteger(at) &&
		at > 0 &&
		at <= NATIVE_OPEN_FILE_LIMITS.position;
	return (
		typeof file === "string" &&
		file.length > 0 &&
		file.length <= NATIVE_OPEN_FILE_LIMITS.fileLength &&
		!/\p{Cc}/u.test(file) &&
		position(line) &&
		(column === undefined || position(column))
	);
}

export interface NativeDeepLinkBridge {
	subscribe(listener: (request: NativeOpenFileRequest) => void): () => void;
}

export type NativeQuitHint = "hidden" | "armed" | "release" | "quitting";

export type NativeCommand = "close-item" | "open-settings";

export interface NativeShortcutsBridge {
	subscribeQuitHint(listener: (hint: NativeQuitHint) => void): () => void;
	subscribeCommand(listener: (command: NativeCommand) => void): () => void;
	quit(): Promise<void>;
}

export type NativePageZoomAction = "in" | "out" | "reset";

export type NativePageZoomRequestSource = "shortcut" | "wheel" | "palette" | "settings";

export type NativePageZoomSource = NativePageZoomRequestSource | "gesture" | "restore";

export interface NativePageZoomBridge {
	request(action: NativePageZoomAction, source?: NativePageZoomRequestSource): void;
	current(): number | null;
	subscribe(listener: (zoom: number, source: NativePageZoomSource) => void): () => void;
}

/** Translated labels for the desktop's custom native menu items, keyed by catalog key. */
export interface NativeMenuBridge {
	setLabels(labels: Readonly<Record<string, string>>): void;
}

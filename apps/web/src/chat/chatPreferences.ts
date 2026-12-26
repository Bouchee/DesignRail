import { STORAGE_PREFIX } from "../constants/branding";
import { useAppStore } from "../store";
import { getTransport } from "../transport";
export const CHAT_MESSAGE_ORDERS = ["oldest-first", "newest-first"] as const;
export type ChatMessageOrder = (typeof CHAT_MESSAGE_ORDERS)[number];
export const DEFAULT_CHAT_MESSAGE_ORDER: ChatMessageOrder = "oldest-first";

export function isChatMessageOrder(value: unknown): value is ChatMessageOrder {
	return CHAT_MESSAGE_ORDERS.some((order) => order === value);
}

export function chatMessageOrderStorageKey(httpBase: string): string {
	return `${STORAGE_PREFIX}chat-message-order:${httpBase}`;
}

export function parseChatMessageOrder(value: unknown): ChatMessageOrder {
	return isChatMessageOrder(value) ? value : DEFAULT_CHAT_MESSAGE_ORDER;
}

function readBrowserMessageOrder(storage: Storage | null, key: string): ChatMessageOrder {
	if (!storage) return DEFAULT_CHAT_MESSAGE_ORDER;
	try {
		return parseChatMessageOrder(storage.getItem(key));
	} catch {
		return DEFAULT_CHAT_MESSAGE_ORDER;
	}
}

function writeBrowserMessageOrder(
	storage: Storage | null,
	key: string,
	order: ChatMessageOrder,
): void {
	if (!storage) return;
	try {
		storage.setItem(key, order);
	} catch {}
}

export function chatMessageOrderFromStorageEvent(
	event: Pick<StorageEvent, "key" | "newValue" | "storageArea">,
	storage: Storage | null,
	key: string,
): ChatMessageOrder | undefined {
	if (
		(event.key !== null && event.key !== key) ||
		(event.storageArea !== null && event.storageArea !== storage)
	) {
		return undefined;
	}
	return event.key === null ? DEFAULT_CHAT_MESSAGE_ORDER : parseChatMessageOrder(event.newValue);
}

export function initChatPreferencesPersistence(
	target: Window = window,
	httpBase = getTransport().httpBase(),
): () => void {
	const messageOrderKey = chatMessageOrderStorageKey(httpBase);
	let storage: Storage | null = null;
	try {
		storage = target.localStorage;
	} catch {}
	const initialOrder = readBrowserMessageOrder(storage, messageOrderKey);
	useAppStore.getState().setChatMessageOrder(initialOrder);
	let previousOrder = initialOrder;
	const unsubscribe = useAppStore.subscribe((state) => {
		if (state.chatMessageOrder !== previousOrder) {
			previousOrder = state.chatMessageOrder;
			writeBrowserMessageOrder(storage, messageOrderKey, previousOrder);
		}
	});
	const onStorage = (event: StorageEvent) => {
		const order = chatMessageOrderFromStorageEvent(event, storage, messageOrderKey);
		if (order === undefined) return;
		previousOrder = order;
		useAppStore.getState().setChatMessageOrder(order);
	};
	target.addEventListener("storage", onStorage);
	return () => {
		unsubscribe();
		target.removeEventListener("storage", onStorage);
	};
}

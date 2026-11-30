import { RiAttachment2 as Paperclip, RiCloseLine as X } from "@remixicon/react";
import {
	CHAT_ATTACHMENT_MAX_BYTES,
	CHAT_ATTACHMENT_MAX_FILES,
	REQUEST_IMAGE_BASE64_BUDGET,
} from "@thinkrail/contracts";
import { t as translate, useT } from "@thinkrail/locales/react";
import { IconButton } from "@thinkrail/ui/button";
import { cn } from "@thinkrail/ui/utils";
import {
	type ClipboardEvent,
	type DragEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { randomUuid } from "../lib";
import {
	newPromptImagesState,
	type PromptFile,
	type PromptImage,
	type PromptImageError,
	type PromptImagesState,
} from "../store";
import { releaseAttachmentUploads } from "../transport";
import { FileChip } from "./FileChip";
import { fileToAttachedImage } from "./imageAttachment";
import type { ChatAttachment } from "./types";

export interface PromptImagesOwner {
	state: PromptImagesState;
	read: () => PromptImagesState;
	update: (change: (current: PromptImagesState) => PromptImagesState) => void;
}

export interface PromptImagesController {
	images: PromptImage[];
	files: PromptFile[];
	pending: number;
	errors: PromptImageError[];
	addFiles: (files: File[]) => void;
	removeImage: (id: string) => void;
	removeFile: (id: string) => void;
	dismissError: (id: string) => void;
	restore: (attachments: ChatAttachment[]) => void;
	restoreFiles: (files: PromptFile[]) => void;
	reset: () => void;
}

// Adapt a prompt input's paste/drop events onto the controller: forward dropped/pasted image files
// (preventing the default insertion) while leaving text paste/drop untouched. Shared by every
// prompt surface so image attachment behaves identically in the chat composer and the dialogs.
export function imagePasteDropHandlers(
	controller: Pick<PromptImagesController, "addFiles">,
	locked = false,
): {
	onPaste: (e: ClipboardEvent<HTMLElement>) => void;
	onDrop: (e: DragEvent<HTMLElement>) => void;
} {
	return {
		onPaste: (e) => {
			const files = [...e.clipboardData.files];
			if (files.length === 0) return;
			e.preventDefault();
			if (!locked) controller.addFiles(files);
		},
		onDrop: (e) => {
			const files = [...e.dataTransfer.files];
			if (files.length === 0) return;
			e.preventDefault();
			if (!locked) controller.addFiles(files);
		},
	};
}

function isPromptImage(file: File): boolean {
	return file.type.startsWith("image/") && file.type !== "image/svg+xml";
}

export function usePromptUpload() {
	const current = useRef<AbortController | null>(null);
	const [uploading, setUploading] = useState(false);
	useEffect(() => () => current.current?.abort(), []);
	const begin = () => {
		if (current.current) return null;
		const controller = new AbortController();
		current.current = controller;
		setUploading(true);
		return controller;
	};
	const finish = (controller: AbortController) => {
		if (current.current !== controller) return;
		current.current = null;
		setUploading(false);
	};
	const cancel = () => {
		const controller = current.current;
		if (controller) controller.abort();
	};
	return { begin, finish, cancel, uploading };
}

export function usePromptImages(
	owner?: PromptImagesOwner,
	acceptFiles = false,
): PromptImagesController {
	const [local, setLocal] = useState(newPromptImagesState);
	const localRef = useRef(local);
	const { images, files, pending, errors } = owner?.state ?? local;
	const read = useCallback(() => owner?.read() ?? localRef.current, [owner]);
	const update = useCallback(
		(change: (current: PromptImagesState) => PromptImagesState) => {
			if (owner) owner.update(change);
			else {
				localRef.current = change(localRef.current);
				setLocal(localRef.current);
			}
		},
		[owner],
	);

	const addFiles = useCallback(
		(files: File[]) => {
			const picked = files.filter(isPromptImage);
			if (acceptFiles) {
				const added: PromptFile[] = [];
				const refused: PromptImageError[] = [];
				const remaining = CHAT_ATTACHMENT_MAX_FILES - read().files.length;
				for (const file of files) {
					if (isPromptImage(file)) continue;
					if (file.size > CHAT_ATTACHMENT_MAX_BYTES || added.length >= remaining) {
						refused.push({
							id: randomUuid(),
							name: file.name,
							reason:
								file.size > CHAT_ATTACHMENT_MAX_BYTES
									? translate("chat.attachments.tooLarge")
									: translate("chat.attachments.tooMany", { limit: CHAT_ATTACHMENT_MAX_FILES }),
						});
					} else {
						added.push({ id: randomUuid(), name: file.name, file });
					}
				}
				if (added.length || refused.length) {
					update((current) => ({
						...current,
						files: [...current.files, ...added],
						errors: [...current.errors, ...refused],
					}));
				}
			}
			if (picked.length === 0) return;
			const startedGeneration = read().generation;
			update((current) => ({ ...current, pending: current.pending + picked.length }));
			const decode = async () => {
				const settled = await Promise.allSettled(picked.map(fileToAttachedImage));
				update((current) => {
					if (current.generation !== startedGeneration) return current;
					let used = current.images.reduce((sum, p) => sum + p.content.data.length, 0);
					const additions: PromptImage[] = [];
					const nextErrors: PromptImageError[] = [];
					settled.forEach((result, i) => {
						const name = picked[i]?.name || translate("chat.promptImages.fallbackName");
						if (result.status !== "fulfilled" || result.value === null) {
							nextErrors.push({
								id: randomUuid(),
								name,
								reason: translate("chat.promptImages.unsupported"),
							});
							return;
						}
						const size = result.value.content.data.length;
						if (used + size > REQUEST_IMAGE_BASE64_BUDGET) {
							nextErrors.push({
								id: randomUuid(),
								name,
								reason: translate("chat.promptImages.limitReached"),
							});
							return;
						}
						used += size;
						additions.push({ id: randomUuid(), name, ...result.value });
					});
					return {
						...current,
						images: [...current.images, ...additions],
						errors: [...current.errors, ...nextErrors],
					};
				});
			};
			void decode().finally(() =>
				update((current) =>
					current.generation !== startedGeneration
						? current
						: { ...current, pending: current.pending - picked.length },
				),
			);
		},
		[acceptFiles, read, update],
	);

	const removeImage = useCallback(
		(id: string) =>
			update((current) => ({
				...current,
				images: current.images.filter((p) => p.id !== id),
			})),
		[update],
	);
	const removeFile = useCallback(
		(id: string) => {
			const removed = read().files.find((file) => file.id === id);
			if (removed && "attachmentId" in removed) void releaseAttachmentUploads([removed]);
			update((current) => ({ ...current, files: current.files.filter((file) => file.id !== id) }));
		},
		[read, update],
	);

	const dismissError = useCallback(
		(id: string) =>
			update((current) => ({
				...current,
				errors: current.errors.filter((p) => p.id !== id),
			})),
		[update],
	);

	const restore = useCallback(
		(attachments: ChatAttachment[]) => {
			if (attachments.length === 0) return;
			update((current) => ({
				...current,
				images: [
					...attachments.map((attachment) => ({ id: randomUuid(), ...attachment })),
					...current.images,
				],
			}));
		},
		[update],
	);

	const reset = useCallback(() => {
		update(newPromptImagesState);
	}, [update]);
	const restoreFiles = useCallback(
		(additions: PromptFile[]) => {
			if (additions.length === 0) return;
			update((current) => ({ ...current, files: [...additions, ...current.files] }));
		},
		[update],
	);

	return {
		images,
		files,
		pending,
		errors,
		addFiles,
		removeImage,
		removeFile,
		dismissError,
		restore,
		restoreFiles,
		reset,
	};
}

export function AttachFilesButton({
	controller,
	disabled,
	refocus,
}: {
	controller: Pick<PromptImagesController, "addFiles">;
	disabled: boolean;
	refocus: () => void;
}) {
	const t = useT();
	const input = useRef<HTMLInputElement>(null);
	return (
		<>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				tabIndex={-1}
				data-testid="prompt-file-input"
				disabled={disabled}
				onChange={(event) => {
					const files = [...(event.currentTarget.files ?? [])];
					event.currentTarget.value = "";
					if (disabled || files.length === 0) return;
					controller.addFiles(files);
					refocus();
				}}
			/>
			<IconButton
				icon={Paperclip}
				label={t("chat.attachments.choose")}
				data-testid="prompt-attach-files"
				disabled={disabled}
				onClick={() => input.current?.click()}
			/>
		</>
	);
}

export function PromptImageChips({
	controller,
	leading,
	testId = "composer-images",
	className = "px-12 pt-12",
	locked = false,
	cancelUpload,
}: {
	controller: PromptImagesController;
	leading?: ReactNode;
	testId?: string;
	className?: string;
	locked?: boolean;
	cancelUpload?: (() => void) | undefined;
}) {
	const t = useT();
	const { images, files, pending, errors, removeImage, removeFile, dismissError } = controller;
	if (!leading && images.length === 0 && files.length === 0 && pending === 0 && errors.length === 0)
		return null;
	return (
		<div className={cn("flex flex-wrap gap-4", className)} data-testid={testId}>
			{leading}
			{errors.map((err) => (
				<FileChip
					key={err.id}
					data-testid="composer-image-error"
					tone="error"
					icon={false}
					title={t("chat.promptImages.attachFailedDetail", { name: err.name, reason: err.reason })}
					label={t("chat.promptImages.attachFailed", { name: err.name })}
					meta={`— ${err.reason}`}
					trailing={
						<button
							type="button"
							aria-label={t("common.dismiss")}
							disabled={locked}
							onClick={() => dismissError(err.id)}
							className="hover:opacity-80"
						>
							<X className="size-14" />
						</button>
					}
				/>
			))}
			{images.map((img) => (
				<FileChip
					key={img.id}
					data-testid="composer-image"
					data-width={img.width}
					data-height={img.height}
					data-mime={img.content.mimeType}
					title={img.name}
					label={img.name}
					meta={img.width && img.height ? ` · ${img.width}×${img.height}` : undefined}
					trailing={
						<IconButton
							icon={X}
							size="s"
							label={t("chat.promptImages.remove")}
							disabled={locked}
							onClick={() => removeImage(img.id)}
						/>
					}
				/>
			))}
			{files.map((file) => (
				<FileChip
					key={file.id}
					data-testid="prompt-attachment"
					title={file.name}
					label={file.name}
					trailing={
						<IconButton
							icon={X}
							size="s"
							label={t("chat.attachments.remove", { name: file.name })}
							disabled={locked}
							onClick={() => removeFile(file.id)}
						/>
					}
				/>
			))}
			{cancelUpload ? (
				<FileChip
					data-testid="prompt-uploading"
					label={t("chat.attachments.uploading")}
					trailing={
						<IconButton
							icon={X}
							size="s"
							label={t("chat.attachments.cancelUpload")}
							onClick={cancelUpload}
						/>
					}
				/>
			) : null}
			{pending > 0 ? (
				<FileChip
					data-testid="composer-image-pending"
					label={
						<span className="text-text-muted">
							{t("chat.promptImages.attaching", { count: pending })}
						</span>
					}
				/>
			) : null}
		</div>
	);
}

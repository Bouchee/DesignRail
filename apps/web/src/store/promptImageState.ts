import type { AttachedImage } from "../chat/imageAttachment";
import { randomId } from "../lib";

export interface PromptImage extends AttachedImage {
	id: string;
	name: string;
}

export interface PromptImageError {
	id: string;
	name: string;
	reason: string;
}

export type PromptFile = { id: string; name: string } & ({ file: File } | { attachmentId: string });

export interface PromptImagesState {
	images: PromptImage[];
	files: PromptFile[];
	pending: number;
	errors: PromptImageError[];
	generation: string;
}

export function newPromptImagesState(): PromptImagesState {
	return { images: [], files: [], pending: 0, errors: [], generation: randomId("prompt-images") };
}

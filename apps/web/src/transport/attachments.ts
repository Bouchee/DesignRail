import {
	CHAT_ATTACHMENT_UPLOAD_HEADER,
	CHAT_ATTACHMENT_WORKSPACE_PARAM,
	CHAT_ATTACHMENTS_PROTOCOL_VERSION,
	CHAT_ATTACHMENTS_ROUTE,
	isChatAttachmentResult,
} from "@thinkrail/contracts";
import { t } from "@thinkrail/locales/react";
import { hostUrl } from "./fonts";

type StagedUpload = { attachmentId: string };
type WorkspaceUpload = { path: string; cleanupId: string };
type AttachmentUpload = StagedUpload | WorkspaceUpload;

export function supportsChatAttachments(version: number | null): boolean {
	return version !== null && version >= CHAT_ATTACHMENTS_PROTOCOL_VERSION;
}

function attachmentUrl(base: string, name: string, workspaceId: string | undefined): string {
	const query = workspaceId
		? `?${new URLSearchParams({ [CHAT_ATTACHMENT_WORKSPACE_PARAM]: workspaceId })}`
		: "";
	return `${base}${encodeURIComponent(name)}${query}`;
}

const uploadHeaders = { [CHAT_ATTACHMENT_UPLOAD_HEADER.name]: CHAT_ATTACHMENT_UPLOAD_HEADER.value };

export function attachmentFailureText(error: unknown): string {
	return error instanceof Error && error.message === "too-large"
		? t("chat.attachments.tooLarge")
		: t("chat.attachments.uploadFailed");
}

export async function releaseAttachmentUploads(
	uploads: readonly AttachmentUpload[],
	workspaceId?: string,
	base = hostUrl(CHAT_ATTACHMENTS_ROUTE),
): Promise<void> {
	await Promise.allSettled(
		uploads.map((upload) =>
			fetch(
				attachmentUrl(base, "path" in upload ? upload.cleanupId : upload.attachmentId, workspaceId),
				{ method: "DELETE", headers: uploadHeaders },
			),
		),
	);
}

export function uploadPromptFiles(
	files: readonly File[],
	workspaceId: string,
	signal: AbortSignal,
): Promise<WorkspaceUpload[]>;
export function uploadPromptFiles(
	files: readonly File[],
	workspaceId: undefined,
	signal: AbortSignal,
): Promise<StagedUpload[]>;
export async function uploadPromptFiles(
	files: readonly File[],
	workspaceId: string | undefined,
	signal: AbortSignal,
): Promise<AttachmentUpload[]> {
	const base = hostUrl(CHAT_ATTACHMENTS_ROUTE);
	const uploads: AttachmentUpload[] = [];
	try {
		for (const file of files) {
			signal.throwIfAborted();
			const response = await fetch(attachmentUrl(base, file.name, workspaceId), {
				method: "PUT",
				headers: uploadHeaders,
				body: file,
				signal,
			});
			const result: unknown = await response.json().catch(() => null);
			if (!isChatAttachmentResult(result)) throw new Error("invalid attachment receipt");
			if (!result.ok) throw new Error(result.error);
			if (!response.ok || "path" in result !== (workspaceId !== undefined)) {
				throw new Error("unmatched attachment receipt");
			}
			uploads.push(result);
		}
		signal.throwIfAborted();
		return uploads;
	} catch (error) {
		void releaseAttachmentUploads(uploads, workspaceId, base);
		throw error;
	}
}

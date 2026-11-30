export const CHAT_ATTACHMENTS_ROUTE = "/attachments/";
export const CHAT_ATTACHMENT_WORKSPACE_PARAM = "workspace";
export const CHAT_ATTACHMENT_UPLOAD_HEADER = {
	name: "X-ThinkRail-Request",
	value: "attachment-upload",
} as const;
export const CHAT_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;
export const CHAT_ATTACHMENT_MAX_FILES = 16;

const attachmentErrors = [
	"too-large",
	"unknown-workspace",
	"invalid-name",
	"not-a-file",
	"unwritable",
] as const;

export type ChatAttachmentErrorCode = (typeof attachmentErrors)[number];

export type ChatAttachmentResult =
	| { ok: true; path: string; cleanupId: string }
	| { ok: true; attachmentId: string }
	| { ok: false; error: ChatAttachmentErrorCode };

export function isChatAttachmentResult(value: unknown): value is ChatAttachmentResult {
	if (typeof value !== "object" || value === null || !("ok" in value)) return false;
	if (value.ok === false)
		return "error" in value && attachmentErrors.some((code) => code === value.error);
	if (value.ok !== true) return false;
	return "attachmentId" in value
		? typeof value.attachmentId === "string" && value.attachmentId.length > 0
		: "path" in value &&
				typeof value.path === "string" &&
				value.path.length > 0 &&
				"cleanupId" in value &&
				typeof value.cleanupId === "string" &&
				value.cleanupId.length > 0;
}

export function withAttachedFiles(prompt: string, files: readonly string[]): string {
	if (files.length === 0) return prompt;
	const list = `Attached files:\n${files.map((file) => `- ${file}`).join("\n")}`;
	return prompt ? `${prompt}\n\n${list}` : list;
}

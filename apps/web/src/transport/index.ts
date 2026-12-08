export {
	attachmentFailureText,
	releaseAttachmentUploads,
	supportsChatAttachments,
	uploadPromptFiles,
} from "./attachments";
export {
	clientErrorReport,
	installClientErrorReporting,
	reportClientError,
} from "./errorReports";
export { errorText } from "./errorText";
export { hostUrl, uploadUserFont } from "./fonts";
export { requestMcpList, watchMcpWorkspace } from "./mcp";
export { RequestError, RequestTimeoutError, wsErrorCode } from "./requestError";
export {
	createSessionWithSkillBaseline,
	getSessionMessagesWithSkillBaseline,
	prewarmWorkspaceSkillLoad,
	reloadSessionResourcesWithSkillBaseline,
} from "./skillLoad";
export { openSpeechSocket } from "./speech";
export type { ConnectionStatus, TransportOptions } from "./transport";
export {
	getTransport,
	initTransport,
	loadWorkspaceRows,
	respondToTool,
	runHostUpdate,
	supportsChangeMutations,
	supportsExtensionSettings,
	supportsFonts,
	supportsHostUpdateRun,
	supportsKeybindings,
	supportsPlanReview,
	supportsPlanSummaryGeneration,
	supportsRichAnchors,
	supportsSpeech,
	supportsTextSearch,
	supportsTurnChanges,
	supportsUserThemes,
	updateKeybindings,
} from "./wireTransport";

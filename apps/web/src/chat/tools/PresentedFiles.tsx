import { RiFileLine } from "@remixicon/react";
import { resultText, type ToolRenderProps } from "@thinkrail/extension-api/web";
import { useT } from "@thinkrail/locales/react";
import { fileName, isRecord, projectRelativePath } from "../../lib";
import { workspaceFileTarget } from "../fileTargets";

export function readPresentedFiles(result: unknown): string[] {
	const details = isRecord(result) ? result.details : undefined;
	if (!isRecord(details) || !Array.isArray(details.files)) return [];
	return [
		...new Set(
			details.files.filter(
				(path): path is string =>
					typeof path === "string" &&
					workspaceFileTarget(path) !== null &&
					projectRelativePath(path) === path,
			),
		),
	];
}

export function PresentedFiles({ result, status, onOpenFile }: ToolRenderProps) {
	const t = useT();
	if (status === "error") {
		return (
			<pre
				data-testid="tool-present-files"
				data-status={status}
				className="overflow-auto whitespace-pre-wrap text-feedback-error tr-code-text"
			>
				{resultText(result) || t("chat.presentFiles.failed")}
			</pre>
		);
	}
	if (status === "running") {
		return (
			<p
				data-testid="tool-present-files"
				data-status={status}
				className="text-text-muted tr-text-metadata"
			>
				{t("chat.presentFiles.publishing")}
			</p>
		);
	}
	const files = readPresentedFiles(result);
	return (
		<div
			data-testid="tool-present-files"
			data-status={status}
			className="flex max-w-[480px] flex-col gap-8"
		>
			{files.map((path) => (
				<button
					key={path}
					type="button"
					data-testid="tool-present-file"
					data-path={path}
					title={path}
					disabled={!onOpenFile}
					onClick={() => onOpenFile?.(path)}
					className="flex w-full min-w-0 items-center gap-8 rounded-md border border-border-default bg-container-elevated-bg px-12 py-8 text-left enabled:hover:bg-control-bg-hovered focus-visible:focus-ring"
				>
					<RiFileLine className="size-16 shrink-0 text-text-muted" />
					<span className="truncate tr-text-ui text-text-default">{fileName(path)}</span>
				</button>
			))}
		</div>
	);
}

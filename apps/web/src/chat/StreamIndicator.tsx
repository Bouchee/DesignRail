import { type Translator, useT } from "@thinkrail/locales/react";
import { useEffect, useState } from "react";
import { RunningIcon } from "@/components/RunningIcon";
import { formatElapsed } from "./SessionStatsBar";
import { designLabel, designOperations } from "./tools/DesignReceipt";
import type { ChatTurn, ToolResultState } from "./types";

export const CHAT_STATUS_SLOT_HEIGHT = 40;

export type StreamPhase = "working" | "thinking" | "running-tool" | "writing" | "compacting";

export interface StreamStatus {
	phase: StreamPhase;
	toolName?: string;
	startedAt?: number;
}

export function streamStatus(
	turns: ChatTurn[],
	currentAssistantId: string | null,
	toolResults: Record<string, ToolResultState>,
): StreamStatus {
	const lastTurn = turns.at(-1);
	if (lastTurn?.kind === "compaction" && lastTurn.status === "running")
		return { phase: "compacting" };
	const active =
		turns.find(
			(t): t is Extract<ChatTurn, { kind: "assistant" }> =>
				t.kind === "assistant" && t.id === currentAssistantId,
		) ?? (currentAssistantId == null && lastTurn?.kind === "assistant" ? lastTurn : undefined);
	const last = active?.message.content.at(-1);
	if (!last) return { phase: "working" };
	if (last.type === "toolCall" && toolResults[last.id]?.status === "running")
		return { phase: "running-tool", toolName: last.name };
	if (last.type === "text") return last.text.trim() ? { phase: "writing" } : { phase: "working" };
	if (last.type === "thinking")
		return last.thinking.trim() ? { phase: "thinking" } : { phase: "working" };
	return { phase: "working" };
}

export function phaseLabel(t: Translator, { phase, toolName }: StreamStatus): string {
	switch (phase) {
		case "thinking":
			return t("chat.activity.thinkingLive");
		case "writing":
			return t("chat.stream.writing");
		case "running-tool":
			return toolName
				? t("chat.stream.runningTool", {
						tool: designOperations.has(toolName) ? designLabel(t, toolName) : toolName,
					})
				: t("chat.stream.runningAnyTool");
		case "compacting":
			return t("chat.compaction.running");
		default:
			return t("chat.activity.working");
	}
}

const ELAPSED_VISIBLE_MS = 500;

export function nextElapsedTickMs(startedAt: number, now: number): number {
	return 1000 - ((((now - startedAt + 500) % 1000) + 1000) % 1000);
}

export function elapsedText(t: Translator, startedAt: number | null, now: number): string | null {
	if (startedAt === null || now - startedAt < ELAPSED_VISIBLE_MS) return null;
	return formatElapsed(t, now - startedAt);
}

function LiveElapsed({ startedAt }: { startedAt: number }) {
	const t = useT();
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout>;
		const schedule = (from: number) => {
			timer = setTimeout(
				() => {
					const current = Date.now();
					setNow(current);
					schedule(current);
				},
				nextElapsedTickMs(startedAt, from),
			);
		};
		schedule(Date.now());
		return () => clearTimeout(timer);
	}, [startedAt]);
	const elapsed = elapsedText(t, startedAt, now);
	return elapsed ? (
		<span
			data-testid="stream-elapsed"
			aria-hidden="true"
			className="shrink-0 whitespace-nowrap text-text-subtle tabular-nums"
		>
			({elapsed})
		</span>
	) : null;
}

export function StreamIndicator({ status }: { status: StreamStatus }) {
	const t = useT();
	return (
		<div
			data-testid="stream-indicator"
			data-phase={status.phase}
			role="status"
			aria-live="polite"
			className="flex min-w-0 items-center gap-8 overflow-hidden py-4 text-text-muted tr-text-metadata"
		>
			<span aria-hidden="true" className="flex shrink-0">
				<RunningIcon className="size-16 text-primary" />
			</span>
			<span className="min-w-0 truncate">{phaseLabel(t, status)}</span>
			{status.startedAt !== undefined ? (
				<LiveElapsed key={status.startedAt} startedAt={status.startedAt} />
			) : null}
		</div>
	);
}

export function StreamStatusSlot({
	status,
	measureClassName = "mx-auto max-w-3xl",
}: {
	status: StreamStatus | null;
	measureClassName?: string;
}) {
	return (
		<div
			data-testid="chat-status-slot"
			data-active={status !== null}
			aria-hidden={status === null ? true : undefined}
			className={`${measureClassName} h-40 overflow-hidden px-chat-gutter`}
		>
			{status ? <StreamIndicator status={status} /> : null}
		</div>
	);
}

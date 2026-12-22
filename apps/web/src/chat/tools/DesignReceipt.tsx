import { resultText, type ToolRenderProps } from "@thinkrail/extension-api/web";
import { type Translator, useT } from "@thinkrail/locales/react";
import { isRecord } from "../../lib";

export const designOperations = new Set([
	"requirements_prepare",
	"requirements_apply",
	"requirements_decide",
	"requirements_export",
	"requirements_resume",
	"requirements_read_view",
	"scheme_start",
	"scheme_stage",
	"scheme_calculate",
	"scheme_apply",
	"scheme_status",
	"scheme_revise",
	"scheme_review",
	"scheme_authorize_selection",
	"scheme_retry_review",
	"scheme_export",
	"scheme_preview",
	"scheme_task_resume",
	"scheme_save_direction",
	"scheme_reject_decision",
	"scheme_impact",
	"scheme_revise_direction",
	"scheme_draft_contract",
	"scheme_task_bind",
	"scheme_tasks",
	"selection_start",
	"selection_status",
	"selection_apply",
	"selection_decide",
	"selection_revise",
]);

export function designLabel(t: Translator, toolName: string) {
	switch (toolName) {
		case "scheme_preview":
			return t("chat.design.preview");
		case "scheme_impact":
			return t("chat.design.impact");
		case "scheme_save_direction":
			return t("chat.design.save");
		case "scheme_reject_decision":
			return t("chat.design.reject");
		case "scheme_revise_direction":
			return t("chat.design.revise");
		case "scheme_task_resume":
			return t("chat.design.resume");
	}
	if (toolName.startsWith("requirements_")) return t("chat.design.requirements");
	if (toolName.startsWith("selection_")) return t("chat.design.selection");
	return t("chat.design.scheme");
}
function receipt(result: unknown) {
	try {
		const value: unknown = JSON.parse(resultText(result));
		if (isRecord(value)) return value;
	} catch {}
	return isRecord(result) && isRecord(result.details) ? result.details : {};
}

export function DesignReceipt({ toolName, result, status }: ToolRenderProps) {
	const t = useT();
	const data = status === "running" ? {} : receipt(result);
	const mode =
		data.mode === "formal"
			? t("chat.design.formal")
			: data.mode === "exploratory"
				? t("chat.design.exploration")
				: null;
	const failed =
		status === "error" || data.ok === false || data.isError === true || data.reason === "blocked";
	function outcome() {
		if (status === "running") return t("chat.design.running");
		if (
			data.confirmation === "committed" &&
			isRecord(data.delivery) &&
			data.delivery.status === "failed"
		)
			return t("chat.design.deliveryFailed");
		if (data.confirmation === "committed" && data.impact === "failed")
			return t("chat.design.impactFailed");
		if (failed) return t("chat.design.error");
		if (data.selection_scope === "conditional") return t("chat.design.conditional");
		if (data.saved === true) return t("chat.design.saved");
		if (data.saved === false && toolName === "scheme_save_direction")
			return t("chat.design.incomplete");
		if (data.reason === "required_user") return t("chat.design.pending");
		return t("chat.design.done");
	}
	return (
		<div
			data-testid="design-receipt"
			className="flex flex-wrap items-center gap-8 tr-text-metadata"
		>
			<span className="text-text-default">{designLabel(t, toolName)}</span>
			{mode && <span className="text-text-muted">{mode}</span>}
			<span className={failed ? "text-feedback-error" : "text-text-muted"}>{outcome()}</span>
		</div>
	);
}

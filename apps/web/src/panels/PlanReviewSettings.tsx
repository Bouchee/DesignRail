import {
	isReviewAutoFixRounds,
	REVIEW_AUTO_FIX_ROUNDS,
	REVIEW_AUTO_FIX_ROUNDS_PROTOCOL_VERSION,
} from "@thinkrail/contracts";
import { useT } from "@thinkrail/locales/react";
import { cn } from "@thinkrail/ui/utils";
import { useState } from "react";
import { useAppStore } from "@/store";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { SettingsSwitch } from "./SettingsSwitch";
import { saveSettings } from "./saveSettings";
import { SETTINGS_INPUT, useSettingsDraft } from "./settingsDraft";

export function PlanReviewSettings() {
	const t = useT();
	const protocolVersion = useAppStore((s) => s.protocolVersion);
	const autoFix = useAppStore((s) => s.reviewAutoFix);
	const rounds = useAppStore((s) => s.reviewAutoFixRounds);
	const [saving, setSaving] = useState(false);
	const { min, max, default: defaultRounds } = REVIEW_AUTO_FIX_ROUNDS;
	const failure = t("settings.models.autoFixRoundsFailed");
	const { invalid, inputProps, submit } = useSettingsDraft({
		saved: String(rounds),
		isValid: (draft) => /^\d+$/.test(draft) && isReviewAutoFixRounds(Number(draft)),
		commit: (draft) => {
			const reviewAutoFixRounds = Number(draft);
			if (reviewAutoFixRounds === rounds) return undefined;
			return saveSettings({ reviewAutoFixRounds }, failure);
		},
	});

	if (protocolVersion === null || protocolVersion < REVIEW_AUTO_FIX_ROUNDS_PROTOCOL_VERSION)
		return null;

	const autoFixLabel = t("settings.models.autoFix");
	const roundsLabel = t("settings.models.autoFixRounds");
	const errorId = "review-autofix-rounds-error";
	return (
		<SettingsGroup title={t("settings.models.planReviewGroup")} testId="models-review-group">
			<SettingsRow
				label={autoFixLabel}
				description={t("settings.models.autoFixDescription")}
				settingId="auto-fix"
				control={
					<SettingsSwitch
						checked={autoFix}
						disabled={saving}
						label={autoFixLabel}
						testId="review-autofix-toggle"
						onChange={(reviewAutoFix) => {
							if (saving) return;
							setSaving(true);
							void saveSettings({ reviewAutoFix }, t("settings.models.autoFixFailed")).finally(() =>
								setSaving(false),
							);
						}}
					/>
				}
			/>
			<SettingsRow
				label={roundsLabel}
				description={
					<>
						{t("settings.models.autoFixRoundsDescription")}
						{invalid ? (
							<span id={errorId} className="block text-feedback-error tr-text-metadata">
								{t("settings.models.autoFixRoundsInvalid", { min, max })}
							</span>
						) : null}
					</>
				}
				settingId="auto-fix-rounds"
				testId="review-autofix-rounds-row"
				reset={{ changed: rounds !== defaultRounds, onReset: () => submit(String(defaultRounds)) }}
				control={
					<input
						type="number"
						min={min}
						max={max}
						step={1}
						inputMode="numeric"
						{...inputProps}
						disabled={!autoFix}
						aria-label={roundsLabel}
						aria-describedby={invalid ? errorId : undefined}
						data-testid="review-autofix-rounds-input"
						className={cn(SETTINGS_INPUT, "w-64 text-right")}
					/>
				}
			/>
		</SettingsGroup>
	);
}

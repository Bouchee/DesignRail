import { RiDownloadCloud2Line as DownloadCloud, RiRefreshLine as Refresh } from "@remixicon/react";
import type { HostUpdateNotice } from "@thinkrail/contracts";
import { T, useT } from "@thinkrail/locales/react";
import { Button } from "@thinkrail/ui/button";
import type { UpdatesController } from "./useUpdates";

interface UpdateSettingsProps {
	updates: UpdatesController;
}

type Translate = ReturnType<typeof useT>;

function hostNoticeCopy(
	t: Translate,
	state: HostUpdateNotice,
	requestFailed: boolean,
): { title: string; detail: string } {
	if (requestFailed || state.status === "failed") {
		return {
			title: t("updates.host.failed.title"),
			detail: t("updates.host.failed.detail"),
		};
	}
	switch (state.status) {
		case "running":
			return {
				title: t("updates.host.running.title", { version: state.availableVersion }),
				detail: t("updates.host.running.detail"),
			};
		case "succeeded":
			return {
				title: t("updates.host.succeeded.title", { version: state.availableVersion }),
				detail: t("updates.host.succeeded.detail"),
			};
		default:
			return {
				title: t("updates.host.available.title", { version: state.availableVersion }),
				detail:
					state.status === "available"
						? t("updates.host.available.detail")
						: t("updates.host.legacy.detail"),
			};
	}
}

export function UpdateSettings({ updates }: UpdateSettingsProps) {
	const t = useT();
	const { state: hostNotice, requestFailed } = updates;
	const { availableVersion, channel, currentVersion, status } = hostNotice;
	const copy = hostNoticeCopy(t, hostNotice, requestFailed);
	const available = status === undefined || status === "available";
	const running = status === "running";
	const succeeded = status === "succeeded";
	const failed = status === "failed" || requestFailed;
	const toneClass = failed
		? "text-feedback-error"
		: running
			? "text-feedback-info"
			: "text-primary";

	return (
		<section
			data-setting-row="software-updates"
			data-setting-id="software-updates"
			data-testid="settings-updates"
			tabIndex={-1}
			aria-label={t("updates.settings.title")}
			className="flex flex-col gap-16 focus-visible:focus-ring-inset"
		>
			<div className="flex flex-col gap-4">
				<h3 className="tr-title-section text-text-default">{t("updates.settings.title")}</h3>
				<p className="text-text-muted tr-text-metadata">{t("updates.settings.hostDescription")}</p>
			</div>

			<div
				data-testid="update-status"
				data-source="host"
				data-status={status ?? "legacy"}
				className="flex flex-col gap-12 rounded-sm border border-border-default bg-control-bg p-12"
			>
				<div className="flex items-start gap-8">
					<DownloadCloud aria-hidden="true" className={`mt-2 size-16 shrink-0 ${toneClass}`} />
					<div className="min-w-0 flex-1">
						<p className="tr-title-compact text-text-default">{copy.title}</p>
						<p className="text-text-muted tr-text-metadata">{copy.detail}</p>
					</div>
				</div>

				{running ? (
					<div className="flex flex-col gap-4">
						<progress
							max={100}
							aria-label={t("updates.progress.running")}
							className="h-4 w-full accent-primary"
						/>
						<span className="text-text-muted tr-text-metadata">
							{t("updates.progress.running")}
						</span>
					</div>
				) : null}

				{status === undefined || failed ? (
					<p
						data-testid="update-command-guidance"
						className="rounded-sm border border-border-default bg-container-elevated-bg p-8 text-text-default tr-text-ui"
					>
						<T
							i18nKey="updates.manualGuidance"
							components={[<code key="command" className="tr-code-text text-primary" />]}
						/>
					</p>
				) : null}

				{succeeded ? (
					<p
						data-testid="update-host-restart-guidance"
						className="rounded-sm border border-border-default bg-container-elevated-bg p-8 text-text-default tr-text-ui"
					>
						{t("updates.restartGuidance", { version: availableVersion })}
					</p>
				) : null}

				<div className="flex flex-wrap items-center justify-between gap-8 border-border-default border-t pt-8">
					<span data-testid="update-version" className="text-text-muted tr-text-metadata">
						{t("updates.version.current", { version: currentVersion, channel })}
					</span>
					{availableVersion ? (
						<span className="text-text-muted tr-text-metadata">
							{t("updates.version.available", { version: availableVersion })}
						</span>
					) : null}
				</div>
			</div>

			{updates.canRun && (available || failed) ? (
				<div className="flex flex-wrap justify-end gap-8">
					<Button
						variant={failed ? "outline" : "primary"}
						size="l"
						iconLeft={failed ? Refresh : DownloadCloud}
						data-testid={failed ? "update-retry" : "update-run-host"}
						onClick={updates.runUpdate}
					>
						{failed ? t("common.retry") : t("updates.action.run")}
					</Button>
				</div>
			) : null}
		</section>
	);
}

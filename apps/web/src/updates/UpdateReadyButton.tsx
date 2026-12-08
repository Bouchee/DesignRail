import { RiDownloadCloud2Line as DownloadCloud } from "@remixicon/react";
import { useT } from "@thinkrail/locales/react";
import { Button } from "@thinkrail/ui/button";
import type { UpdatesController } from "./useUpdates";

export function UpdateReadyButton({
	updates,
	onOpen,
}: {
	updates: UpdatesController;
	onOpen(): void;
}) {
	const t = useT();
	const { availableVersion, status } = updates.state;
	let label: string;
	let ariaLabel: string;
	if (updates.requestFailed || status === "failed") {
		label = t("updates.button.failed");
		ariaLabel = t("updates.button.failedLabel");
	} else if (status === "running") {
		label = t("updates.button.updatingHost");
		ariaLabel = availableVersion
			? t("updates.button.updatingHostVersionLabel", { version: availableVersion })
			: t("updates.button.updatingHostLabel");
	} else if (status === "succeeded") {
		label = t("updates.button.restartHost");
		ariaLabel = availableVersion
			? t("updates.button.restartHostVersionLabel", { version: availableVersion })
			: t("updates.button.restartHostLabel");
	} else {
		label = t("updates.button.available");
		ariaLabel = availableVersion
			? t("updates.button.hostAvailableVersionLabel", { version: availableVersion })
			: t("updates.button.hostAvailableLabel");
	}

	return (
		<Button
			variant="soft-primary"
			size="m"
			iconLeft={DownloadCloud}
			data-testid="update-ready"
			data-source="host"
			data-status={status ?? "legacy"}
			aria-label={ariaLabel}
			onClick={onOpen}
		>
			<span className="hidden md:inline">{label}</span>
		</Button>
	);
}

import { RiAddLine, RiSubtractLine } from "@remixicon/react";
import type { NativePageZoomAction, NativePageZoomBridge } from "@thinkrail/contracts";
import { T, useT } from "@thinkrail/locales/react";
import { IconButton } from "@thinkrail/ui/button";
import { type ChordCaps, chordCaps } from "@thinkrail/ui/keyboard";
import { Keycaps } from "@thinkrail/ui/keycaps";
import { DESKTOP_KEYS } from "@/keybindings";
import { useNativePageZoom } from "@/lib";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";

function ChordCapsInline({ chord }: { chord: ChordCaps }) {
	return <Keycaps keys={chordCaps(chord)} className="inline-flex align-middle" />;
}

export function InterfaceZoomGroup({ bridge }: { bridge: NativePageZoomBridge | null }) {
	const t = useT();
	if (!bridge) return null;
	return (
		<SettingsGroup
			title={t("settings.appearance.zoom.group")}
			description={t("settings.appearance.zoom.groupDescription")}
		>
			<InterfaceZoomRow bridge={bridge} />
		</SettingsGroup>
	);
}

function InterfaceZoomRow({ bridge }: { bridge: NativePageZoomBridge }) {
	const t = useT();
	const zoom = useNativePageZoom(bridge);
	if (zoom === null) return null;
	const percent = Math.round(zoom * 100);
	const request = (action: NativePageZoomAction) => bridge.request(action, "settings");
	return (
		<SettingsRow
			label={t("settings.appearance.zoom.label")}
			settingId="interface-zoom"
			reset={{ changed: zoom !== 1, onReset: () => request("reset") }}
			description={
				<T
					i18nKey="settings.appearance.zoom.description"
					components={[
						<ChordCapsInline key="out" chord={DESKTOP_KEYS.zoomOut} />,
						<ChordCapsInline key="in" chord={DESKTOP_KEYS.zoomIn} />,
						<ChordCapsInline key="reset" chord={DESKTOP_KEYS.zoomReset} />,
					]}
				/>
			}
			testId="interface-zoom"
			control={
				<div className="flex items-center gap-4">
					<IconButton
						variant="outline"
						icon={RiSubtractLine}
						label={t("settings.appearance.zoom.zoomOut")}
						tabIndex={0}
						data-testid="interface-zoom-out"
						onClick={() => request("out")}
					/>
					<span
						aria-live="polite"
						data-testid="interface-zoom-value"
						className="min-w-48 text-center tr-text-ui text-text-default tabular-nums"
					>
						{t("settings.appearance.zoom.value", { percent })}
					</span>
					<IconButton
						variant="outline"
						icon={RiAddLine}
						label={t("settings.appearance.zoom.zoomIn")}
						tabIndex={0}
						data-testid="interface-zoom-in"
						onClick={() => request("in")}
					/>
				</div>
			}
		/>
	);
}

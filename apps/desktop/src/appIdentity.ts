export const desktopIdentifier = "io.github.bouchee.raildesign";

export function desktopAppUserModelId(channel: string): string {
	if (channel === "stable") return desktopIdentifier;
	if (channel === "nightly" || channel === "dev") return `${desktopIdentifier}.${channel}`;
	throw new Error(`unknown release channel "${channel}"`);
}

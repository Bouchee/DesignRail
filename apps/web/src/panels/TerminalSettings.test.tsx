import { expect, test } from "bun:test";
import { WINDOWS_SHELL_SETTINGS_PROTOCOL_VERSION } from "@thinkrail/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { TerminalSettings, WindowsShellSettings } from "./TerminalSettings";

test("the Windows shell picker is hidden off Windows", () => {
	const markup = renderToStaticMarkup(
		<WindowsShellSettings
			platform="darwin"
			protocolVersion={WINDOWS_SHELL_SETTINGS_PROTOCOL_VERSION}
			value="auto"
			onSelect={() => {}}
		/>,
	);

	expect(markup).toBe("");
});

test("the Windows shell picker is hidden against older hosts", () => {
	const markup = renderToStaticMarkup(
		<WindowsShellSettings
			platform="win32"
			protocolVersion={WINDOWS_SHELL_SETTINGS_PROTOCOL_VERSION - 1}
			value="auto"
			onSelect={() => {}}
		/>,
	);

	expect(markup).toBe("");
});

test("Windows shows all four choices with the configured one active", () => {
	const markup = renderToStaticMarkup(
		<WindowsShellSettings
			platform="win32"
			protocolVersion={WINDOWS_SHELL_SETTINGS_PROTOCOL_VERSION}
			value="cmd"
			onSelect={() => {}}
		/>,
	);

	expect(markup).toContain("Windows shell");
	expect(markup).toContain('data-testid="terminal-shell-auto" data-active="false"');
	expect(markup).toContain('data-testid="terminal-shell-pwsh" data-active="false"');
	expect(markup).toContain('data-testid="terminal-shell-powershell" data-active="false"');
	expect(markup).toContain('data-testid="terminal-shell-cmd" data-active="true"');
});

test("copy on select is an opt-in switch on the Terminal settings page", () => {
	const markup = renderToStaticMarkup(<TerminalSettings />);
	expect(markup).toContain('data-setting-id="terminal-copy-on-select"');
	expect(markup).toMatch(
		/role="switch"[^>]*aria-checked="false"[^>]*data-testid="terminal-copy-on-select"/,
	);
});

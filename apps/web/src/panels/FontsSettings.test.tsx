import { afterEach, expect, test } from "bun:test";
import { TERMINAL_FONT_SIZE_PROTOCOL_VERSION } from "@thinkrail/contracts";
import { TooltipProvider } from "@thinkrail/ui/tooltip";
import { renderToStaticMarkup } from "react-dom/server";
import { useAppStore } from "@/store";
import { FontPreview, TerminalSizeRow } from "./FontsSettings";

const serverState = useAppStore.getInitialState();
const savedServer = { ...serverState };

afterEach(() => {
	Object.assign(serverState, savedServer);
});

function tag(html: string, testId: string): string {
	return html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
}

function renderRow(patch: Partial<typeof serverState>): string {
	Object.assign(serverState, patch);
	return renderToStaticMarkup(
		<TooltipProvider>
			<TerminalSizeRow />
		</TooltipProvider>,
	);
}

test("the terminal size row is hidden from a host that does not store it", () => {
	expect(renderRow({ protocolVersion: TERMINAL_FONT_SIZE_PROTOCOL_VERSION - 1 })).toBe("");
	expect(renderRow({ protocolVersion: null })).toBe("");
});

test("an empty terminal size shows the code size it follows and offers no reset", () => {
	const html = renderRow({
		protocolVersion: TERMINAL_FONT_SIZE_PROTOCOL_VERSION,
		codeFontSize: 15,
		terminalFontSize: null,
	});
	expect(html).toContain('data-setting-id="terminal-font-size"');
	expect(html).toContain("Terminal size");
	expect(html).toContain("Leave empty to use the code size.");
	const input = tag(html, "font-terminal-size-input");
	expect(input).toContain('value=""');
	expect(input).toContain('placeholder="15"');
	expect(input).toContain('aria-label="Terminal size in pixels"');
	expect(html).not.toContain('data-testid="settings-reset-terminal-font-size"');
});

test("a terminal size of its own is shown with a reset", () => {
	const html = renderRow({
		protocolVersion: TERMINAL_FONT_SIZE_PROTOCOL_VERSION,
		codeFontSize: 15,
		terminalFontSize: 18,
	});
	expect(tag(html, "font-terminal-size-input")).toContain('value="18"');
	expect(tag(html, "settings-reset-terminal-font-size")).toContain(
		'aria-label="Use the code font size"',
	);
});

test("the preview labels the terminal sample with the size it renders at", () => {
	const following = renderToStaticMarkup(<FontPreview codeFontSize={15} terminalFontSize={null} />);
	expect(following).toContain("Editor and diffs · 13 px");
	expect(following).toContain("Terminal · 15 px");
	expect(following).toMatch(/<pre class="tr-code-terminal /);
	const own = renderToStaticMarkup(<FontPreview codeFontSize={15} terminalFontSize={18} />);
	expect(own).toContain("Editor and diffs · 13 px");
	expect(own).toContain("Terminal · 18 px");
});

import { expect, test } from "bun:test";
import type { NativePageZoomBridge } from "@thinkrail/contracts";
import { TooltipProvider } from "@thinkrail/ui/tooltip";
import { renderToStaticMarkup } from "react-dom/server";
import { InterfaceZoomGroup } from "./InterfaceZoomSettings";

function render(zoom: number | null, desktop = true): string {
	const bridge: NativePageZoomBridge = {
		request: () => {},
		current: () => zoom,
		subscribe: () => () => {},
	};
	return renderToStaticMarkup(
		<TooltipProvider>
			<InterfaceZoomGroup bridge={desktop ? bridge : null} />
		</TooltipProvider>,
	);
}

test("a browser without the desktop page zoom bridge gets no Zoom group", () => {
	expect(render(null, false)).toBe("");
});

test("the desktop row shows native zoom and offers a reset when changed", () => {
	const html = render(0.873);
	expect(html).toContain('data-setting-id="interface-zoom"');
	expect(html).toContain("Interface zoom");
	expect(html).toMatch(/data-testid="interface-zoom-value"[^>]*>87%/);
	expect(html).toContain('data-testid="interface-zoom-out"');
	expect(html).toContain('data-testid="interface-zoom-in"');
	expect(html).toContain('data-testid="settings-reset-interface-zoom"');
	expect(render(1)).not.toContain('data-testid="settings-reset-interface-zoom"');
	expect(render(null)).not.toContain('data-setting-id="interface-zoom"');
});

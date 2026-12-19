import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const shellSource = readFileSync(new URL("./Shell.tsx", import.meta.url), "utf8");
const headerStart = shellSource.indexOf("<header");
const headerEnd = shellSource.indexOf("</header>");
const header = shellSource.slice(headerStart, headerEnd);

test("Shell places all direct header buttons inside topbar-actions", () => {
	const actionOpenings = [...header.matchAll(/<div\b[^>]*data-testid="topbar-actions"[^>]*>/g)];
	expect(actionOpenings).toHaveLength(1);
	const actionOpening = actionOpenings[0];
	if (!actionOpening || actionOpening.index === undefined)
		throw new Error("missing action cluster");
	const openingEnd = actionOpening.index + actionOpening[0].length;
	let depth = 1;
	let closeStart: number | undefined;
	const divTags = /<\/?div\b[^>]*>/g;
	divTags.lastIndex = openingEnd;
	for (const match of header.matchAll(divTags)) {
		if (match.index === undefined) continue;
		if (match[0].startsWith("</div")) {
			depth -= 1;
			if (depth === 0) {
				closeStart = match.index;
				break;
			}
		} else if (!match[0].endsWith("/>") && !match[0].endsWith(" />")) {
			depth += 1;
		}
	}
	expect(closeStart).toBeDefined();
	const buttons = [...header.matchAll(/<(?:button|Button|IconButton)\b/g)];
	expect(buttons.length).toBeGreaterThan(0);
	for (const button of buttons) {
		expect(button.index).toBeGreaterThanOrEqual(openingEnd);
		expect(button.index).toBeLessThan(closeStart ?? -1);
	}
});

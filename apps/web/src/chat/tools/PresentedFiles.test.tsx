import { expect, test } from "bun:test";
import type { ToolRenderProps } from "@thinkrail/extension-api/web";
import { renderToStaticMarkup } from "react-dom/server";
import { PresentedFiles, readPresentedFiles } from "./PresentedFiles";

const report = ".raildesign/context/工程 报告.md";

test("only canonical paths from result details become publication cards", () => {
	const spaced = ".raildesign/context/ report.md ";
	expect(
		readPresentedFiles({
			details: {
				files: [
					report,
					report,
					"../secret",
					"/tmp/out",
					".raildesign/context/../other",
					spaced,
					false,
				],
			},
		}),
	).toEqual([report, spaced]);
	expect(readPresentedFiles({ files: [report] })).toEqual([]);
	expect(readPresentedFiles({ content: [{ type: "text", text: report }] })).toEqual([]);
});

test("failed or pending publications never render clickable file cards", () => {
	const props: ToolRenderProps = {
		toolCallId: "publish-call",
		toolName: "present_files",
		args: { filepaths: [report] },
		result: { details: { files: [report] } },
		status: "done",
		streaming: false,
		onOpenFile: () => {},
	};
	expect(renderToStaticMarkup(<PresentedFiles {...props} />)).toContain(`data-path="${report}"`);
	for (const status of ["error", "running"] as const) {
		expect(renderToStaticMarkup(<PresentedFiles {...props} status={status} />)).not.toContain(
			'data-testid="tool-present-file"',
		);
	}
});

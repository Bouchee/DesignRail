import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type SettingsDraft, useSettingsDraft } from "./settingsDraft";

test("blur from an old render cannot undo an explicit reset before the host echoes it", () => {
	const commits: string[] = [];
	let input!: SettingsDraft;
	function Field() {
		input = useSettingsDraft({
			saved: "2",
			isValid: () => true,
			commit: (value) => {
				commits.push(value);
				return Promise.resolve(true);
			},
		});
		return null;
	}
	renderToStaticMarkup(<Field />);
	input.submit("");
	input.inputProps.onBlur();
	expect(commits).toEqual([""]);
});

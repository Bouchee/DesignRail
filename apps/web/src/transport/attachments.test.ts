import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { CHAT_ATTACHMENT_UPLOAD_HEADER } from "@thinkrail/contracts";
import { uploadPromptFiles } from "./attachments";
import * as fonts from "./fonts";

const base = "https://attachment-test.invalid/attachments/";
const signal = new AbortController().signal;

afterEach(() => mock.restore());

test("file transport posts the picked bytes to the specified workspace", async () => {
	spyOn(fonts, "hostUrl").mockReturnValue(base);
	const fetchMock = spyOn(globalThis, "fetch").mockResolvedValueOnce(
		Response.json({
			ok: true,
			path: ".designrail/context/attachments/图纸 A.txt",
			cleanupId: "5ec756ce-6e57-4314-a6b4-a78da7db91c3",
		}),
	);
	const file = new File(["fixture"], "图纸 A.txt");
	await expect(uploadPromptFiles([file], "work & id", signal)).resolves.toHaveLength(1);
	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(fetchMock.mock.calls[0]).toEqual([
		`${base}${encodeURIComponent(file.name)}?workspace=work+%26+id`,
		{
			method: "PUT",
			headers: { [CHAT_ATTACHMENT_UPLOAD_HEADER.name]: CHAT_ATTACHMENT_UPLOAD_HEADER.value },
			body: file,
			signal,
		},
	]);
});

test("a refused staged upload releases earlier receipts without substituting a workspace path", async () => {
	spyOn(fonts, "hostUrl").mockReturnValue(base);
	const id = "5ec756ce-6e57-4314-a6b4-a78da7db91c3";
	const fetchMock = spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json({ ok: true, attachmentId: id }))
		.mockResolvedValueOnce(Response.json({ ok: false, error: "too-large" }, { status: 413 }))
		.mockResolvedValueOnce(Response.json({ ok: true }));
	await expect(
		uploadPromptFiles(
			[new File(["first"], "one.txt"), new File(["second"], "two.txt")],
			undefined,
			signal,
		),
	).rejects.toThrow("too-large");
	expect(fetchMock.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
		[`${base}one.txt`, "PUT"],
		[`${base}two.txt`, "PUT"],
		[`${base}${id}`, "DELETE"],
	]);
});

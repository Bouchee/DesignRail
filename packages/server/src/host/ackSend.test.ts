import { expect, jest, test } from "bun:test";
import { ackSend } from "./ackSend";

test("a rejection inside the window rethrows (the client must see a refused send)", async () => {
	await expect(ackSend(Promise.reject(new Error("no API key")), 50)).rejects.toThrow("no API key");
});

test("a resolution inside the window acks immediately", async () => {
	const start = Date.now();
	await ackSend(Promise.resolve(), 5_000);
	expect(Date.now() - start).toBeLessThan(1_000);
});

test("a still-running turn is acked at the window; its later rejection is swallowed", async () => {
	let rejectRun: (err: Error) => void = () => {};
	const run = new Promise<void>((_, reject) => {
		rejectRun = reject;
	});
	jest.useFakeTimers();
	try {
		let acked = false;
		const ack = ackSend(run, 20).then(() => {
			acked = true;
		});
		jest.advanceTimersByTime(19);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		expect(acked).toBe(false);
		jest.advanceTimersByTime(1);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		expect(acked).toBe(true);
		await ack;
	} finally {
		jest.useRealTimers();
	}

	rejectRun(new Error("late turn fault"));
	await Bun.sleep(0);
});

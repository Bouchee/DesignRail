import type { Logger } from "../log";

function formatCounts(counts: ReadonlyMap<string, number>): string {
	return [...counts].map(([method, count]) => `${method} ×${count}`).join(", ");
}

export function createAbandonmentReporter(log: Pick<Logger, "debug" | "warn">) {
	const counts = new Map<string, number>();
	return {
		record(methods: readonly string[]): void {
			if (methods.length === 0) return;
			const batch = new Map<string, number>();
			for (const method of methods) batch.set(method, (batch.get(method) ?? 0) + 1);
			for (const [method, count] of batch) counts.set(method, (counts.get(method) ?? 0) + count);
			log.debug(`requests abandoned before their handlers settled: ${formatCounts(batch)}`);
		},
		flush(): void {
			if (counts.size === 0) return;
			log.warn(`abandoned request summary: ${formatCounts(counts)}`);
			counts.clear();
		},
	};
}

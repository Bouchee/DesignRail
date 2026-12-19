import { THINKING_LEVELS, type ThinkingLevel } from "@thinkrail/contracts";

export { THINKING_LEVELS };

const levels = new Set<string>(THINKING_LEVELS);

export function isThinkingLevel(value: string): value is ThinkingLevel {
	return levels.has(value);
}

import { join } from "node:path";
import { SpecIndex } from "../index.ts";
import questions from "./questions.json";
import { type BenchQuestion, formatReport, scoreQuestions } from "./score.ts";

const root = process.argv[2] ?? join(import.meta.dir, "../../../..");
const entries = new SpecIndex(root).contentEntries();

function liveReport(items: readonly BenchQuestion[]) {
	const targets = items.map(({ live, ...question }) => ({ ...question, ...live }));
	return formatReport(scoreQuestions(entries, targets));
}

console.log(`${entries.length} specs under ${root}\n`);
console.log(liveReport(questions.questions));
console.log("\nExpected misses (paraphrases with no shared words):");
console.log(liveReport(questions.misses));

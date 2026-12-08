import assert from "node:assert/strict";
import { assistantMessage, modelResponse, ScriptedModel } from "@openai/agents/testing";
import { configureAgentModelFactory } from "./modelConfiguration";
import {
	getSessionMessages,
	getSessionState,
	promptSession,
	sessionResources,
} from "./sdkSessionManager";
import { readSessionRecord } from "./sessionStore";

const [sessionId, cwd] = process.argv.slice(2);
if (!sessionId || !cwd) throw new Error("Missing restart fixture identity");
const model = new ScriptedModel([modelResponse([assistantMessage("done")])]);
configureAgentModelFactory(() => model);
await getSessionMessages(sessionId, "workspace", cwd);
const resources = await sessionResources("workspace", sessionId);
assert.equal(model.calls.length, 0);
assert(
	resources.subagents.some(
		(row) => row.childSessionId === "detached" && row.interrupted && row.status === "aborted",
	),
);
assert(resources.subagents.some((row) => row.childSessionId === "foreground" && row.interrupted));
await promptSession(sessionId, "Continue after restarting");
assert.equal(getSessionState(sessionId).completion?.outcome, "succeeded");
const input = model.calls[0]?.request.input;
assert(Array.isArray(input));
const notices = input.flatMap((item) =>
	"role" in item &&
	item.role === "user" &&
	typeof item.content === "string" &&
	item.content.startsWith("Host status:")
		? [item.content]
		: [],
);
assert.equal(notices.length, 1);
assert.match(notices[0] ?? "", /"id":"detached"/);
assert.match(notices[0] ?? "", /"id":"owned-command"/);
assert.doesNotMatch(
	notices[0] ?? "",
	/"id":"foreground"|"id":"stopped-command"|"id":"foreign-command"/,
);
const saved = readSessionRecord(sessionId);
assert.equal(
	saved?.messages.filter(
		(item) => item.role === "custom" && item.customType === "resource-interruptions",
	).length,
	1,
);
model.assertComplete();

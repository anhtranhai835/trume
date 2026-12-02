import { expect, test } from "bun:test";
import { claudeToEvent } from "../src/adapters/claude.ts";
import { codexToEvent } from "../src/adapters/codex.ts";

const codexBase = {
	session_id: "s",
	cwd: "C:/proj",
	transcript_path: null,
};

test("Codex null fields parse as missing values", () => {
	expect(
		codexToEvent({
			...codexBase,
			hook_event_name: "SubagentStop",
			agent_id: "a",
			agent_type: "reviewer",
			stop_hook_active: false,
			last_assistant_message: null,
			agent_transcript_path: null,
		}),
	).toMatchObject({ kind: "subagent-stop", agentType: "reviewer" });
	expect(
		codexToEvent({
			...codexBase,
			hook_event_name: "PostModelRequest",
			model: "gpt",
			status: "ok",
			token_usage: null,
		}),
	).toMatchObject({ kind: "ignored" });
	expect(
		codexToEvent({
			...codexBase,
			hook_event_name: "PostToolUse",
			tool_name: "Bash",
			tool_use_id: "t",
			tool_input: { command: "ls" },
			tool_response: { output: "x" },
		}),
	).toMatchObject({ kind: "tool-post" });
});

test("a Claude tool failure with odd input still parses", () => {
	expect(
		claudeToEvent({
			session_id: "s",
			cwd: "C:/proj",
			transcript_path: "t.jsonl",
			hook_event_name: "PostToolUseFailure",
			tool_name: "Edit",
			tool_use_id: "t",
			tool_input: "not an object",
			error: "bad input",
		}),
	).toMatchObject({ kind: "tool-post", result: { ok: false } });
});

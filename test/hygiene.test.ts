import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeHookResponse } from "../src/core/event.ts";
import {
	handoffReminder,
	loadHandoff,
	promptHygiene,
	readClaudeContextTokens,
	recordNextInvocation,
	recordSessionTokens,
	takeNextInvocation,
} from "../src/core/hygiene.ts";
import { readProjectConfig } from "../src/core/project.ts";
import {
	readState,
	stateFilePath,
	updateState,
	writeAtomic,
} from "../src/core/state.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-hygiene-"));
	mkdirSync(join(root, "trume"), { recursive: true });
	mkdirSync(join(root, ".trume"), { recursive: true });
	writeFileSync(
		join(root, "trume", "project.yaml"),
		"context:\n  warn: 1000\n  handoff: 2000\n",
	);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const config = () => readProjectConfig(root);

test("prompts for handoff when a long session leaves its task", () => {
	seedTask("T01", "code");
	recordSessionTokens(root, "main", 2100);
	promptHygiene(root, "main", config());
	updateState(stateFilePath(root), (state) => {
		delete state.task;
	});
	expect(promptHygiene(root, "main", config()).lines.join("\n")).toContain(
		"moved from task T01 to other work",
	);
	expect(promptHygiene(root, "main", config()).lines).toEqual([]);
});

function seedTask(id: string, phase: "code" | "done") {
	writeAtomic(
		stateFilePath(root),
		`${JSON.stringify({
			...readState(stateFilePath(root)),
			task: {
				id,
				phase,
				reqs: [],
				baseTestSnapshots: {},
				lockedTests: {},
			},
		})}\n`,
	);
}

describe("readClaudeContextTokens", () => {
	test("sums input, cache read and cache creation of the last assistant turn", () => {
		const path = join(root, "session.jsonl");
		const usage = (input: number) => ({
			type: "assistant",
			message: {
				role: "assistant",
				usage: {
					input_tokens: input,
					cache_read_input_tokens: 100,
					cache_creation_input_tokens: 10,
					output_tokens: 5,
				},
			},
		});
		writeFileSync(
			path,
			[
				JSON.stringify(usage(1)),
				JSON.stringify({ type: "user", message: { role: "user" } }),
				JSON.stringify(usage(2)),
				"{broken",
				"",
			].join("\n"),
		);
		expect(readClaudeContextTokens(path)).toBe(112);
	});

	test("returns undefined when the transcript is missing or has no usage", () => {
		expect(readClaudeContextTokens(undefined)).toBeUndefined();
		expect(
			readClaudeContextTokens(join(root, "missing.jsonl")),
		).toBeUndefined();
		const path = join(root, "empty.jsonl");
		writeFileSync(path, '{"type":"user"}\n');
		expect(readClaudeContextTokens(path)).toBeUndefined();
	});
});

describe("context thresholds", () => {
	test("defaults to 60k between steps, with 100k warn and 150k handoff", () => {
		writeFileSync(join(root, "trume", "project.yaml"), "schemaVersion: 1\n");
		expect(config().context).toEqual({
			warn: 100000,
			handoff: 150000,
			stepHandoff: 60000,
		});
	});

	test("accepts a handoff threshold below the unused warn threshold", () => {
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"context:\n  warn: 500\n  handoff: 100\n",
		);
		expect(config().context.handoff).toBe(100);
	});
});

describe("promptHygiene", () => {
	test("stays silent below the warn threshold", () => {
		recordSessionTokens(root, "s1", 999);
		expect(promptHygiene(root, "s1", config())).toEqual({ lines: [] });
	});

	test("never asks for a handoff on a prompt while work is in progress", () => {
		recordSessionTokens(root, "s1", 5000);
		expect(promptHygiene(root, "s1", config())).toEqual({ lines: [] });
		seedTask("T01", "code");
		expect(promptHygiene(root, "s1", config())).toEqual({ lines: [] });
	});

	test("asks once when the session moves to another task past the handoff threshold", () => {
		seedTask("T01", "code");
		recordSessionTokens(root, "s1", 10);
		expect(promptHygiene(root, "s1", config())).toEqual({ lines: [] });
		seedTask("T02", "code");
		recordSessionTokens(root, "s1", 2500);
		const switched = promptHygiene(root, "s1", config());
		expect(switched.lines.join("\n")).toContain(
			'open a new chat and say "continue", then stop',
		);
		expect(switched.lines.join("\n")).toContain("T01");
		expect(switched.lines.join("\n")).toContain("T02");
		expect(switched.lines.join("\n")).toContain("trume/handoff.md");
		expect(promptHygiene(root, "s1", config())).toEqual({ lines: [] });
	});

	test("treats a task finished in this session as a switch", () => {
		seedTask("T01", "code");
		recordSessionTokens(root, "s1", 2500);
		promptHygiene(root, "s1", config());
		seedTask("T01", "done");
		const done = promptHygiene(root, "s1", config());
		expect(done.lines.join("\n")).toContain("T01");
		expect(done.lines.join("\n")).toContain("trume/handoff.md");
	});

	test("does not warn about a task switch below the warn threshold", () => {
		seedTask("T01", "code");
		recordSessionTokens(root, "s1", 10);
		promptHygiene(root, "s1", config());
		seedTask("T02", "code");
		expect(promptHygiene(root, "s1", config())).toEqual({ lines: [] });
	});

	test("never starts a context line with [ or {", () => {
		recordSessionTokens(root, "s1", 5000);
		for (const line of promptHygiene(root, "s1", config()).lines) {
			expect(line).not.toMatch(/^[[{]/);
		}
	});
});

describe("handoffReminder", () => {
	test("asks once per session to write the handoff at the handoff threshold", () => {
		recordSessionTokens(root, "s1", 1999);
		expect(handoffReminder(root, "s1", config())).toBeUndefined();
		recordSessionTokens(root, "s1", 2000);
		const reason = handoffReminder(root, "s1", config());
		expect(reason).toContain("trume/handoff.md");
		expect(reason).toContain("30");
		expect(reason).toContain("in English");
		expect(reason).toContain("trume:handoff");
		expect(handoffReminder(root, "s1", config())).toBeUndefined();
	});

	test("waits for the open task to finish before asking", () => {
		seedTask("T01", "code");
		recordSessionTokens(root, "s1", 5000);
		expect(handoffReminder(root, "s1", config())).toBeUndefined();
		seedTask("T01", "done");
		expect(handoffReminder(root, "s1", config())).toContain("trume/handoff.md");
	});

	test("keeps the session map bounded", () => {
		for (let i = 0; i < 30; i++) recordSessionTokens(root, `s${i}`, i);
		const sessions = readState(stateFilePath(root)).sessions ?? {};
		expect(Object.keys(sessions).length).toBe(20);
		expect(sessions.s29?.tokens).toBe(29);
	});
});

test("attributes a shell next invocation once to its own session", () => {
	recordSessionTokens(root, "other", 100_000);
	expect(takeNextInvocation(root)).toBeUndefined();
	recordNextInvocation(root, "shell", 60_001);
	expect(takeNextInvocation(root)).toBe("shell");
	expect(takeNextInvocation(root)).toBeUndefined();
	expect(readState(stateFilePath(root)).sessions?.shell?.tokens).toBe(60_001);
});

describe("loadHandoff", () => {
	test("loads a new or changed handoff once, capped at 30 lines", () => {
		expect(loadHandoff(root)).toBeUndefined();
		const handoff = join(root, "trume", "handoff.md");
		const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
		writeFileSync(handoff, `${lines.join("\n")}\n`);
		const text = loadHandoff(root) ?? "";
		expect(text).toContain("line 1");
		expect(text).toContain("line 30");
		expect(text).not.toContain("line 31");
		expect(text).not.toMatch(/^[[{]/);
		expect(loadHandoff(root)).toBeUndefined();
		writeFileSync(handoff, "new goal\n");
		expect(loadHandoff(root)).toContain("new goal");
	});
});

describe("encodeHookResponse context notice", () => {
	test("shows the notice to the Claude user and keeps plain text for Codex", () => {
		const decision = { type: "context", text: "ctx\n", notice: "xem" } as const;
		const claude = encodeHookResponse(
			{ cli: "claude", kind: "prompt" },
			decision,
		);
		expect(JSON.parse(claude.stdout)).toEqual({
			systemMessage: "xem",
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: "ctx\n",
			},
		});
		const codex = encodeHookResponse(
			{ cli: "codex", kind: "prompt" },
			decision,
		);
		expect(codex.stdout).toBe("ctx\n");
	});
});

test("a Claude subagent gets its context as SubagentStart additionalContext", () => {
	const decision = { type: "context", text: "skills\n" } as const;
	const claude = encodeHookResponse(
		{ cli: "claude", kind: "subagent-start" },
		decision,
	);
	expect(JSON.parse(claude.stdout)).toEqual({
		hookSpecificOutput: {
			hookEventName: "SubagentStart",
			additionalContext: "skills\n",
		},
	});
	expect(
		encodeHookResponse({ cli: "codex", kind: "subagent-start" }, decision)
			.stdout,
	).toBe("skills\n");
});

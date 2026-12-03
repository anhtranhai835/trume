import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	recordNextInvocation,
	takeNextInvocation,
	workflowAnnouncement,
} from "../src/core/sessions.ts";
import { readState, stateFilePath, writeAtomic } from "../src/core/state.ts";
import { encodeHookResponse } from "../src/hooks/event.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-sessions-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("attributes a shell next invocation once to its own session", () => {
	workflowAnnouncement(root, "other", "spec", true);
	expect(takeNextInvocation(root)).toBeUndefined();
	recordNextInvocation(root, "shell");
	expect(takeNextInvocation(root)).toBe("shell");
	expect(takeNextInvocation(root)).toBeUndefined();
});

test("keeps only the newest twenty workflow sessions", () => {
	for (let i = 0; i < 30; i++)
		workflowAnnouncement(root, String(i), "spec", true);
	const sessions = readState(stateFilePath(root)).sessions ?? {};
	expect(Object.keys(sessions)).toHaveLength(20);
	expect(sessions["9"]).toBeUndefined();
	expect(sessions["29"]?.workflowStep).toBe("spec");
});

test("retains workflow state written before context tracking was retired", () => {
	mkdirSync(join(root, ".trume"));
	const statePath = stateFilePath(root);
	const at = new Date().toISOString();
	writeAtomic(
		statePath,
		JSON.stringify({
			attempts: {},
			handoffLoaded: "a".repeat(64),
			sessions: {
				s: { tokens: 150_000, handoffAsked: true, workflowStep: "spec" },
			},
			overrides: { context: { at, by: "cli" }, guard: { at, by: "cli" } },
		}),
	);
	const state = readState(statePath);
	expect(state.sessions).toEqual({ s: { workflowStep: "spec" } });
	expect(state.overrides).toEqual({ guard: { at, by: "cli" } });
	expect(state).not.toHaveProperty("handoffLoaded");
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

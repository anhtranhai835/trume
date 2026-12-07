import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	recordNextInvocation,
	takeNextInvocation,
	workflowAnnouncement,
} from "../src/core/sessions.ts";
import {
	readState,
	stateFilePath,
	withFileLock,
	writeAtomic,
} from "../src/core/state.ts";
import { encodeHookResponse } from "../src/hooks/event.ts";

const { mkdirSync, mkdtempSync, rmSync } = fs;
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
			overrides: {
				context: { at, by: "cli" },
				guard: { at, by: "cli" },
				lock: { at, by: "cli" },
			},
		}),
	);
	const state = readState(statePath);
	expect(state.sessions).toEqual({ s: { workflowStep: "spec" } });
	expect(state.overrides).toEqual({ lock: { at, by: "cli" } });
	expect(state).not.toHaveProperty("handoffLoaded");
});

test("retries a busy replacement and leaves state untouched under a held lock", () => {
	mkdirSync(join(root, ".trume"));
	const location = stateFilePath(root);
	const rename = spyOn(fs, "renameSync").mockImplementationOnce(() => {
		throw Object.assign(new Error("file is busy"), { code: "EBUSY" });
	});
	try {
		writeAtomic(location, '{"attempts":{}}\n');
		expect(rename).toHaveBeenCalledTimes(2);
	} finally {
		rename.mockRestore();
	}
	expect(readState(location).attempts).toEqual({});
	fs.writeFileSync(`${location}.lock`, "");
	expect(() =>
		withFileLock(location, "state", () => writeAtomic(location, "bad"), 20),
	).toThrow("could not lock state");
	expect(readState(location).attempts).toEqual({});
	expect(() =>
		withFileLock(join(root, "missing", "state.json"), "state", () => {}),
	).toThrow("ENOENT");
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

test("rejects hook decisions that the recipient event cannot encode", () => {
	const event = { cli: "codex", kind: "session-end" } as const;
	for (const type of ["ask", "block", "continue"] as const) {
		expect(() =>
			encodeHookResponse(event, { type, reason: "details" }),
		).toThrow(`Cannot encode ${type} for codex session-end hooks`);
	}
	expect(() =>
		encodeHookResponse(event, { type: "context", text: "skills" }),
	).toThrow("Cannot encode context for codex session-end hooks");
});

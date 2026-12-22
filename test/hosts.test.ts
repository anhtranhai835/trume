import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyResponse, agyToEvent } from "../src/adapters/agy.ts";
import { cursorResponse, cursorToEvent } from "../src/adapters/cursor.ts";
import { startFeature } from "../src/core/feature.ts";
import { stagePath } from "../src/core/layout.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import type { HookDecision, HookEvent } from "../src/hooks/event.ts";
import { initProject } from "../src/install/init.ts";
import { runCli } from "./fixtures/cli.ts";

// Cursor (https://cursor.com/docs/hooks) and agy
// (https://antigravity.google/docs/hooks) hosts: each gets trume's hook
// decisions in its own response format, and init writes its native files.

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-hosts-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const read = (path: string) => readFileSync(join(root, path), "utf8");
const project = (clis: string) => {
	mkdirSync(join(root, "trume"), { recursive: true });
	writeFileSync(
		join(root, "trume", "project.yaml"),
		`mode: idea\ninstall: link\nclis: [${clis}]\n`,
	);
};
const hook = (host: string, payload: object) =>
	runCli(
		root,
		["hook", host, "--from", "project"],
		JSON.stringify({ ...payload, cwd: root }),
	);

test.each([
	[
		"Cursor denies a write to trume state, since it ignores ask",
		"cursor",
		() => ({
			hook_event_name: "preToolUse",
			conversation_id: "c",
			tool_name: "Write",
			tool_input: { file_path: join(root, ".trume", "state.json") },
		}),
		{ permission: "deny" },
	],
	[
		"agy asks before a write to trume state",
		"agy",
		() => ({
			hookEventName: "PreToolUse",
			conversationId: "c",
			toolCall: {
				name: "write_to_file",
				args: { TargetFile: join(root, ".trume", "state.json") },
			},
		}),
		{ decision: "ask" },
	],
	[
		"Cursor gets the session context as additional_context",
		"cursor",
		() => ({ hook_event_name: "sessionStart", conversation_id: "c" }),
		{ additional_context: expect.stringContaining("trume:") },
	],
	[
		"agy gets the session context as an injected system message",
		"agy",
		() => ({ hookEventName: "SessionStart", conversationId: "c" }),
		{
			injectSteps: [
				{ systemMessage: { systemMessage: expect.stringContaining("trume:") } },
			],
		},
	],
])("%s", async (_name, host, payload, expected) => {
	project("cursor, agy");
	const { code, stdout } = await hook(host, payload());
	expect(code).toBe(0);
	expect(JSON.parse(stdout)).toMatchObject(expected);
});

test("E11: REQ-1 agy file and search paths protect digested originals", async () => {
	project("agy");
	const folder = join(root, "trume/00-inputs");
	const file = join(folder, "source.md");
	for (const [name, args, expected] of [
		["view_file", { AbsolutePath: file }, "deny"],
		["read_file", { Path: file }, "deny"],
		["grep_search", { SearchPath: folder, Query: "login" }, "deny"],
		["grep_search", { SearchPath: root, Query: file }, undefined],
	] as const) {
		const { stdout } = await hook("agy", {
			hookEventName: "PreToolUse",
			conversationId: "c",
			toolCall: { name, args },
		});
		expect(JSON.parse(stdout).decision).toBe(expected);
	}
});

test("E6: REQ-1 an agy-only project records its reviewer's verdict", async () => {
	project("agy");
	startFeature(root, "Login");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "spec";
	});
	const { feature } = readState(stateFilePath(root));
	if (!feature) throw new Error("no feature");
	const spec = stagePath(feature, "spec");
	mkdirSync(join(root, "trume/03-specs"), { recursive: true });
	writeFileSync(join(root, spec), "## Goal\nLog in.\n");
	const transcriptPath = join(root, "transcript.jsonl");
	const review = async (child: string, args: object, path: string) => {
		await hook("agy", {
			hookEventName: "PostToolUse",
			conversationId: "main",
			rootConversationId: "main",
			toolCall: { name: "invoke_subagent", args },
			result: `Created the following subagent:\n{\n  "conversationId":  "${child}"\n}`,
			error: "",
		});
		const report = `Reviewed: ${spec}\nVERDICT: pass`;
		writeFileSync(
			transcriptPath,
			[
				{ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "Review" },
				{
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					tool_calls: [{ name: "send_message", args: { Message: report } }],
				},
				{ source: "MODEL", type: "PLANNER_RESPONSE", content: "Sent." },
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n"),
		);
		await hook("agy", {
			hookEventName: "Stop",
			conversationId: child,
			rootConversationId: "main",
			transcriptPath: path,
		});
		return readState(stateFilePath(root)).documentReviews?.[spec];
	};
	const reviewer = { Prompt: "Review", TypeName: "reviewer" };
	// Only the reviewer agent's own readable answer counts.
	expect(
		await review(
			"child-1",
			{ ...reviewer, TypeName: "researcher" },
			transcriptPath,
		),
	).toBeUndefined();
	expect(
		await review("child-2", reviewer, join(root, "missing.jsonl")),
	).toBeUndefined();
	// agy 1.5.31 sends one agent per call; its docs describe a Subagents list.
	expect(
		await review("child-3", { Subagents: [reviewer] }, transcriptPath),
	).toBeDefined();
});

test("the Claude hooks Cursor imports from .claude/settings.json stay silent", async () => {
	project("claude, cursor");
	const { code, stdout } = await hook("claude", {
		hook_event_name: "PreToolUse",
		cursor_version: "2.0",
		session_id: "s",
		transcript_path: "t.jsonl",
		tool_name: "Write",
		tool_use_id: "t",
		tool_input: { file_path: join(root, ".trume", "state.json"), content: "x" },
	});
	expect({ code, stdout }).toEqual({ code: 0, stdout: "" });
});

test("init writes the Cursor and agy hooks, agents and guide", () => {
	initProject(root, {
		mode: "idea",
		language: "English",
		force: false,
		clis: ["cursor", "agy"],
	});
	const cursor = JSON.parse(read(".cursor/hooks.json"));
	expect(cursor.version).toBe(1);
	expect(cursor.hooks.preToolUse).toEqual([
		{ command: "trume hook cursor --from project" },
	]);
	const agy = JSON.parse(read(".agents/hooks.json"));
	expect(agy.trume.PreToolUse[0].hooks[0].command).toBe(
		"trume hook agy --from project",
	);
	expect(read(".cursor/agents/reviewer.md")).toContain("readonly: true");
	expect(read(".agents/agents/reviewer.md")).toContain("  - view_file");
	expect(read(".agents/agents/reviewer.md")).not.toContain("run_command");
	expect(read("AGENTS.md").match(/<!-- BEGIN trume -->/g)).toHaveLength(1);
});

test("dropping Codex and Cursor keeps the .agents/skills copies agy still reads", () => {
	const options = { mode: "idea", language: "English", force: false } as const;
	initProject(root, { ...options, clis: ["codex", "cursor", "agy"] });
	const skill = ".agents/skills/trume-research/SKILL.md";
	expect(existsSync(join(root, skill))).toBe(true);
	initProject(root, { ...options, clis: ["agy"] });
	expect(existsSync(join(root, skill))).toBe(true);
	expect(existsSync(join(root, ".codex/hooks.json"))).toBe(false);
	expect(existsSync(join(root, ".cursor/hooks.json"))).toBe(false);
	expect(read(".gitignore")).toContain(".agents/skills/trume-*/");
});

test("the marketplace plugin install refuses Cursor and agy", () => {
	expect(() =>
		initProject(root, {
			mode: "idea",
			language: "English",
			force: false,
			install: "plugin",
			clis: ["cursor"],
		}),
	).toThrow("Claude Code and Codex only");
});

const cursor = { conversation_id: "c", cwd: "/p" };
const agy = { conversationId: "c", cwd: "/p" };
test.each([
	[
		cursorToEvent,
		{ ...cursor, hook_event_name: "afterFileEdit" },
		{ kind: "ignored" },
	],
	[
		cursorToEvent,
		{
			...cursor,
			hook_event_name: "beforeSubmitPrompt",
			prompt: "hi",
			model: "m",
			transcript_path: "t",
		},
		{ kind: "prompt", prompt: "hi", model: "m", transcriptPath: "t" },
	],
	[
		cursorToEvent,
		{
			...cursor,
			hook_event_name: "preToolUse",
			tool_name: "Shell",
			tool_input: { command: "ls" },
		},
		{ tool: { kind: "shell", input: { command: "ls" } } },
	],
	[
		cursorToEvent,
		{
			...cursor,
			hook_event_name: "preToolUse",
			tool_name: "Grep",
			tool_input: {},
		},
		{ tool: { kind: "read" } },
	],
	[
		cursorToEvent,
		{
			...cursor,
			hook_event_name: "preToolUse",
			tool_name: "Delete",
			tool_input: { path: "a" },
		},
		{ tool: { kind: "edit", writes: ["a"], deletes: ["a"] } },
	],
	[
		cursorToEvent,
		{
			...cursor,
			hook_event_name: "preToolUse",
			tool_name: "Task",
			tool_input: {},
		},
		{ tool: { kind: "other" } },
	],
	[
		cursorToEvent,
		{
			...cursor,
			hook_event_name: "subagentStart",
			subagent_id: "s1",
			subagent_type: "reviewer",
			parent_conversation_id: "root",
		},
		{
			kind: "subagent-start",
			sessionId: "root",
			agentId: "s1",
			agentType: "reviewer",
		},
	],
	[
		cursorToEvent,
		{
			...cursor,
			hook_event_name: "subagentStop",
			subagent_type: "reviewer",
			loop_count: 1,
			summary: "done",
			agent_transcript_path: "a",
		},
		{
			kind: "subagent-stop",
			stopHookActive: true,
			lastMessage: "done",
			agentTranscriptPath: "a",
		},
	],
	[
		cursorToEvent,
		{ ...cursor, hook_event_name: "stop" },
		{ kind: "stop", stopHookActive: false },
	],
	[
		cursorToEvent,
		{ ...cursor, hook_event_name: "sessionEnd" },
		{ kind: "session-end", reason: "" },
	],
	[
		agyToEvent,
		{ ...agy, hookEventName: "PostInvocation" },
		{ kind: "ignored" },
	],
	[agyToEvent, { ...agy, hookEventName: "PreInvocation" }, { kind: "ignored" }],
	[
		agyToEvent,
		{
			...agy,
			hookEventName: "PreInvocation",
			lastUserInput: "hi",
			modelName: "m",
			transcriptPath: "t",
		},
		{ kind: "prompt", prompt: "hi", model: "m", transcriptPath: "t" },
	],
	[
		agyToEvent,
		{
			...agy,
			hookEventName: "PreToolUse",
			toolCall: { name: "run_command", args: { CommandLine: "ls" } },
		},
		{ tool: { kind: "shell", input: { command: "ls" } } },
	],
	[
		agyToEvent,
		{
			...agy,
			hookEventName: "PreToolUse",
			toolCall: { name: "view_file", args: {} },
		},
		{ tool: { kind: "read" } },
	],
	[
		agyToEvent,
		{
			...agy,
			hookEventName: "PreToolUse",
			toolCall: { name: "replace_file_content", args: { TargetFile: "a" } },
		},
		{ tool: { kind: "edit", writes: ["a"] } },
	],
	[
		agyToEvent,
		{
			...agy,
			hookEventName: "PostToolUse",
			toolCall: { name: "ask_question", args: {} },
			result: { answers: {} },
			error: "",
		},
		{ kind: "tool-post", tool: { kind: "question" }, result: { ok: true } },
	],
	[
		agyToEvent,
		{
			...agy,
			hookEventName: "PostToolUse",
			toolCall: { name: "invoke_subagent", args: {} },
			error: "boom",
		},
		{ tool: { kind: "other" }, result: { ok: false, error: "boom" } },
	],
	[
		agyToEvent,
		{ ...agy, hookEventName: "Stop", continuationActive: true },
		{ kind: "stop", stopHookActive: true },
	],
	[
		agyToEvent,
		{ ...agy, rootConversationId: "root", hookEventName: "Stop" },
		{ kind: "subagent-stop", sessionId: "root", agentId: "c" },
	],
] as const)("%p maps %j", (toEvent, payload, expected) => {
	expect(toEvent(payload)).toMatchObject(expected);
});

const reason = "why";
test.each([
	[
		cursorResponse,
		"tool-pre",
		{ type: "ask", reason },
		{ permission: "deny", user_message: reason, agent_message: reason },
	],
	[
		cursorResponse,
		"prompt",
		{ type: "block", reason },
		{ continue: false, user_message: reason },
	],
	[
		cursorResponse,
		"stop",
		{ type: "continue", reason },
		{ followup_message: reason },
	],
	[cursorResponse, "prompt", { type: "context", text: "t" }, {}],
	[
		agyResponse,
		"tool-pre",
		{ type: "block", reason },
		{ decision: "deny", reason },
	],
	[
		agyResponse,
		"prompt",
		{ type: "block", reason },
		{ errorMessage: { userMessage: reason }, terminationBehavior: "terminate" },
	],
	[
		agyResponse,
		"subagent-stop",
		{ type: "continue", reason },
		{ decision: "continue", reason },
	],
	[
		agyResponse,
		"prompt",
		{ type: "context", text: "t" },
		{ injectSteps: [{ systemMessage: { systemMessage: "t" } }] },
	],
	[agyResponse, "tool-post", { type: "context", text: "t" }, {}],
] as const)("%p encodes %s %j", (encode, kind, decision, expected) => {
	const response = encode(
		{ kind } as Pick<HookEvent, "kind">,
		decision as HookDecision,
	);
	expect(response.exitCode).toBe(0);
	expect(JSON.parse(response.stdout)).toEqual(expected);
});

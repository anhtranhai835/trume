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

test("dropping Codex keeps the .agents/skills copies agy still reads", () => {
	const options = { mode: "idea", language: "English", force: false } as const;
	initProject(root, { ...options, clis: ["codex", "agy"] });
	const skill = ".agents/skills/trume-research/SKILL.md";
	expect(existsSync(join(root, skill))).toBe(true);
	initProject(root, { ...options, clis: ["agy"] });
	expect(existsSync(join(root, skill))).toBe(true);
	expect(existsSync(join(root, ".codex/hooks.json"))).toBe(false);
	expect(read(".gitignore")).toContain(".agents/skills/trume-*/");
});

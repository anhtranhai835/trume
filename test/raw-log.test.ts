import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stateFilePath, updateState, withFileLock } from "../src/core/state.ts";
import { runCli as invokeCli } from "./fixtures/cli.ts";

let cwd: string;
let errorLogPath: string;

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "trume-"));
	mkdirSync(join(cwd, "trume"));
	writeFileSync(join(cwd, "trume", "project.yaml"), "execution: single\n");
	errorLogPath = join(cwd, ".trume", "errors.jsonl");
});

const preToolFixtures = [
	["claude", "claude-code"],
	["codex", "codex"],
] as const;

test("counts feedback file denies from Claude Code and Codex sessions", async () => {
	expect(
		(await runCli(["fix", "Check feedback protection"], "")).exitCode,
	).toBe(0);
	for (const [source, dir] of preToolFixtures) {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "PreToolUse-subagent.json"),
		).json();
		const payload = JSON.stringify({
			...fixture,
			session_id: source,
			cwd,
			tool_name: "Bash",
			tool_input: { command: "echo x > trume/FEEDBACK.md" },
		});
		for (let attempt = 0; attempt < (source === "claude" ? 2 : 1); attempt++) {
			const hook = await runCli(["hook", source], payload);
			expect(hook.exitCode).toBe(0);
			expect(
				JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision,
			).toBe("deny");
			expect(hook.stdout).not.toContain("should be reviewed");
		}
	}
	const status = await runCli(["status"], "");
	expect(status.exitCode).toBe(0);
	expect(status.stdout).toContain(
		"Skill tdd should be reviewed (3 signals across 2 sessions).",
	);
});

test.each(preToolFixtures)(
	"guards a protected %s shell write and audits it",
	async (source, dir) => {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "PreToolUse-subagent.json"),
		).json();
		const command = "echo x > .trume/x";
		const payload = {
			...fixture,
			cwd,
			tool_name: "Bash",
			tool_input: { command },
		};
		const result = await runCli(["hook", source], JSON.stringify(payload));

		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		const { hookSpecificOutput } = JSON.parse(result.stdout);
		expect(hookSpecificOutput).toEqual({
			hookEventName: "PreToolUse",
			permissionDecision: source === "claude" ? "ask" : "deny",
			permissionDecisionReason: expect.stringContaining(".trume/x"),
		});
		expect(hookSpecificOutput.permissionDecisionReason).toContain(
			"━━━ ⚠️ TRUME:",
		);
		const audit = readFileSync(join(cwd, ".trume", "audit.jsonl"), "utf8");
		const lines = audit.split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[1]).toBe("");
		expect(JSON.parse(lines[0] ?? "")).toEqual({
			ts: expect.any(String),
			cli: source,
			event: "tool-pre",
			tool: "Bash",
			decision: "ask",
			level: "hard",
			category: "trume-system",
			reason: hookSpecificOutput.permissionDecisionReason,
			command,
			targets: [".trume/x"],
		});
	},
);

test.each(preToolFixtures)(
	"leaves ordinary deletes to %s and audits deletion of protected state",
	async (source, dir) => {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "PreToolUse-subagent.json"),
		).json();
		const invoke = (command: string) =>
			runCli(
				["hook", source],
				JSON.stringify({
					...fixture,
					cwd,
					tool_name: "Bash",
					tool_input: { command },
				}),
			);
		const auditPath = join(cwd, ".trume", "audit.jsonl");
		expect(await invoke("rm -rf src/old")).toEqual({
			exitCode: 0,
			stdout: "",
			stderr: "",
		});
		expect(existsSync(auditPath)).toBe(false);

		const command = "rm -rf .trume/x";
		const result = await invoke(command);
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		const { hookSpecificOutput } = JSON.parse(result.stdout);
		expect(hookSpecificOutput).toMatchObject({
			permissionDecision: source === "claude" ? "ask" : "deny",
			permissionDecisionReason: expect.stringContaining(".trume/x"),
		});
		expect(JSON.parse(readFileSync(auditPath, "utf8").trim())).toMatchObject({
			cli: source,
			event: "tool-pre",
			category: "trume-system",
			command,
			targets: [".trume/x"],
		});
	},
);

test.each(preToolFixtures)(
	"allows a protected %s shell read without auditing",
	async (source, dir) => {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "PreToolUse-subagent.json"),
		).json();
		const payload = {
			...fixture,
			cwd,
			tool_name: "Bash",
			tool_input: { command: "cat .trume/x" },
		};
		const result = await runCli(["hook", source], JSON.stringify(payload));

		expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(existsSync(join(cwd, ".trume", "audit.jsonl"))).toBe(false);
	},
);

afterEach(() => {
	rmSync(cwd, { recursive: true, force: true });
});

test("silently ignores dangerous commands outside a trume project (D3)", async () => {
	rmSync(join(cwd, "trume", "project.yaml"));
	const fixture = await Bun.file(
		join(
			import.meta.dir,
			"fixtures",
			"claude-code",
			"PreToolUse-subagent.json",
		),
	).json();
	const result = await runCli(
		["hook", "claude"],
		JSON.stringify({
			...fixture,
			cwd,
			tool_name: "Bash",
			tool_input: { command: "rm -rf src/old" },
		}),
	);

	expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
	expect(existsSync(join(cwd, ".trume"))).toBe(false);
});

test.each(['{"hook_event_name":"PreToolUse"}', "{oops"])(
	"silently ignores a hook outside a trume project: %s",
	async (stdinText) => {
		rmSync(join(cwd, "trume", "project.yaml"));
		const result = await runCli(["hook", "codex"], stdinText);

		expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(existsSync(join(cwd, ".trume"))).toBe(false);
	},
);

test("audits at the project root when a hook runs in a subdirectory", async () => {
	const subdir = join(cwd, "src");
	mkdirSync(subdir);
	const fixture = await Bun.file(
		join(import.meta.dir, "fixtures", "codex", "PreToolUse-subagent.json"),
	).json();
	const payload = {
		...fixture,
		cwd: subdir,
		tool_name: "Bash",
		tool_input: { command: "echo x > ../.trume/x" },
	};
	const result = await runCli(
		["hook", "codex"],
		JSON.stringify(payload),
		subdir,
	);

	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe(
		"deny",
	);
	expect(existsSync(join(cwd, ".trume", "audit.jsonl"))).toBe(true);
	expect(existsSync(join(subdir, ".trume"))).toBe(false);
});

async function runCli(
	args: readonly string[],
	stdinText: string,
	workingDirectory = cwd,
) {
	const { code, stdout, stderr } = await invokeCli(
		workingDirectory,
		args,
		stdinText,
	);
	return { exitCode: code, stdout, stderr };
}

test("guards the project when Claude's cwd is outside it", async () => {
	const outside = mkdtempSync(join(tmpdir(), "trume-outside-"));
	const previous = process.env.CLAUDE_PROJECT_DIR;
	process.env.CLAUDE_PROJECT_DIR = cwd;
	try {
		const fixture = await Bun.file(
			join(
				import.meta.dir,
				"fixtures",
				"claude-code",
				"PreToolUse-subagent.json",
			),
		).json();
		const result = await runCli(
			["hook", "claude"],
			JSON.stringify({
				...fixture,
				cwd: outside,
				tool_name: "Write",
				tool_input: { file_path: join(cwd, ".trume", "x"), content: "x" },
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(
			JSON.parse(result.stdout).hookSpecificOutput.permissionDecision,
		).toBe("ask");
	} finally {
		if (previous === undefined) delete process.env.CLAUDE_PROJECT_DIR;
		else process.env.CLAUDE_PROJECT_DIR = previous;
		rmSync(outside, { recursive: true, force: true });
	}
});

test("guards the project when a Codex command runs outside it", async () => {
	const fixture = await Bun.file(
		join(import.meta.dir, "fixtures", "codex", "PreToolUse-subagent.json"),
	).json();
	const { stdout } = await runCli(
		["hook", "codex"],
		JSON.stringify({
			...fixture,
			cwd: tmpdir(),
			tool_name: "Bash",
			tool_input: {
				command: `echo x > "${cwd.replaceAll("\\", "/")}/.trume/x"`,
			},
		}),
	);
	expect(JSON.parse(stdout).hookSpecificOutput.permissionDecision).toBe("deny");
});

test("records and honors the prompt of a main thread started with --agent", async () => {
	const result = await runCli(
		["hook", "claude"],
		JSON.stringify({
			hook_event_name: "UserPromptSubmit",
			session_id: "main-agent",
			transcript_path: join(cwd, "transcript.jsonl"),
			cwd,
			agent_type: "architect",
			prompt: "merge #42",
		}),
	);
	expect(result.exitCode).toBe(0);
	const state = JSON.parse(
		readFileSync(join(cwd, ".trume", "state.json"), "utf8"),
	);
	expect(state.userPrompts["main-agent"].text).toBe("merge #42");
	const tool = (agentType: string, command: string) =>
		runCli(
			["hook", "claude"],
			JSON.stringify({
				hook_event_name: "PreToolUse",
				session_id: "main-agent",
				transcript_path: join(cwd, "transcript.jsonl"),
				cwd,
				agent_type: agentType,
				tool_name: "Bash",
				tool_input: { command },
				tool_use_id: "toolu_main_agent",
			}),
		);
	const allowed = await tool("architect", "trume add taste");
	expect(allowed.exitCode).toBe(0);
	expect(allowed.stdout).toBe("");
	const readOnly = await tool("reviewer", "trume feedback note");
	expect(readOnly.exitCode).toBe(0);
	expect(
		JSON.parse(readOnly.stdout).hookSpecificOutput.permissionDecision,
	).toBe("deny");
});

test("blocks a payload without hook_event_name", async () => {
	const payload = { message: "first line\nsecond line", values: [1, null] };
	const result = await runCli(["hook", "claude"], JSON.stringify(payload));

	expectHookError(result, "claude", "unknown", "missing hook_event_name");
});

function expectHookError(
	result: Awaited<ReturnType<typeof runCli>>,
	cli: "claude" | "codex",
	event: string,
	message: string,
	// json: blocked with the JSON + exit 0 shape; released: active Stop let go.
	outcome: "exit2" | "json" | "released" = "exit2",
) {
	expect(result.exitCode).toBe(outcome === "exit2" ? 2 : 0);
	expect(result.stderr).toMatch(/^trume: [^\r\n]+\r?\n$/);
	const prefix =
		outcome === "released"
			? `trume: internal error in ${event}, allowing the stop to avoid a loop: `
			: `trume: internal error (${event}): `;
	expect(result.stderr.startsWith(prefix)).toBe(true);
	if (outcome === "json") {
		const output = JSON.parse(result.stdout);
		if (event === "PreToolUse") {
			expect(output.hookSpecificOutput.permissionDecision).toBe("deny");
			expect(
				output.hookSpecificOutput.permissionDecisionReason.startsWith(prefix),
			).toBe(true);
		} else {
			expect(output.decision).toBe("block");
			expect(output.reason.startsWith(prefix)).toBe(true);
		}
	} else {
		expect(result.stdout).toBe("");
	}

	const lines = readFileSync(errorLogPath, "utf8").split("\n");
	expect(lines).toHaveLength(2);
	expect(lines[1]).toBe("");
	expect(JSON.parse(lines[0] ?? "")).toEqual({
		ts: expect.any(String),
		cli,
		event,
		message: expect.stringContaining(message),
		stack: expect.any(String),
	});
}

test("blocks malformed JSON", async () => {
	const result = await runCli(["hook", "codex"], "{oops");

	expectHookError(result, "codex", "unknown", "JSON");
});

test.each(preToolFixtures)(
	"blocks a %s Bash hook without a command",
	async (source, dir) => {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "PreToolUse-subagent.json"),
		).json();
		const payload = { ...fixture, cwd, tool_name: "Bash", tool_input: {} };
		const result = await runCli(["hook", source], JSON.stringify(payload));

		expectHookError(result, source, "PreToolUse", "command", "json");
	},
);

test.each([
	["claude", "claude-code", "UserPromptSubmit", false, "json"],
	["claude", "claude-code", "Stop", false, "json"],
	["codex", "codex", "Stop", false, "json"],
	["claude", "claude-code", "Stop", true, "released"],
	["codex", "codex", "SubagentStop", true, "released"],
] as const)(
	"handles a malformed %s %s/%s hook with stop_hook_active=%s",
	async (source, dir, event, active, outcome) => {
		const payload = await Bun.file(
			join(import.meta.dir, "fixtures", dir, `${event}.json`),
		).json();
		delete payload.session_id;
		payload.cwd = cwd;
		payload.stop_hook_active = active;
		const result = await runCli(["hook", source], JSON.stringify(payload));

		expectHookError(result, source, event, "session_id", outcome);
	},
);

test.each(preToolFixtures)(
	"blocks a %s Stop when verification fails",
	async (source, dir) => {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "Stop.json"),
		).json();
		const command =
			"node -e \"console.error('ERROR from project test'); process.exit(1)\"";
		writeFileSync(
			join(cwd, "trume", "project.yaml"),
			`commands:\n  test: ${command}\n`,
		);
		const result = await runCli(
			["hook", source],
			JSON.stringify({ ...fixture, cwd }),
		);

		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout)).toEqual({
			decision: "block",
			reason: `trume: VERIFY — tests do not pass yet (attempt 1/3): ${command}\nNext: Find and fix the cause in the output below, then rerun the tests.\nERROR from project test\nFull test output: .trume/last-test.log.`,
		});
	},
);

test("keeps the reviewer verdict when writing skill activity fails", async () => {
	mkdirSync(join(cwd, ".trume/skill-sessions.jsonl"), { recursive: true });
	const fixture = await Bun.file(
		join(import.meta.dir, "fixtures/codex/SubagentStop.json"),
	).json();
	const result = await runCli(
		["hook", "codex"],
		JSON.stringify({ ...fixture, cwd, agent_type: "reviewer" }),
	);
	expect(result.exitCode).toBe(0);
	expect(readFileSync(errorLogPath, "utf8")).toContain(
		"Could not record skill activity",
	);
});

test("reports startup status as unavailable when SessionStart fails", async () => {
	for (const [source] of preToolFixtures) {
		const startup = await runCli(
			["hook", source],
			JSON.stringify({ hook_event_name: "SessionStart" }),
		);
		expect(startup.exitCode).toBe(0);
		expect(startup.stdout.trim()).toBe(
			"trume: Startup status unavailable. Run trume status.",
		);
		expect(startup.stderr).toContain("internal error (SessionStart)");
	}
});

test("blocks without writing stdout when the block audit fails", async () => {
	mkdirSync(join(cwd, ".trume", "audit.jsonl"), { recursive: true });
	const fixture = await Bun.file(
		join(
			import.meta.dir,
			"fixtures",
			"claude-code",
			"PreToolUse-subagent.json",
		),
	).json();
	const payload = {
		...fixture,
		cwd,
		tool_name: "Bash",
		tool_input: { command: "echo x > .trume/x" },
	};
	const result = await runCli(["hook", "claude"], JSON.stringify(payload));

	expectHookError(result, "claude", "PreToolUse", "EISDIR", "json");
});

test("still blocks when the error log cannot be written", async () => {
	writeFileSync(join(cwd, ".trume"), "");
	const result = await runCli(
		["hook", "codex"],
		'{"hook_event_name":"PreToolUse"}',
	);

	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe(
		"deny",
	);
	expect(result.stderr).toMatch(
		/^trume: internal error \(PreToolUse\): [^\r\n]+\r?\n$/,
	);
	expect(existsSync(errorLogPath)).toBe(false);
});

test.each(preToolFixtures)(
	"ignores unknown tools and denies invalid shell input from %s",
	async (source, dir) => {
		const fixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "PreToolUse-subagent.json"),
		).json();
		const payload = {
			...fixture,
			cwd,
			tool_name: "WebFetch",
			tool_input: { url: "https://example.com" },
		};
		const result = await runCli(["hook", source], JSON.stringify(payload));

		expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(existsSync(errorLogPath)).toBe(false);
		const missingCommand = await runCli(
			["hook", source],
			JSON.stringify({ ...payload, tool_name: "Bash", tool_input: {} }),
		);
		expectHookError(
			missingCommand,
			source,
			"PreToolUse",
			"expected string",
			"json",
		);
	},
);

test("ignores an unknown hook event without logging an error", async () => {
	const result = await runCli(
		["hook", "codex"],
		'{"hook_event_name":"UnknownEvent"}',
	);

	expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
	expect(existsSync(errorLogPath)).toBe(false);
});

const fixtureSets = [
	{ source: "claude", dir: "fixtures/claude-code" },
	{ source: "codex", dir: "fixtures/codex" },
] as const;
const fixtures = fixtureSets.flatMap(({ source, dir }) =>
	readdirSync(resolve(import.meta.dir, dir))
		.filter((name) => name.endsWith(".json") && !name.endsWith(".example.json"))
		.map((name) => ({ source, path: resolve(import.meta.dir, dir, name) })),
);

test.each(fixtureSets)("has captured $source fixtures", ({ source }) => {
	expect(fixtures.some((f) => f.source === source)).toBe(true);
});

test.each(fixtures)(
	"replays $source fixture $path",
	async ({ source, path }) => {
		const payload = JSON.parse(readFileSync(path, "utf8"));
		if ("cwd" in payload) payload.cwd = cwd;
		if (
			typeof payload.tool_input?.file_path === "string" &&
			/^C:[\\/]lab(?:[\\/]|$)/i.test(payload.tool_input.file_path)
		) {
			payload.tool_input.file_path = payload.tool_input.file_path.replace(
				/^C:[\\/]lab/i,
				cwd,
			);
		}
		const result = await runCli(["hook", source], JSON.stringify(payload));

		expect(result.exitCode).toBe(0);
		if (payload.hook_event_name === "SessionStart")
			expect(result.stdout).toContain("trume: No open work.");
		else expect(result.stdout).toBe("");
		expect(existsSync(errorLogPath)).toBe(false);
	},
);

test.each([
	["an invalid source", ["hook", "foo"]],
	["a missing source", ["hook"]],
	["an unknown command", ["other", "claude"]],
] as const)("rejects %s without creating a log", async (_description, args) => {
	const result = await runCli(args, "{}");

	expect(result.exitCode).toBe(2);
	expect(result.stdout).toBe("");
	expect(result.stderr).toMatch(/^[^\r\n]+\r?\n$/);
	expect(existsSync(join(cwd, ".trume"))).toBe(false);
});

test("runs end-to-end L2 CLI task start, context hints, guard blocking, Stop auto-lock, and reopen-test on both CLIs", async () => {
	mkdirSync(join(cwd, "test"), { recursive: true });
	mkdirSync(join(cwd, "src"), { recursive: true });
	writeFileSync(
		join(cwd, "trume", "project.yaml"),
		"commands:\n  test: node test/calc.test.cjs\n",
	);

	// 1. Start task via CLI
	const started = await runCli(["task", "start", "T01", "--req", "REQ-1"], "");
	expect(started.exitCode).toBe(0);
	expect(started.stdout).toContain("T01");
	expect(started.stdout).toContain("test");

	// 2. SessionStart announces the task. Prompts stay quiet until a step changes.
	for (const [source, dir] of preToolFixtures) {
		const startFixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "SessionStart-startup.json"),
		).json();
		const startOut = await runCli(
			["hook", source],
			JSON.stringify({ ...startFixture, cwd, session_id: source }),
		);
		expect(startOut.exitCode).toBe(0);
		expect(startOut.stdout).toContain("trume:");
		expect(startOut.stdout).toContain("T01");
		expect(startOut.stdout).toContain("TEST");
		expect(startOut.stdout).not.toContain("trume/WORKFLOW.md");
		expect(startOut.stdout).not.toContain("run trume status");
		expect(startOut.stdout).toContain("step → skill: TEST → trume:tdd");
		expect(startOut.stdout).not.toMatch(/^\s*[[{]/);

		const promptFixture = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "UserPromptSubmit.json"),
		).json();
		const prompt = JSON.stringify({
			...promptFixture,
			cwd,
			session_id: source,
		});
		const promptOut = await runCli(["hook", source], prompt);
		expect(promptOut.exitCode).toBe(0);
		expect(promptOut.stdout).toBe("");
		const nextTask = await runCli(
			["task", "start", "T02", "--req", "REQ-1"],
			"",
		);
		expect(nextTask.exitCode).toBe(0);
		const updated = await runCli(["hook", source], prompt);
		expect(updated.stdout).toContain("T02");
		expect(updated.stdout).toContain("TEST");
		expect((await runCli(["hook", source], prompt)).stdout).toBe("");
		expect(
			(await runCli(["task", "start", "T01", "--req", "REQ-1"], "")).exitCode,
		).toBe(0);
	}

	// 3. PreToolUse hard-blocks writing src/ during test phase
	const preClaude = await Bun.file(
		join(
			import.meta.dir,
			"fixtures",
			"claude-code",
			"PreToolUse-subagent.json",
		),
	).json();
	const blockedSource = await runCli(
		["hook", "claude"],
		JSON.stringify({
			...preClaude,
			cwd,
			tool_name: "Write",
			tool_input: {
				file_path: join(cwd, "src", "calc.cjs"),
				content: "exports.add = (a,b)=>a+b;",
			},
		}),
	);
	expect(blockedSource.exitCode).toBe(0);
	expect(
		JSON.parse(blockedSource.stdout).hookSpecificOutput.permissionDecision,
	).toBe("deny");

	// 4. Write valid RED test and fire Stop -> auto-locks test and transitions to code
	writeFileSync(
		join(cwd, "test", "calc.test.cjs"),
		'// REQ-1\nconst { add } = require("../src/calc.cjs");\nif (add(1, 2) !== 3) process.exit(1);\n',
	);
	const stopCodex = await Bun.file(
		join(import.meta.dir, "fixtures", "codex", "Stop.json"),
	).json();
	const lockOut = await runCli(
		["hook", "codex"],
		JSON.stringify({ ...stopCodex, cwd }),
	);
	expect(lockOut.exitCode).toBe(0);
	expect(JSON.parse(lockOut.stdout)).toEqual({
		decision: "block",
		reason: expect.stringContaining("locked"),
	});

	// 5. Status shows locked test file
	const status = await runCli(["status"], "");
	expect(status.exitCode).toBe(0);
	expect(status.stdout).toContain("code");
	expect(status.stdout).toContain("test/calc.test.cjs");
	// Starting another task would drop T01's CODE step and test lock.
	const overwrite = await runCli(["task", "start", "T02"], "");
	expect(overwrite.exitCode).not.toBe(0);
	expect(overwrite.stderr).toContain("still at step CODE");
	expect((await runCli(["status"], "")).stdout).toContain("test/calc.test.cjs");

	// 6. PreToolUse hard-blocks editing locked test during code phase on both CLIs
	for (const [source, dir] of preToolFixtures) {
		const pre = await Bun.file(
			join(import.meta.dir, "fixtures", dir, "PreToolUse-subagent.json"),
		).json();
		const blockedLock = await runCli(
			["hook", source],
			JSON.stringify({
				...pre,
				cwd,
				tool_name: "Bash",
				tool_input: { command: "echo cheat > test/calc.test.cjs" },
			}),
		);
		expect(blockedLock.exitCode).toBe(0);
		expect(
			JSON.parse(blockedLock.stdout).hookSpecificOutput.permissionDecision,
		).toBe("deny");
	}

	// 7. Reopen test unlocks it and moves back to test phase
	const reopened = await runCli(
		["task", "reopen-test", "--reason", "update the edge case"],
		"",
	);
	expect(reopened.exitCode).toBe(0);
	expect(reopened.stdout).toContain("test");
	const afterReopen = await runCli(["status"], "");
	expect(afterReopen.stdout).toContain("Current step: test");
}, 30_000);

const claudeHook = (sessionId: string, event: string, fields: object) =>
	runCli(
		["hook", "claude"],
		JSON.stringify({
			hook_event_name: event,
			session_id: sessionId,
			transcript_path: join(cwd, "transcript.jsonl"),
			cwd,
			...fields,
		}),
	);
const claudeBash = (sessionId: string, command: string) =>
	claudeHook(sessionId, "PreToolUse", {
		tool_name: "Bash",
		tool_input: { command },
		tool_use_id: "toolu_1",
	});

test("REQ-1 a Claude background task notification is not a user turn", async () => {
	const prompt = (text: string) =>
		claudeHook("s1", "UserPromptSubmit", { prompt: text });
	await prompt(
		"<task-notification>\n<status>completed</status>\n</task-notification>",
	);
	expect((await claudeBash("s1", "trume resume")).stdout).toContain("deny");
	await prompt("resume the task");
	expect((await claudeBash("s1", "trume resume")).stdout).toBe("");
});

test("REQ-1 an interrupted session does not hold back another session's command", async () => {
	for (const session of ["interrupted", "live"]) {
		await claudeHook(session, "UserPromptSubmit", { prompt: session });
		await claudeBash(session, "trume resume");
	}
	const ambiguous = await runCli(["resume"], "");
	expect(ambiguous.stderr).toContain("Multiple sessions authorized");
	updateState(stateFilePath(cwd), (state) => {
		const session = state.sessions?.interrupted;
		if (session) session.commandsAllowedAt = Date.now() - 600_000;
	});
	const { stdout } = await runCli(["resume"], "");
	expect(stdout).toContain('(user\'s message: "live")');
});

test("REQ-1 waits for a lock file that Windows is still deleting", () => {
	const open = spyOn(fs, "openSync").mockImplementationOnce(() => {
		throw Object.assign(new Error("not permitted"), { code: "EPERM" });
	});
	try {
		mkdirSync(join(cwd, ".trume"), { recursive: true });
		expect(withFileLock(stateFilePath(cwd), "state", () => "saved")).toBe(
			"saved",
		);
		expect(open).toHaveBeenCalledTimes(2);
	} finally {
		open.mockRestore();
	}
});

test("an interrupted Codex turn ends the user's turn", async () => {
	mkdirSync(join(cwd, ".trume"), { recursive: true });
	const sessionId = "00000000-0000-0000-0000-000000000000";
	writeFileSync(
		join(cwd, ".trume", "state.json"),
		JSON.stringify({
			attempts: {},
			userPrompts: {
				[sessionId]: { sessionId, at: new Date().toISOString(), text: "go" },
			},
			promptCommands: { [sessionId]: ['["approve","F001","spec"]'] },
		}),
	);
	const fixture = await Bun.file(
		join(import.meta.dir, "fixtures/codex/Interrupt.json"),
	).json();
	const result = await runCli(
		["hook", "codex"],
		JSON.stringify({ ...fixture, cwd }),
	);
	expect(result.exitCode).toBe(0);
	const state = JSON.parse(
		readFileSync(join(cwd, ".trume", "state.json"), "utf8"),
	);
	expect(state.userPrompts?.[sessionId]).toBeUndefined();
	expect(state.promptCommands?.[sessionId]).toBeUndefined();
});

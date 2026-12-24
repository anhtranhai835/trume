import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeToEvent } from "../src/adapters/claude.ts";
import { closeWork, startFeature } from "../src/core/feature.ts";
import { featureStop } from "../src/core/feature-stop.ts";
import {
	initialDigestGuide,
	inputChangeLine,
	pendingInputs,
	unmappedHeadings,
} from "../src/core/inputs.ts";
import { stagePath } from "../src/core/layout.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { statusReport } from "../src/core/project-commands.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import {
	allowPromptCommands,
	endUserTurn,
	recordQuestionAnswer,
	recordUserPrompt,
	takeCommandPrompt,
} from "../src/core/user-turn.ts";
import { userCommand } from "../src/core/workflow-actions.ts";
import type { HookEvent } from "../src/hooks/event.ts";
import { guard } from "../src/hooks/guard.ts";
import claudeQuestion from "./fixtures/claude-code/PostToolUse-AskUserQuestion.json";
import claudePreTool from "./fixtures/claude-code/PreToolUse-subagent.json";
import claudeStartup from "./fixtures/claude-code/SessionStart-startup.json";
import { runCli } from "./fixtures/cli.ts";
import { completedArchitecture, specSections } from "./fixtures/spec.ts";

let root: string;
const sessionId = "main";
const projectFile = "trume/project.yaml";
const input = "trume/00-inputs/requirements.md";
const digest = "trume/00-baseline/inputs/requirements.md.md";
const researchDone =
	"## Context\nIntake nurses need shorter forms.\n## Findings\nThe existing form has four duplicate fields.\n## Options\nReuse the form.\n";
const brainstormDone =
	"## Outcome\nShorten intake.\n## Option A\nReuse the form and remove duplicates.\n## Option B\nReplace the form with a wizard.\n## Recommendation\nReuse the form to keep the workflow familiar.\n## Questions for GRILL\nNone.\n";
const grillDone =
	"## Questions and Answers\nNone.\n## Decisions\n| ID | Decision | Choice | Alternatives | Why | Source |\n| --- | --- | --- | --- | --- | --- |\n| D1 | Form | Reuse | Replace | Existing form fits | assumed |\n## Out of Scope\nNone.\n";

function write(file: string, content: string) {
	const target = join(root, file);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, content);
}

function grep(path: string) {
	const state = readState(stateFilePath(root));
	const event = claudeToEvent({
		session_id: sessionId,
		transcript_path: join(root, "t.jsonl"),
		cwd: root,
		permission_mode: "default",
		hook_event_name: "PreToolUse",
		tool_name: "Grep",
		tool_input: { pattern: "Scope", path },
		tool_use_id: "toolu_1",
	});
	return guard(event, root, { state });
}

function check(command: string, agentId?: string) {
	const state = readState(stateFilePath(root));
	return guard(
		{
			kind: "tool-pre",
			cli: "codex",
			cwd: root,
			sessionId,
			...(agentId && { agentId }),
			tool: {
				kind: "shell",
				name: "exec_command",
				input: { command },
				writes: [],
			},
		},
		root,
		{
			state,
			testConfig: readProjectConfig(root),
		},
	);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-prompts-"));
	write(projectFile, "mode: idea\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("question answers provide user context through the end of the turn", () => {
	expect(check("trume inputs digest").type).toBe("block");
	recordQuestionAnswer(root, sessionId, "not valid JSON");
	recordQuestionAnswer(root, sessionId, { answers: { Choice: " " } });
	expect(check("trume inputs digest").type).toBe("block");
	const hook = spawnSync(
		process.execPath,
		[join(import.meta.dir, "../src/cli.ts"), "hook", "claude"],
		{
			cwd: root,
			encoding: "utf8",
			input: JSON.stringify({
				...claudeQuestion,
				session_id: sessionId,
				cwd: root,
			}),
		},
	);
	expect(hook.status).toBe(0);
	expect(check("trume inputs digest").type).toBe("allow");
	endUserTurn(root, sessionId);
	expect(check("trume inputs digest").type).toBe("block");
	recordQuestionAnswer(
		root,
		sessionId,
		'{"answers":{"choice":{"answers":["Continue"]}}}',
	);
	expect(readState(stateFilePath(root)).userPrompts?.[sessionId]?.text).toBe(
		"Continue",
	);
	recordQuestionAnswer(root, sessionId, { answers: { choice: "Stop" } });
	expect(readState(stateFilePath(root)).userPrompts?.[sessionId]?.text).toBe(
		"Stop",
	);
	recordUserPrompt(root, sessionId, "Check the PR.");
	recordQuestionAnswer(root, sessionId, {
		answers: { Merge: "No, don't merge PR #42." },
	});
	expect(check("gh pr merge 42").type).toBe("block");
	recordQuestionAnswer(root, sessionId, {
		answers: { Merge: "Yes, merge PR #42 now." },
	});
	expect(readState(stateFilePath(root)).userPrompts?.[sessionId]?.text).toBe(
		"Check the PR.\nYes, merge PR #42 now.",
	);
	expect(check("gh pr merge 42")).toEqual({ type: "allow" });
	recordUserPrompt(root, sessionId, "Merge PR #42, ask if squash");
	const approved = ["approve", "F001", "spec"];
	allowPromptCommands(root, sessionId, [approved]);
	updateState(stateFilePath(root), (state) => {
		state.inputDigestSession = sessionId;
	});
	recordQuestionAnswer(root, sessionId, { answers: { Mode: "Squash" } });
	const after = readState(stateFilePath(root));
	expect(after.userPrompts?.[sessionId]?.text).toBe(
		"Merge PR #42, ask if squash\nSquash",
	);
	expect(after.inputDigestSession).toBe(sessionId);
	expect(takeCommandPrompt(root, approved)?.text).toBe(
		"Merge PR #42, ask if squash\nSquash",
	);
	const longPrompt = "a".repeat(310);
	recordUserPrompt(root, sessionId, longPrompt);
	recordQuestionAnswer(root, sessionId, { answers: { Mode: "Squash" } });
	expect(readState(stateFilePath(root)).userPrompts?.[sessionId]?.text).toBe(
		`${"a".repeat(300)}\nSquash`,
	);
	const longAnswer = `${"b".repeat(300)}extra`;
	recordUserPrompt(root, sessionId, longPrompt);
	recordQuestionAnswer(root, sessionId, { answers: { Mode: longAnswer } });
	expect(readState(stateFilePath(root)).userPrompts?.[sessionId]?.text).toBe(
		`${"a".repeat(300)}\n${"b".repeat(300)}`,
	);
});

test("REQ-2: the main agent needs a user turn for design, plan, cutover and changes to open work", () => {
	expect(check("trume feature Intake")).toEqual({ type: "allow" });
	expect(check("trume fix Intake")).toEqual({ type: "allow" });
	startFeature(root, "Intake");
	const commands = [
		"trume feature Next",
		"trume fix Intake",
		"trume approve F001 design B",
		"trume approve F001 plan",
		"trume approve cutover",
		"trume override lock",
		"trume resume",
		"trume done",
		"trume init --yes",
		"trume overlay rollback skill tdd",
	];
	for (const command of commands)
		expect(check(command)).toMatchObject({
			type: "block",
			reason: expect.stringContaining("ask them in plain words"),
		});
	const prompt = recordUserPrompt(
		root,
		sessionId,
		`   I choose B. ${"a".repeat(300)}  `,
	);
	expect(prompt?.text).toHaveLength(300);
	for (const command of commands) {
		expect(check(command)).toEqual({ type: "allow" });
		const denied = check(command, "child");
		expect(denied.type).toBe("block");
		expect(JSON.stringify(denied)).not.toContain("!trume");
	}
	const argv = ["approve", "F001", "design", "B"];
	allowPromptCommands(root, sessionId, [argv]);
	expect(takeCommandPrompt(root, argv)).toEqual(prompt);
	expect(takeCommandPrompt(root, argv)).toBeUndefined();
	recordUserPrompt(root, "another", "I choose B too.");
	allowPromptCommands(root, sessionId, [argv]);
	allowPromptCommands(root, "another", [argv]);
	expect(() => takeCommandPrompt(root, argv)).toThrow(
		"Multiple sessions authorized this command",
	);
	endUserTurn(root, "another");
	// Two tool calls in one turn: the second does not drop the first's command.
	const other = ["approve", "F001", "spec"];
	allowPromptCommands(root, sessionId, [argv]);
	allowPromptCommands(root, sessionId, [other]);
	expect(takeCommandPrompt(root, argv)).toEqual(prompt);
	expect(takeCommandPrompt(root, other)).toEqual(prompt);
	allowPromptCommands(root, sessionId, [argv]);
	endUserTurn(root, sessionId);
	expect(takeCommandPrompt(root, argv)).toBeUndefined();
	expect(check("trume approve F001 design B")).toMatchObject({ type: "block" });
});

test("a document verdict approves only the version reviewed by the independent reviewer", () => {
	const feature = startFeature(root, "Intake");
	const path = stagePath(feature, "spec");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "spec";
	});
	const approve = () =>
		spawnSync(
			process.execPath,
			[join(import.meta.dir, "../src/cli.ts"), "approve", "spec"],
			{ cwd: root, encoding: "utf8" },
		);
	const expectReviewRequired = () => {
		const result = approve();
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("independent reviewer");
	};
	const spec =
		"## Goal\nShorter intake.\n\n## Requirements\n- REQ-1: Complete intake.\n\n## Out of Scope\nBilling.\n\n" +
		specSections;
	write(path, spec);
	expectReviewRequired();
	const reviewer = {
		agentType: "reviewer",
		agentId: "review-1",
		cli: "codex",
		cwd: root,
		sessionId,
		model: "gpt-6.2-sol",
	} as const;
	const stop: Extract<HookEvent, { kind: "subagent-stop" }> = {
		...reviewer,
		kind: "subagent-stop",
		stopHookActive: false,
		lastMessage: `Reviewed: ${path}\nVERDICT: pass`,
	};
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
	write(path, spec.replace("Shorter intake", "Fewer intake fields"));
	handleSubagentStop(stop, root);
	expectReviewRequired();
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
	handleSubagentStop(stop, root);
	expect(check("trume approve spec")).toEqual({ type: "allow" });
	expect(check("trume approve spec 2>&1")).toEqual({ type: "allow" });
	expect(check("trume approve spec", "child").type).toBe("block");
	expect(check("trume approve spec; echo done")).toEqual({ type: "allow" });
	write(stagePath(feature, "grill"), "# Evidence changed");
	expectReviewRequired();
	const brainstorm = stagePath(feature, "brainstorm");
	write(brainstorm, brainstormDone);
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
	write(brainstorm, brainstormDone.replace("a wizard", "a one-page form"));
	handleSubagentStop(stop, root);
	expectReviewRequired();
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, root);
	handleSubagentStop(stop, root);
	expect(approve().status).toBe(0);
});

test("the CLI shows usage for incomplete improve and reject commands", async () => {
	for (const args of [["improve"], ["reject", "overlay"]]) {
		const result = await runCli(root, args);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain(`Usage: trume ${args.join(" ")}`);
	}
});

test("task options need a real value", async () => {
	for (const args of [
		["task", "start", "T01", "--req"],
		["task", "start", "T01", "--req", "--foo"],
		["task", "start", "T01", "--req="],
		["task", "reopen-test", "--reason"],
	]) {
		const result = await runCli(root, args);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("needs a value");
	}
	expect(readState(stateFilePath(root)).task).toBeUndefined();
	expect((await runCli(root, ["task", "start"])).stderr).toContain(
		"Give a task id",
	);
	expect(
		(await runCli(root, ["task", "start", "T01", "--extra"])).stderr,
	).toContain("Invalid argument");
	expect((await runCli(root, ["task", "bogus"])).stderr).toContain(
		"task needs a subcommand",
	);
	expect(
		(await runCli(root, ["task", "reopen-test", "--bogus"])).stderr,
	).toContain("Invalid argument");
	expect((await runCli(root, ["task", "worktree"])).stderr).toContain(
		"Usage: trume task worktree",
	);
	expect((await runCli(root, ["hook", "claude", "--extra"])).stderr).toContain(
		"Usage: trume hook",
	);
	expect(
		await runCli(root, ["task", "start", "T01", "--req=REQ-1"]),
	).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("Requirements: REQ-1"),
	});
});

test("help flags and stray arguments give the right message", async () => {
	expect(await runCli(root, ["-h"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("Usage: trume <command>"),
	});
	for (const args of [
		["init", "--help"],
		["add", "taste", "--help"],
	]) {
		expect(await runCli(root, args)).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("Usage: trume"),
		});
	}
	expect((await runCli(root, ["upgrade", "--install", "bogus"])).code).toBe(2);
	expect((await runCli(root, ["--version"])).stdout).toMatch(/^\d+\.\d+\.\d+/);
	for (const command of ["feature", "feedback"]) {
		expect(await runCli(root, [command, "--help"])).toMatchObject({
			code: 0,
			stdout: expect.stringContaining(`Usage: trume ${command}`),
		});
	}
	expect(existsSync(join(root, "trume", "FEEDBACK.md"))).toBe(false);
	expect(readState(stateFilePath(root)).feature).toBeUndefined();
	for (const verb of ["next", "done"])
		expect((await runCli(root, [verb, "foo"])).stderr).toContain(
			`trume ${verb} takes no argument.`,
		);
	expect((await runCli(root, ["feature"])).stderr).toContain(
		"trume feature needs an argument.",
	);
	expect((await runCli(root, ["done"])).stdout).toContain(
		"no feature or fix is open",
	);
	mkdirSync(join(root, ".trume"), { recursive: true });
	updateState(stateFilePath(root), (state) => {
		state.task = {
			id: "T01",
			phase: "done",
			reqs: [],
			baseTestSnapshots: {},
			lockedTests: {},
		};
	});
	expect((await runCli(root, ["next"])).stdout).toContain("no task is ready");
	rmSync(join(root, projectFile));
	for (const args of [["task", "start", "T01"], ["status"], ["docs", "read"]]) {
		expect(await runCli(root, args)).toMatchObject({
			code: 2,
			stderr: expect.stringContaining("trume/project.yaml"),
		});
	}
});

test("records the prompt without running the old prompt verbs", () => {
	const prompt = "Please discuss this.\n!trume feature Quoted";
	for (const id of [sessionId, ""]) {
		const result = spawnSync(
			process.execPath,
			[join(import.meta.dir, "../src/cli.ts"), "hook", "claude"],
			{
				cwd: root,
				encoding: "utf8",
				input: JSON.stringify({
					hook_event_name: "UserPromptSubmit",
					session_id: id,
					transcript_path: join(root, "transcript.jsonl"),
					permission_mode: "default",
					cwd: root,
					prompt,
				}),
			},
		);
		expect(result.status).toBe(0);
	}
	const state = readState(stateFilePath(root));
	expect(state.feature).toBeUndefined();
	expect(state.userPrompts?.[sessionId]?.text).toBe(prompt);
	expect(Object.keys(state.userPrompts ?? {})).toEqual([sessionId]);
});

test("idea advances through Brainstorm and Plan reports missing foundation and input headings", async () => {
	write(input, "# Scope\n# Screens\n");
	const feature = startFeature(root, "Intake");
	expect(feature.phase).toBe("research");
	expect(check(`cat ${input}`)).toEqual({ type: "allow" });
	const fingerprint = pendingInputs(root)[0]?.sha256.slice(0, 12);
	write(digest, "## Source Headings\n- Scope\n- Screens\n");
	write(
		"trume/00-inputs/INDEX.md",
		"| requirements.md | " +
			fingerprint +
			" | " +
			digest +
			" | digested: 2026-11-28 |\n",
	);
	write("trume/00-baseline/backlog.md", "- F001 Intake\n");
	write(
		"trume/00-baseline/source-map.md",
		"| SRC-1 | requirements.md | Scope | F001 | Intake |\n",
	);
	expect(inputChangeLine(root)).toBeUndefined();
	expect(statusReport(root)).toContain(
		"Unmapped input headings: requirements.md Screens",
	);
	expect(unmappedHeadings(root)).toEqual(["requirements.md Screens"]);
	const sample =
		"| SRC-2 | requirements.md | Screens | out of scope | Example |";
	const examples = [
		["```md", "```"],
		["<!--", "-->"],
	];
	expect(
		examples.map(([open, close]) => {
			write(
				"trume/00-baseline/source-map.md",
				`| SRC-1 | requirements.md | Scope | F001 | Intake |\n${open}\n${sample}\n${close}\n`,
			);
			return unmappedHeadings(root);
		}),
	).toEqual([["requirements.md Screens"], ["requirements.md Screens"]]);
	// F002 named only inside F001's note is no backlog feature to map to.
	write("trume/00-baseline/backlog.md", "- F001 Intake (F002 later)\n");
	write(
		"trume/00-baseline/source-map.md",
		"| SRC-1 | requirements.md | Scope | F001 | Intake |\n| SRC-2 | requirements.md | Screens | F002 | Later |\n",
	);
	expect(unmappedHeadings(root)).toEqual(["requirements.md Screens"]);
	write(
		"trume/00-baseline/source-map.md",
		"| SRC-1 | requirements.md | Scope | F001 | Intake |\n",
	);
	expect(check(`cat ${input}`)).toMatchObject({ type: "block" });
	// Grep reads contents too, also across the whole inputs folder.
	for (const path of [input, "trume/00-inputs"])
		expect(grep(path)).toMatchObject({ type: "block" });
	write(stagePath(feature, "research"), researchDone);
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("Next step of F001: BRAINSTORM"),
	});
	expect(readState(stateFilePath(root)).feature?.phase).toBe("brainstorm");
	const brainstorm = stagePath(feature, "brainstorm");
	write(
		brainstorm,
		brainstormDone.replace("Replace the form with a wizard.\n", ""),
	);
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("## Option B"),
	});
	expect(readState(stateFilePath(root)).feature?.phase).toBe("brainstorm");
	write(brainstorm, brainstormDone);
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("Next step of F001: GRILL"),
	});
	expect(existsSync(join(root, stagePath(feature, "grill")))).toBe(true);
	write(stagePath(feature, "grill"), grillDone);
	featureStop(root, sessionId, true);
	expect(readState(stateFilePath(root)).feature?.phase).toBe("spec");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "plan";
	});
	const decision = featureStop(root, sessionId, true);
	expect(decision?.type).toBe("continue");
	const reason = decision?.type === "continue" ? decision.reason : "";
	expect(reason).toContain("trume/architecture.md");
	expect(reason).toContain("no commands.test");
	expect(reason).toContain("requirements.md Screens");
	write("trume/architecture.md", completedArchitecture);
	expect(check("trume config test 'bun test'")).toEqual({ type: "allow" });
	expect((await runCli(root, ["config", "test"])).code).toBe(2);
	expect(await runCli(root, ["config", "test", "bun test"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("set commands.test"),
	});
	expect(readFileSync(join(root, projectFile), "utf8")).toContain(
		'test: "bun test"',
	);
	expect(check("trume config test 'npm test'").type).toBe("block");
	expect(await runCli(root, ["config", "test", "npm test"])).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("user's answer"),
	});
});

test("C9: REQ-1 recursive input searches require a digest refresh", () => {
	write(input, "# Customer\n");
	const folder = "trume/00-inputs";
	for (const [command, type] of [
		[`rg customer ${folder}`, "block"],
		[`grep -inR customer ${folder}/`, "block"],
		[`cd trume && grep --recursive customer 00-inputs`, "block"],
		[`bash -c 'rg customer ${folder}'`, "block"],
		[`cd ${folder} && rg customer`, "block"],
		[`cd ${folder} && ls`, "allow"],
		[`ls ${folder} && rg customer src`, "allow"],
		[`rg --files ${folder}`, "allow"],
		[`grep customer ${folder}`, "allow"],
	] as const)
		expect(check(command).type).toBe(type);
	recordUserPrompt(root, sessionId, "Refresh the inputs");
	updateState(stateFilePath(root), (state) => {
		state.inputDigestSession = sessionId;
	});
	expect(check(`rg customer ${folder}`).type).toBe("allow");
});

test("E13: REQ-1 recursive searches check paths separately from patterns", () => {
	const folder = "trume/00-inputs";
	for (const [command, type] of [
		[`rg '${folder}' src`, "allow"],
		[`grep -inR '${input}' src`, "allow"],
		[`rg --glob '${input}' -e '${folder}' src`, "allow"],
		[`rg -g '${folder}' --regexp=login trume`, "allow"],
		[`grep -r --exclude-dir '${folder}' -e login .`, "allow"],
		[`grep --recursive --regexp '${input}' trume`, "allow"],
		[`rg -- '${folder}' .`, "allow"],
		[`rg --glob '*.md' login ${folder}`, "block"],
		[`grep -rilelogin ${folder}`, "block"],
		[`rg -e login -- src ${folder}`, "block"],
		[`rg -i login ${folder}`, "block"],
		[`grep --color -r login ${folder}`, "block"],
		[`rg -e --files ${folder}`, "block"],
		[`rg --file=${input} src`, "block"],
		[`grep -r --file ${input} src`, "block"],
		[`rg -f${input} src`, "block"],
		[`grep -R -f patterns.txt ${folder}`, "block"],
		[`env -C ${folder} rg -e login`, "block"],
		[`env -C src rg login < ${input}`, "block"],
	] as const)
		expect(check(command).type).toBe(type);
});

test("C7: REQ-1 replacing repo suites with a root command needs a user turn", async () => {
	for (const repo of ["api", "web"]) mkdirSync(join(root, repo));
	write(
		projectFile,
		"repos:\n  api:\n    path: api\n    commands:\n      test: node --test\n  web:\n    path: web\n    commands:\n      test: bun test\n",
	);
	const command = "node scripts/check-api.js";
	const change = () => runCli(root, ["config", "test", command]);
	const shell = `trume config test "${command}"`;
	expect(check(shell).type).toBe("block");
	expect((await change()).stderr).toContain("user's answer");
	expect(readProjectConfig(root).commands.test).toBeUndefined();
	recordUserPrompt(root, sessionId, "Use the new workspace test command");
	expect(check(shell).type).toBe("allow");
	allowPromptCommands(root, sessionId, [["config", "test", command]]);
	expect((await change()).code).toBe(0);
	expect(readProjectConfig(root).commands.test).toBe(command);
});

test("a package test command can be updated through a folder alias in the user's turn", async () => {
	mkdirSync(join(root, "packages", "web"), { recursive: true });
	symlinkSync(
		join(root, "packages", "web"),
		join(root, "web-link"),
		"junction",
	);
	write(
		projectFile,
		"mode: idea\npackages:\n  web:\n    path: packages/web\n    commands:\n      test: bun test\n",
	);
	const command = 'trume config test --package web-link "vitest run"';
	const hookInput = JSON.stringify({
		...claudePreTool,
		cwd: root,
		session_id: sessionId,
		tool_name: "Bash",
		tool_input: { command },
		agent_id: undefined,
		agent_type: undefined,
	});
	recordUserPrompt(root, sessionId, "Use Vitest for the web package.");
	expect((await runCli(root, ["hook", "claude"], hookInput)).stdout).toBe("");
	expect(
		await runCli(root, [
			"config",
			"test",
			"--package",
			"web-link",
			"vitest run",
		]),
	).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("set packages.web.commands.test"),
	});
	endUserTurn(root, sessionId);
	expect((await runCli(root, ["hook", "claude"], hookInput)).stdout).toContain(
		'"permissionDecision":"deny"',
	);
	// Invalid package paths are diagnosed by the CLI itself.
	expect(check('trume config test --package ../web "vitest run"')).toEqual({
		type: "allow",
	});
});

test("an existing feature at Grill can reach Spec without a Brainstorm document", () => {
	const feature = startFeature(root, "Intake");
	write(
		stagePath(feature, "research"),
		`${researchDone}### Questions for GRILL\nNone.\n`,
	);
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "grill";
	});
	write(stagePath(feature, "grill"), grillDone);
	const result = featureStop(root, sessionId, true);
	expect(readState(stateFilePath(root)).feature?.phase).toBe("spec");
	expect(result).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("Next step of F001: SPEC"),
	});
	expect(existsSync(join(root, stagePath(feature, "brainstorm")))).toBe(false);
});

test("Brainstorm can still read an initial input that has no digest", () => {
	write(input, "# Scope\n");
	startFeature(root, "Intake");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "brainstorm";
	});
	expect(check(`cat ${input}`)).toEqual({ type: "allow" });
});

test("Plan still waits for source mapping after a digested input changes", () => {
	write(input, "# Scope\n");
	startFeature(root, "Intake");
	const fingerprint = pendingInputs(root)[0]?.sha256.slice(0, 12);
	write(digest, "## Source Headings\n- Scope\n");
	write(
		"trume/00-inputs/INDEX.md",
		`| requirements.md | ${fingerprint} | ${digest} | digested: 2026-11-28 |\n`,
	);
	write(input, "# Scope\n# Changed\n");
	expect(inputChangeLine(root)).toContain("1 input file is new or changed");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "plan";
	});
	const decision = featureStop(root, sessionId, true);
	const reason = decision?.type === "continue" ? decision.reason : "";
	expect(reason).toMatch(
		/Map these input headings in .*requirements\.md Scope/,
	);
	expect(reason).not.toContain("Digest these inputs before Plan");
});

test("Plan checks the new headings of a refreshed digest in a later feature", () => {
	write(input, "# Scope\n");
	write(digest, "## Source Headings\n- Scope\n");
	write(
		"trume/00-inputs/INDEX.md",
		`| requirements.md | ${pendingInputs(root)[0]?.sha256.slice(0, 12)} | ${digest} | digested: 2026-11-28 |\n`,
	);
	write(
		"trume/00-baseline/backlog.md",
		"- [x] F001 Intake\n- F002 Follow-up\n",
	);
	write(
		"trume/00-baseline/source-map.md",
		"| SRC-1 | requirements.md | Scope | F001 | Intake |\n",
	);
	const feature = startFeature(root, "Follow-up");
	expect(feature.id).toBe("F002");
	expect(feature.initialInputFiles).toBeUndefined();
	write(input, "# Scope\n# Follow-up\n");
	write(digest, "## Source Headings\n- Scope\n- Follow-up\n");
	write(
		"trume/00-inputs/INDEX.md",
		`| requirements.md | ${pendingInputs(root)[0]?.sha256.slice(0, 12)} | ${digest} | digested: 2026-11-29 |\n`,
	);
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "plan";
	});
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringMatching(
			/Map these input headings in .*requirements\.md Follow-up/,
		),
	});
});

test("Plan checks the pages of converted Docs sources", () => {
	write(projectFile, "mode: docs\ncommands:\n  test: bun test\n");
	write("trume/architecture.md", completedArchitecture);
	write("trume/00-baseline/backlog.md", "- F001 Intake\n");
	write(
		"trume/00-baseline/sources/brief.md",
		"<!-- Converted from brief.pdf by trume docs read --markdown. Do not edit; rerun the command after changing the source. -->\n\n## Page 1\n\nScope.\n\n## Page 2\n\nScreens.\n",
	);
	write(
		"trume/00-baseline/source-map.md",
		"| SRC-1 | brief.pdf | Page 1 | F001 | Scope |\n",
	);
	startFeature(root, "Intake");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "plan";
	});
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringMatching(
			/Map these input headings in .*brief\.pdf Page 2/,
		),
	});
	write("trume/00-baseline/sources/notes.md", "An unheaded baseline note.\n");
	write(
		"trume/00-baseline/source-map.md",
		"| SRC-1 | brief.pdf | Page 1 | F001 | Scope |\n| SRC-2 | brief.md | Page 2 | out of scope | Later |\n",
	);
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringMatching(
			/Map these input headings in .*notes\.md Whole document\./,
		),
	});
});

test("init handles unreadable state and refuses ambiguous prompt attribution", async () => {
	expect(
		await runCli(root, ["init", "--yes", "--install", "link"]),
	).toMatchObject({ code: 0 });
	const args = ["init", "--yes"];
	for (const session of ["session-a", "session-b"]) {
		recordUserPrompt(root, session, "Initialize this project.");
		allowPromptCommands(root, session, [args]);
	}
	expect(await runCli(root, args)).toMatchObject({
		code: 2,
		stderr: expect.stringMatching(
			/^trume: Multiple sessions authorized this command\./,
		),
	});
	write(".trume/state.json", "{");
	expect(await runCli(root, args)).toMatchObject({ code: 0, stderr: "" });
});

test("pausing keeps the feature in the backlog and continue reopens it", () => {
	write(
		"trume/00-baseline/backlog.md",
		"| ID | Feature | Status |\n| --- | --- | --- |\n| F001 | Intake | Open |\n| F002 | Old scope | Closed |\n| F003 | Follow-up | Open |\n",
	);
	startFeature(root, "Intake");
	expect(userCommand(root, "next", [], sessionId)?.()).toContain(
		"finish the current step",
	);
	expect(closeWork(root)).toEndWith(
		'Next in the backlog: F001 Intake. Say "continue" to start it.',
	);
	expect(userCommand(root, "next", [], sessionId)?.()).toContain(
		"F001 (Intake) is at step RESEARCH",
	);
	expect(readState(stateFilePath(root)).feature).toMatchObject({
		id: "F001",
		phase: "research",
	});
});

test("resuming Implement through the backlog omits completed initial digest guidance", () => {
	write(
		"trume/00-baseline/backlog.md",
		"| ID | Feature | Status |\n| --- | --- | --- |\n| F001 | Intake | Open |\n",
	);
	write(input, "# Scope\n");
	expect(userCommand(root, "feature", ["Intake"], sessionId)?.()).toContain(
		"Digest the original inputs",
	);
	const fingerprint = pendingInputs(root)[0]?.sha256.slice(0, 12);
	write(digest, "## Source Headings\n- Scope\n");
	write(
		"trume/00-inputs/INDEX.md",
		`| requirements.md | ${fingerprint} | ${digest} | digested: 2026-11-28 |\n`,
	);
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "implement";
	});
	closeWork(root);
	const resumed = userCommand(root, "next", [], sessionId)?.();
	expect(resumed).toContain("F001 (Intake) is at step IMPLEMENT");
	expect(resumed).not.toContain("Initial input digests are still pending");
});

test("trume next repeats what blocks an unchanged invalid spec", () => {
	const feature = startFeature(root, "Intake");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "spec";
	});
	write(
		stagePath(feature, "spec"),
		`## Goal\nShorter intake.\n\n## Requirements\n- Complete intake.\n\n## Out of Scope\nBilling.\n\n${specSections}`,
	);
	for (let run = 0; run < 2; run++)
		expect(userCommand(root, "next", [], sessionId)?.()).toContain(
			"give this requirement a REQ-n id",
		);
});

test("a named feature outside the backlog skips the reserved numbers", () => {
	write("trume/00-baseline/backlog.md", "- F001: Intake\n- F002: Export\n");
	expect(startFeature(root, "Unplanned").id).toBe("F003");
	closeWork(root);
	expect(startFeature(root, "export").id).toBe("F002");
});

test("workflow checks name a next action without a command for the user", () => {
	const feature = startFeature(root, "Intake");
	for (const command of [
		"echo x > trume/WORKFLOW.md",
		"echo x > src/intake.ts",
		"trume done",
		"gh pr merge 42",
	]) {
		const result = check(command);
		expect(result).toMatchObject({
			type: "block",
			reason: expect.stringMatching(/^trume: RESEARCH — .+\nNext: \S/),
		});
		expect(JSON.stringify(result)).not.toContain("!trume");
	}
	write(stagePath(feature, "research"), "## Context\nIntake.\n");
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("Next: Keep those headings"),
	});
	recordUserPrompt(root, sessionId, "merge đi");
	expect(check("gh pr merge 42")).toEqual({ type: "allow" });
	expect(check("gh pr merge 42", "child").type).toBe("block");
	endUserTurn(root, sessionId);
	expect(check("gh pr merge 42").type).toBe("block");
});

test("B2 REQ-5: a named merge requires the same repository and PR", () => {
	const url = "https://github.com/acme/api/pull/42";
	recordUserPrompt(root, sessionId, `merge ${url}`);
	for (const [command, decision] of [
		[`gh pr merge ${url}`, "allow"],
		["gh pr merge https://github.com/acme/web/pull/42", "block"],
		["gh pr merge --squash", "block"],
		["gh pr merge 42", "block"],
		["gh -R acme/web pr merge 42", "block"],
		["gh pr merge 42 --repo acme/api", "allow"],
	] as const) {
		expect(check(command).type).toBe(decision);
	}
});

test("gh pr merge needs a user message that asks for that merge", () => {
	for (const text of [
		"Looks good, thanks.",
		"do not merge yet",
		"can't merge #42 yet",
		"hold off on the merge of #42",
		"Should we merge #42?",
		"đừng merge #42",
		"chưa merge #42 nhé",
		"không merge #42",
		"khoan merge đã",
		"merge #42 thì chưa",
		"merge #42? Not yet.",
		"merge #42 sau nhé",
		"fix the merge conflict, then push",
		"revert the merge commit",
		"merge #7",
		"merge https://github.com/acme/app/pull/7",
	]) {
		recordUserPrompt(root, sessionId, text);
		expect(check("gh pr merge 42").type).toBe("block");
	}
	recordUserPrompt(root, sessionId, "merge #42");
	for (const command of [
		"gh pr merge --squash 7",
		"gh pr merge -b 'for #42' --squash 7",
		"gh pr merge 42 && gh pr merge 7",
	]) {
		expect(check(command).type).toBe("block");
	}
	for (const text of [
		"merge it",
		"I want to merge #42",
		"không có lỗi thì merge #42",
		"merge #42 sau khi CI xanh",
		"merge #42 and deploy later",
		"Merge #42 please",
		"fix the merge conflict, then merge #42",
	]) {
		recordUserPrompt(root, sessionId, text);
		expect(check("gh pr merge 42")).toEqual({ type: "allow" });
		expect(check("gh pr merge --squash 42")).toEqual({ type: "allow" });
	}
});

test("a questions subsection does not satisfy the research Options check", () => {
	const feature = startFeature(root, "Intake");
	write(
		stagePath(feature, "research"),
		`${researchDone.replace("Reuse the form.\n", "")}### Questions for GRILL\nNone.\n`,
	);
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("empty sections: ## Options"),
	});
});

test("a questions subsection before Options does not hide Options", () => {
	const feature = startFeature(root, "Intake");
	write(
		stagePath(feature, "research"),
		researchDone.replace(
			"## Options",
			"### Questions for GRILL\nNone.\n## Options",
		),
	);
	expect(featureStop(root, sessionId, true)).toMatchObject({
		type: "continue",
		reason: expect.stringContaining("Next step of F001: BRAINSTORM"),
	});
});

test("the first feature still waits for an input that is not digested yet", async () => {
	write(input, "# Scope\n");
	const fingerprint = pendingInputs(root)[0]?.sha256.slice(0, 12);
	write(digest, "## Source Headings\n- Scope\n");
	write(
		"trume/00-inputs/INDEX.md",
		`| requirements.md | ${fingerprint} | ${digest} | digested: 2026-11-28 |\n`,
	);
	write("trume/00-inputs/later.md", "# Later idea\n");
	expect(startFeature(root, "Intake").initialInputFiles).toEqual(["later.md"]);
	expect(initialDigestGuide(root, "F001")).toContain(
		"Digest the original inputs",
	);
	expect(initialDigestGuide(root, "F001")).toContain("still pending");
	const startup = await runCli(
		root,
		["hook", "claude"],
		JSON.stringify({ ...claudeStartup, cwd: root, session_id: sessionId }),
	);
	expect(startup.stdout).toContain("still pending");
	rmSync(join(root, "trume/00-inputs/later.md"));
	write("trume/00-inputs/new.md", "# Another idea\n");
	const nextStartup = await runCli(
		root,
		["hook", "claude"],
		JSON.stringify({ ...claudeStartup, cwd: root, session_id: sessionId }),
	);
	expect(nextStartup.stdout).not.toContain("still pending");
	expect(nextStartup.stdout).toContain("1 input file is new or changed");
});

test("a changed initial input still needs a refresh after its first digest", async () => {
	write(input, "# Scope\n");
	const fingerprint = pendingInputs(root)[0]?.sha256.slice(0, 12);
	startFeature(root, "Intake");
	write(digest, "## Source Headings\n- Scope\n");
	write(
		"trume/00-inputs/INDEX.md",
		`| requirements.md | ${fingerprint} | ${digest} | digested: 2026-11-28 |\n`,
	);
	write(input, "# Revised scope\n");
	const startup = await runCli(
		root,
		["hook", "claude"],
		JSON.stringify({ ...claudeStartup, cwd: root, session_id: sessionId }),
	);
	expect(startup.stdout).toContain("1 input file is new or changed");
	expect(check(`cat ${input}`).type).toBe("block");
});

test("new and changed originals are announced once and refreshed only in an authorized turn", async () => {
	write(input, "# Scope\n");
	const fingerprint = pendingInputs(root)[0]?.sha256.slice(0, 12);
	write(digest, "## Source Headings\n- Scope\n");
	write(
		"trume/00-inputs/INDEX.md",
		"| requirements.md | " +
			fingerprint +
			" | " +
			digest +
			" | digested: 2026-11-28 |\n",
	);
	write(
		"trume/00-baseline/source-map.md",
		"| SRC-1 | requirements.md | Scope | out of scope | Deferred |\n",
	);
	startFeature(root, "Intake");
	expect(statusReport(root)).not.toContain("new or changed since");
	expect((await runCli(root, ["inputs", "changed"])).stdout).toContain(
		"Input index is current",
	);
	expect((await runCli(root, ["inputs", "unknown"])).code).toBe(2);
	write("trume/00-inputs/new.md", "# Another idea\n");
	expect((await runCli(root, ["inputs", "changed"])).stdout).toContain(
		"trume/00-inputs/new.md",
	);
	expect(statusReport(root).match(/new or changed since/g)).toHaveLength(1);
	write("trume/00-inputs/another.md", "# Another input\n");
	expect(statusReport(root)).toContain("2 input files are new or changed");
	expect(check("cat < trume/00-inputs/new.md").type).toBe("block");
	expect(check("trume inputs digest").type).toBe("block");
	expect((await runCli(root, ["inputs", "digest"])).code).toBe(2);
	recordUserPrompt(root, sessionId, "Please digest the new input.");
	expect(check("trume inputs digest")).toEqual({ type: "allow" });
	expect(check(`cat ${input}`).type).toBe("block");
	expect(check("cd trume/00-inputs && cat requirements.md").type).toBe("block");
	expect(
		(
			await runCli(
				root,
				["hook", "claude"],
				JSON.stringify({
					...claudePreTool,
					cwd: root,
					session_id: sessionId,
					tool_name: "Bash",
					tool_input: { command: "trume inputs digest" },
					agent_id: undefined,
					agent_type: undefined,
				}),
			)
		).code,
	).toBe(0);
	expect(await runCli(root, ["inputs", "digest"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("digest refresh authorized"),
	});
	expect(check(`cat ${input}`)).toEqual({ type: "allow" });
	endUserTurn(root, sessionId);
	expect(check(`cat ${input}`).type).toBe("block");

	const index = join(root, "trume/00-inputs/INDEX.md");
	rmSync(index);
	mkdirSync(index);
	expect(await runCli(root, ["inputs", "changed"])).toMatchObject({
		code: 1,
		stdout: expect.stringContaining("trume inputs:"),
	});
});

test("PowerShell here-strings and Bash heredocs only expose actual write destinations to Guard", () => {
	const feature = startFeature(root, "X");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.phase = "design";
	});
	const payload =
		"<script>\nconst view = (a) => a > 1 ? 'hi' : \"bye\";\n</script>\ntrume override system | Out-File src/a.ts";
	const option = `${stagePath(feature, "design")}/option-a.html`;
	for (const command of [
		(target: string) =>
			"$content = @'\r\n" +
			payload +
			"\r\n'@\r\nSet-Content -LiteralPath " +
			target +
			" -Value $content",
		(target: string) =>
			'$content = @"\n' +
			payload +
			'\n"@\nSet-Content -LiteralPath ' +
			target +
			" -Value $content",
		(target: string) => `cat <<'HTML' > ${target}\n${payload}\nHTML`,
	]) {
		expect(check(command(option))).toEqual({ type: "allow" });
		expect(check(command("src/app.ts"))).toMatchObject({
			type: "block",
			targets: ["src/app.ts"],
		});
	}
});

test("workflow guidance keeps command entry with the agent", () => {
	const repository = join(import.meta.dir, "..");
	const skills = join(repository, "plugin", "skills");
	for (const dir of readdirSync(skills, { withFileTypes: true })) {
		if (dir.isDirectory())
			expect(
				readFileSync(join(skills, dir.name, "SKILL.md"), "utf8"),
			).not.toContain("!trume");
	}
	expect(readFileSync(join(repository, "README.md"), "utf8")).not.toContain(
		"!trume",
	);
	for (const dir of readdirSync(skills, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const skill = readFileSync(join(skills, dir.name, "SKILL.md"), "utf8");
		const description = /^description: "(.*)"$/m.exec(skill)?.[1];
		expect(description?.length ?? Infinity).toBeLessThanOrEqual(150);
	}
});

test("Guard allows DESIGN.md writes only from Implement", () => {
	const event: HookEvent = {
		cli: "claude",
		kind: "tool-pre",
		cwd: root,
		sessionId,
		tool: {
			name: "Write",
			kind: "write",
			input: { file_path: "DESIGN.md" },
			writes: ["DESIGN.md"],
		},
	};
	const feature = {
		...startFeature(root, "Intake"),
		phase: "implement",
	} as const;
	expect(
		guard(event, root, {
			state: { attempts: {}, feature: { ...feature, phase: "plan" } },
		}).type,
	).toBe("block");
	expect(
		guard(event, root, {
			state: { attempts: {}, feature },
			execution: "single",
		}),
	).toEqual({ type: "allow" });
});

test("REQ-1 R6-02: only PRs in affirmative merge sentences are authorized", () => {
	for (const [text, pr, type] of [
		["Merge #42 only. Leave #43 open.", 43, "block"],
		["Merge #42 only. Leave #43 open.", 42, "allow"],
		["Merge #42! Check PR 43", 43, "block"],
		["Review #43? Merge #42", 43, "block"],
		["Merge #42; don't merge #43", 42, "block"],
		["Merge #42; don't merge #43", 43, "block"],
		["Merge it\nDiscuss #43", 43, "block"],
		["Merge #42 and #43", 42, "allow"],
		["Merge #42 and #43", 43, "allow"],
		["Merge all except #43", 43, "block"],
		["Merge https://github.com/acme/app/pull/42", 42, "allow"],
	] as const) {
		recordUserPrompt(root, sessionId, text);
		expect(check(`gh pr merge ${pr}`).type).toBe(type);
	}
});

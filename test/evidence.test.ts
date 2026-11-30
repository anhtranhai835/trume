import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeToEvent } from "../src/adapters/claude.ts";
import { codexToEvent } from "../src/adapters/codex.ts";
import { recordEvidence } from "../src/core/evidence.ts";
import { readProjectConfig } from "../src/core/project.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-evidence-"));
	mkdirSync(join(root, "trume"), { recursive: true });
	writeFileSync(
		join(root, "trume", "project.yaml"),
		"commands:\n  test: bun test\n  typecheck: bunx tsc --noEmit\n",
	);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const fixture = (cli: string, name: string) =>
	JSON.parse(
		readFileSync(
			join(import.meta.dir, "fixtures", cli, `${name}.json`),
			"utf8",
		),
	);
const evidence = () =>
	readFileSync(join(root, ".trume", "evidence.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

test("records a Codex test run with an unknown result and the output tail", () => {
	const event = codexToEvent(fixture("codex", "PostToolUse-Bash-test-fail"));
	expect(recordEvidence(event, root, readProjectConfig(root))).toBe(true);
	const [entry] = evidence();
	expect(entry).toMatchObject({
		cli: "codex",
		check: "test",
		command: "bun test",
		result: "unknown",
	});
	expect(entry.output).toContain("1 fail");
	expect(entry.output.split("\n").length).toBeLessThanOrEqual(40);
});

test("records Claude pass and fail from PostToolUse and PostToolUseFailure", () => {
	const base = fixture("claude-code", "PostToolUse-Bash");
	const pass = claudeToEvent({
		...base,
		tool_input: { command: "bunx tsc --noEmit" },
	});
	const fail = claudeToEvent({
		...fixture("claude-code", "PostToolUseFailure-Bash-test-fail"),
	});
	const config = readProjectConfig(root);
	expect(recordEvidence(pass, root, config)).toBe(true);
	recordEvidence(fail, root, config);
	expect(evidence().map((entry) => [entry.check, entry.result])).toEqual([
		["typecheck", "pass"],
		["test", "fail"],
	]);
});

test("matches run commands, not their text, and keeps a combined result unknown", () => {
	const base = fixture("claude-code", "PostToolUse-Bash");
	const run = (command: string) =>
		recordEvidence(
			claudeToEvent({ ...base, tool_input: { command } }),
			root,
			readProjectConfig(root),
		);
	expect(run('echo "bun test"')).toBe(false);
	run("bunx tsc --noEmit; bun test");
	run("bun test && bunx tsc --noEmit");
	expect(evidence().map((entry) => [entry.check, entry.result])).toEqual([
		["test", "unknown"],
		["typecheck", "unknown"],
		["test", "pass"],
		["typecheck", "pass"],
	]);
});

test("does not blame the test for a failure earlier in an && chain", () => {
	const fail = fixture("claude-code", "PostToolUseFailure-Bash-test-fail");
	recordEvidence(
		claudeToEvent({
			...fail,
			tool_input: { ...fail.tool_input, command: "npm ci && bun test" },
		}),
		root,
		readProjectConfig(root),
	);
	expect(evidence().map((entry) => [entry.check, entry.result])).toEqual([
		["test", "unknown"],
	]);
});

test("ignores commands that are not configured checks", () => {
	const event = claudeToEvent(fixture("claude-code", "PostToolUse-Bash"));
	expect(recordEvidence(event, root, readProjectConfig(root))).toBe(false);
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { defaultIgnoreGlobs, defaultTestGlobs } from "../src/core/project.ts";
import { readState, stateFilePath } from "../src/core/state.ts";
import {
	classifyRedRun,
	findChangedTestFiles,
	findMissingReqs,
	formatTaskStatus,
	hashFile,
	relockTests,
	reopenTest,
	snapshotTestFiles,
	startTask,
	taskContextLine,
	verifyLockedTestHashes,
} from "../src/core/task.ts";
import { commitAll } from "./fixtures/git.ts";

describe("task lifecycle and test locking", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "trume-task-"));
		mkdirSync(join(root, "trume"), { recursive: true });
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"commands:\n  test: bun test\n",
		);
	});

	afterEach(() => {
		rmSync(root, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	});

	test("snapshots test files while ignoring node_modules, .git, .trume, and non-tests", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
		mkdirSync(join(root, ".git"), { recursive: true });
		mkdirSync(join(root, ".trume"), { recursive: true });
		writeFileSync(join(root, "test", "a.test.ts"), "test('a', () => {});\n");
		writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
		writeFileSync(join(root, "src", "b.test.ts"), "test('b', () => {});\n");
		writeFileSync(join(root, "node_modules", "pkg", "x.test.ts"), "ignored\n");
		writeFileSync(join(root, ".git", "x.test.ts"), "ignored\n");
		writeFileSync(join(root, ".trume", "x.test.ts"), "ignored\n");

		const snapshots = snapshotTestFiles(
			root,
			defaultTestGlobs,
			defaultIgnoreGlobs,
		);
		expect(Object.keys(snapshots).sort()).toEqual([
			"src/b.test.ts",
			"test/a.test.ts",
		]);
		expect(snapshots["test/a.test.ts"]).toBe(
			hashFile(join(root, "test", "a.test.ts")),
		);
	});

	test("skips test files Git ignores, keeps new untracked ones", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		mkdirSync(join(root, "dist", "test"), { recursive: true });
		writeFileSync(join(root, ".gitignore"), "dist/\n");
		writeFileSync(join(root, "test", "a.test.ts"), "a\n");
		writeFileSync(join(root, "dist", "test", "a.test.js"), "built\n");
		commitAll(root);
		writeFileSync(join(root, "test", "b.test.ts"), "b\n");
		const snapshots = snapshotTestFiles(
			root,
			defaultTestGlobs,
			defaultIgnoreGlobs,
		);
		expect(Object.keys(snapshots).sort()).toEqual([
			"test/a.test.ts",
			"test/b.test.ts",
		]);
	});

	test("snapshots the child repos a workspace root repo ignores", () => {
		mkdirSync(join(root, "api", "test"), { recursive: true });
		writeFileSync(join(root, "api", "test", "a.test.ts"), "a\n");
		commitAll(join(root, "api"));
		writeFileSync(join(root, ".gitignore"), "/api/\n");
		commitAll(root);
		expect(
			Object.keys(
				snapshotTestFiles(root, defaultTestGlobs, defaultIgnoreGlobs),
			),
		).toEqual(["api/test/a.test.ts"]);
	});

	test("detects newly added and modified test files against base snapshots", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(join(root, "test", "existing.test.ts"), "v1\n");
		const base = snapshotTestFiles(root, defaultTestGlobs, defaultIgnoreGlobs);

		expect(
			findChangedTestFiles(root, base, defaultTestGlobs, defaultIgnoreGlobs),
		).toEqual([]);

		writeFileSync(join(root, "test", "existing.test.ts"), "v2\n");
		writeFileSync(join(root, "test", "new.test.ts"), "new\n");
		const changed = findChangedTestFiles(
			root,
			base,
			defaultTestGlobs,
			defaultIgnoreGlobs,
		);
		expect(changed.map((entry) => entry.path)).toEqual([
			"test/existing.test.ts",
			"test/new.test.ts",
		]);
		expect(changed[0]?.hash).toBe(
			hashFile(join(root, "test", "existing.test.ts")),
		);
	});

	test("finds missing REQ IDs using whole-token matching", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(
			join(root, "test", "login.test.ts"),
			'test("REQ-10 handles login", () => {});\n',
		);

		expect(findMissingReqs(root, ["test/login.test.ts"], ["REQ-10"])).toEqual(
			[],
		);
		expect(
			findMissingReqs(root, ["test/login.test.ts"], ["REQ-1", "REQ-10"]),
		).toEqual(["REQ-1"]);
	});

	test("classifies RED test runs accurately", () => {
		expect(classifyRedRun({ output: "all passed", passed: true })).toEqual({
			ok: false,
			reason: expect.stringContaining("already pass"),
		});
		expect(
			classifyRedRun({
				output: "",
				problem: "could not verify (timed out after 5s)",
			}),
		).toEqual({
			ok: false,
			reason: "could not verify (timed out after 5s)",
		});
		expect(
			classifyRedRun({
				output: "SyntaxError: Unexpected token '}' at test/a.test.ts:4",
				passed: false,
			}),
		).toEqual({
			ok: false,
			reason: expect.stringContaining("syntax error"),
		});
		expect(
			classifyRedRun({
				output: "Expected: 2\nReceived: 1\n(fail) REQ-1 adds numbers",
				passed: false,
			}),
		).toEqual({ ok: true });
		expect(
			classifyRedRun({
				output:
					"error: Cannot find module '../src/calc.ts' from 'test/calc.test.ts'",
				passed: false,
			}),
		).toEqual({ ok: true });
		expect(
			classifyRedRun({
				output: "AssertionError: Expected 3 but found 2",
				passed: false,
			}),
		).toEqual({ ok: true });
		// Red must come from the new tests, not from an existing failure.
		expect(
			classifyRedRun(
				{ output: "(fail) test/old.test.ts > legacy", passed: false },
				["test/login.test.ts"],
			),
		).toEqual({
			ok: false,
			reason: expect.stringContaining("does not name the new tests"),
		});
		expect(
			classifyRedRun(
				{ output: "test/login.test.ts:\n(fail) REQ-1 login", passed: false },
				["test/login.test.ts"],
			),
		).toEqual({ ok: true });
		expect(
			classifyRedRun({
				output: 'error: Expected ")" but found "}"',
				passed: false,
			}),
		).toEqual({
			ok: false,
			reason: expect.stringContaining("syntax error"),
		});
	});

	test("detects tampered or deleted locked test files", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		const fileA = join(root, "test", "a.test.ts");
		const fileB = join(root, "test", "b.test.ts");
		writeFileSync(fileA, "original A\n");
		writeFileSync(fileB, "original B\n");
		const locked = {
			"test/a.test.ts": hashFile(fileA),
			"test/b.test.ts": hashFile(fileB),
		};

		expect(verifyLockedTestHashes(root, locked)).toEqual([]);

		writeFileSync(fileA, "cheated A\n");
		rmSync(fileB);
		expect(verifyLockedTestHashes(root, locked)).toEqual([
			"test/a.test.ts",
			"test/b.test.ts",
		]);
	});

	test("relocks edited tests while the user has the lock open", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		mkdirSync(join(root, ".trume"), { recursive: true });
		const fileA = join(root, "test", "a.test.ts");
		const fileB = join(root, "test", "b.test.ts");
		writeFileSync(fileA, "original A\n");
		writeFileSync(fileB, "original B\n");
		const lockedTests = {
			"test/a.test.ts": hashFile(fileA),
			"test/b.test.ts": hashFile(fileB),
		};
		writeFileSync(
			stateFilePath(root),
			`${JSON.stringify({
				attempts: {},
				task: {
					id: "T01",
					phase: "code",
					reqs: [],
					baseTestSnapshots: {},
					lockedTests,
				},
			})}\n`,
		);
		writeFileSync(fileA, "fixed A\n");
		rmSync(fileB);
		expect(relockTests(root)).toEqual(["test/a.test.ts", "test/b.test.ts"]);
		const task = readState(stateFilePath(root)).task;
		expect(task?.lockedTests).toEqual({ "test/a.test.ts": hashFile(fileA) });
		expect(verifyLockedTestHashes(root, task?.lockedTests ?? {})).toEqual([]);
		expect(relockTests(root)).toEqual([]);
	});

	test("starts a task in test phase and reopens locked tests with audit log", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(join(root, "test", "base.test.ts"), "base\n");
		mkdirSync(join(root, ".trume"), { recursive: true });
		writeFileSync(join(root, ".trume", "escalation.md"), "old\n");
		const advice = join(root, ".trume", "advice.md");
		writeFileSync(advice, "old\n");

		const started = startTask(root, { id: "T01", reqs: ["REQ-1", "REQ-2"] });
		expect(started.id).toBe("T01");
		expect(started.phase).toBe("test");
		expect(started.reqs).toEqual(["REQ-1", "REQ-2"]);
		expect(started.baseTestSnapshots["test/base.test.ts"]).toBe(
			hashFile(join(root, "test", "base.test.ts")),
		);
		expect(started.lockedTests).toEqual({});
		expect(existsSync(join(root, ".trume", "escalation.md"))).toBe(false);
		expect(existsSync(advice)).toBe(false);

		expect(() => reopenTest(root, "reason")).toThrow("not locked yet");

		// Simulate locked task in code phase.
		const statePath = stateFilePath(root);
		const current = readState(statePath);
		writeFileSync(
			statePath,
			`${JSON.stringify({
				...current,
				task: {
					...started,
					phase: "code",
					lockedTests: {
						"test/base.test.ts": hashFile(join(root, "test", "base.test.ts")),
					},
					reviewStatus: "approved",
				},
			})}\n`,
		);

		writeFileSync(advice, "old\n");
		const reopened = reopenTest(root, "the test has the wrong boundary");
		expect(existsSync(advice)).toBe(false);
		expect(reopened.phase).toBe("test");
		expect(reopened.lockedTests).toEqual({});
		expect(reopened.reopenLog).toEqual([
			{ at: expect.any(String), reason: "the test has the wrong boundary" },
		]);
		const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
		expect(audit).toContain("reopen-test");
		expect(audit).toContain("the test has the wrong boundary");
	});

	test("generates concise context lines and status summaries", () => {
		expect(taskContextLine(undefined)).toBeUndefined();
		expect(formatTaskStatus(undefined)).toContain("No trume task is open");

		const testTask = {
			id: "T01",
			phase: "test" as const,
			reqs: ["REQ-1"],
			baseTestSnapshots: {},
			lockedTests: {},
		};
		const testLine = taskContextLine(testTask);
		expect(testLine).toContain("T01");
		expect(testLine).toContain("REQ-1");
		expect(testLine).toContain("TEST");
		expect(testLine).toContain("trume:tdd");
		expect(testLine).not.toMatch(/^\s*[[{]/);

		const codeTask = {
			...testTask,
			phase: "code" as const,
			lockedTests: { "test/a.test.ts": "a".repeat(64) },
		};
		const codeLine = taskContextLine(codeTask, { cli: "claude" });
		expect(codeLine).toContain("CODE");
		expect(codeLine).toContain("implementer");
		expect(codeLine).toContain("test/a.test.ts");
		expect(codeLine).not.toMatch(/^\s*[[{]/);
		expect(formatTaskStatus(codeTask)).toContain("test/a.test.ts");

		const failedCodeLine = taskContextLine(
			{
				...codeTask,
				reviewStatus: "failed" as const,
				reviewAttempts: 1,
				lastReviewFile: ".trume/reviews/T01/review-1.md",
			},
			{ cli: "codex" },
		);
		expect(failedCodeLine).toContain("implementer");
		expect(failedCodeLine).toContain(".trume/reviews/T01/review-1.md");
		expect(failedCodeLine).not.toMatch(/^\s*[[{]/);

		const reviewLine = taskContextLine(
			{
				...codeTask,
				phase: "review" as const,
				reviewStatus: "pending" as const,
			},
			{ cli: "claude" },
		);
		expect(reviewLine).toContain("REVIEW");
		expect(reviewLine).toContain("reviewer");
		expect(reviewLine).not.toMatch(/^\s*[[{]/);

		expect(taskContextLine({ ...codeTask, phase: "done" })).toBeUndefined();
		expect(taskContextLine({ ...codeTask, phase: "blocked" })).toBeUndefined();
	});

	test("reads an empty legacy {} state.json as default attempts map", () => {
		const path = stateFilePath(root);
		mkdirSync(join(root, ".trume"), { recursive: true });
		writeFileSync(path, "{}\n");
		expect(readState(path)).toEqual({ attempts: {} });
	});
});

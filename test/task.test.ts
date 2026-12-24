import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearOverride, setOverride } from "../src/core/gates.ts";
import { defaultIgnoreGlobs, defaultTestGlobs } from "../src/core/project.ts";
import { readState, stateFilePath } from "../src/core/state.ts";
import {
	formatTaskStatus,
	openTask,
	startTask,
	taskContextLine,
} from "../src/core/task.ts";
import { changedFiles, snapshotFiles } from "../src/core/task-changes.ts";
import {
	classifyRedRun,
	findChangedTestFiles,
	hashFile,
	relockTests,
	reopenTest,
	snapshotTestFiles,
	testReqCounts,
	verifyLockedTestHashes,
} from "../src/core/test-lock.ts";
import { runCli } from "./fixtures/cli.ts";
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

	test("snapshots the declared repos a workspace root repo ignores", () => {
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"repos:\n  api:\n    path: services/core/api\n",
		);
		for (const repo of ["services/core/api", "legacy"]) {
			mkdirSync(join(root, repo, "test"), { recursive: true });
			writeFileSync(join(root, repo, "test", "a.test.ts"), "a\n");
			commitAll(join(root, repo));
		}
		writeFileSync(join(root, ".gitignore"), "/services/\n/legacy/\n");
		commitAll(root);
		expect(
			Object.keys(
				snapshotTestFiles(root, defaultTestGlobs, defaultIgnoreGlobs),
			),
		).toEqual(["services/core/api/test/a.test.ts"]);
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

	test("counts only whole REQ tokens", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(
			join(root, "test", "login.test.ts"),
			"// REQ-10 REQ-10 otherREQ-1 REQ-1_suffix\n",
		);

		expect(testReqCounts(root, ["test/login.test.ts"])).toEqual({
			"test/login.test.ts": { "REQ-10": 2 },
		});
	});

	test("REQ-1 recognizes RED when Bun cannot load the new test's module", () => {
		for (const output of [
			"bun test v1.3.0\n\ntest/calc.test.ts:\nerror: Cannot find module '../src/calc.ts' from '/app/test/calc.test.ts'",
			"Runner v1.2:\n(fail) test/calc.test.ts",
		])
			expect(
				classifyRedRun({ output, passed: false }, ["test/calc.test.ts"]),
			).toEqual({ ok: true });
	});

	test("D3: REQ-1 RED uses the result under a spaced Bun file heading", () => {
		const file = "tests/reset password.test.ts";
		for (const [result, ok] of [
			["pass", false],
			["fail", true],
		] as const) {
			const output = `${file}:\n(${result}) resets password\n\ntests/other.test.ts:\n(fail) existing behavior`;
			expect(classifyRedRun({ output, passed: false }, [file])).toMatchObject({
				ok,
			});
		}
	});

	test("REQ-1 RED ignores printed lines that look like a file heading", () => {
		const output =
			"test/calc.test.ts:\nconfig.json:\n{ a: 1 }\n(fail) REQ-1 adds";
		expect(
			classifyRedRun({ output, passed: false }, ["test/calc.test.ts"]),
		).toEqual({ ok: true });
	});

	test("C4: REQ-1 RED accepts spaces and brackets inside test names", () => {
		for (const [file, output, ok] of [
			["reset password.test.ts", "FAIL tests/reset password.test.ts", true],
			["[id].test.ts", "FAIL tests/[id].test.ts", true],
			["[id].test.ts", "FAIL other/[id].test.ts", false],
			["reset password.test.ts", "FAIL reset password.test", true],
		] as const)
			expect(
				classifyRedRun({ output, passed: false }, [`tests/${file}`]),
			).toMatchObject({ ok });
	});

	test("REQ-1 RED accepts spaces, brackets and parentheses in test folders", () => {
		for (const [file, output, ok] of [
			["app/[id]/page.test.ts", "app\\[id]\\page.test.ts:\n(fail) shows", true],
			["app/[id]/page.test.ts", "not ok 1 - app\\\\[id]\\\\page.test.ts", true],
			["app/(auth)/page.test.ts", "FAIL app/(auth)/page.test.ts", true],
			["src/my tests/page.test.ts", "FAIL ./src/my tests/page.test.ts", true],
			["web/app/[id]/page.test.ts", "FAIL app/[id]/page.test.ts", true],
			["test/login.test.ts", "Failed: login.test.ts.", true],
			["app/[id]/page.test.ts", "FAIL app/[slug]/page.test.ts", false],
			["web/app/[id]/page.test.ts", "FAIL api/app/[id]/page.test.ts", false],
		] as const)
			expect(classifyRedRun({ output, passed: false }, [file])).toMatchObject({
				ok,
			});
	});

	test("REQ-1 RED tells missing behavior from a test that cannot be parsed", () => {
		const file = "test/new.test.ts";
		const heading = `${file}:\n\n# Unhandled error between tests\n`;
		const frame = "\n\n  1 | const parse = () => {\n> 2 |   throw bad;\n";
		for (const output of [
			`${heading}SyntaxError: Export named 'add' not found in module '/app/src/calc.ts'.`,
			`SyntaxError: The requested module '../src/calc.ts' does not provide an export named 'add'\n✖ ${file}`,
			`${file}:\nSyntaxError: JSON Parse error: Unexpected identifier "bad"\n(fail) REQ-1`,
			`SyntaxError: Unexpected token 'b', "bad" is not valid JSON\n    at ${file}:3:1`,
			`${file}:\nerror: Unexpected status 500\n    at ${file}:3:1\n(fail) REQ-1`,
			`${file}:1:8 - error TS1192: Module has no default export.`,
			`SyntaxError: bad price\n    at parse (/app/src/price.js:3:9)\n    at /app/${file}:3:1\n✖ ${file}`,
			`FAIL ${file} > REQ-1\nSyntaxError: Invalid regular expression: /(/: Unterminated group\n ❯ search src/search.ts:2:10`,
			`FAIL ${file}\n  ● REQ-1\n    ParseError: bad price${frame}\n      at parse (src/price.js:3:9)`,
			`packages/a test: ${file}:\npackages/a test: (fail) REQ-1 adds`,
			`a:test: FAIL ${file}`,
			`error: Expected status 200, found 404\n    at /app/${file}:5:9\n(fail) REQ-1`,
			`[ERROR] REQ-1 -- Time elapsed: 0.1 s <<< ERROR! -- in test.new.test\njava.lang.IllegalStateException`,
		])
			expect(classifyRedRun({ output, passed: false }, [file])).toEqual({
				ok: true,
			});
		for (const output of [
			`${heading}error: Unexpected end of file\n    at /app/${file}:3:1`,
			`${heading}error: Unexpected }\n    at /app/${file}:5:1`,
			`${heading}error: Syntax Error\n    at /app/${file}:3:10`,
			`E     File "/app/${file}", line 3\nE       add(\nE          ^\nE   SyntaxError: '(' was never closed`,
			`FAIL ${file}\nError: Transform failed with 1 error:\n/app/${file}:3:0: ERROR: Unexpected end of file`,
			`${file}:3:1 - error TS1005: ')' expected.`,
			`./${file}:5:2: syntax error: unexpected newline`,
			`/app/${file}(5,10): error CS1002: ; expected`,
			`${file}:5:2: expected ')', found newline`,
			`FAIL ${file} [ ${file} ]\nError: Failed to parse source for import analysis because the content contains invalid JS syntax.`,
			`PHP Parse error:  syntax error, unexpected token "}" in /app/${file} on line 9`,
			`FAIL ${file} [ ${file} ]\nError: No test suite found in file /app/${file}`,
			`FAIL ${file}\n  ● Test suite failed to run\n\n    Your test suite must contain at least one test.`,
			`# /app/${file}:3\n# \n# SyntaxError: Unexpected end of input\n#     at compileSourceTextModule (node:internal/modules/esm/utils:317:16)\nnot ok 1 - ${file}`,
		])
			expect(classifyRedRun({ output, passed: false }, [file])).toEqual({
				ok: false,
				reason: expect.stringContaining("syntax error"),
			});
	});

	test("REQ-1 a javac parse error is not red, but a missing symbol is", () => {
		const file = "src/test/java/FooTest.java";
		for (const [line, ok] of [
			[`${file}:2: error: ';' expected`, false],
			[`[ERROR] /app/${file}:[10,20] ';' expected`, false],
			[`${file}:2: error: cannot find symbol`, true],
		] as const)
			expect(classifyRedRun({ output: line, passed: false }, [file]).ok).toBe(
				ok,
			);
	});

	test("REQ-1 explicit runner results ending in a colon identify the failing test", () => {
		const file = "tests/login.test.ts";
		for (const [line, ok] of [
			[`FAIL ${file}:`, true],
			[`FAILED ${file}:`, true],
			[`PASS ${file}:`, false],
			["FAIL other/login.test.ts:", false],
		] as const) {
			const output = `${line}\nAssertionError: missing session`;
			expect(classifyRedRun({ output, passed: false }, [file]).ok).toBe(ok);
		}
	});

	test("REQ-1 Bun headings with spaces require a failure in the new test", () => {
		const file = "test/login flow.test.ts";
		for (const [line, ok] of [
			["(pass) login", false],
			["(pass) login\nloaded test/login flow.test.ts", false],
			["(fail) login", true],
			["(fail) REQ-1 reads config.json:", true],
			["(pass) reads config.json:\n(fail) login", true],
		] as const) {
			const output = `${file}:\n${line}\ntest/other.test.ts:\n(fail) old`;
			expect(classifyRedRun({ output, passed: false }, [file]).ok).toBe(ok);
		}
	});

	test("REQ-1 RED ignores lines that name a passing test without a failure", () => {
		for (const [file, line] of [
			["tests/test_new.py", "tests/test_new.py ..s   [ 50%]"],
			["test/new.test.ts", "stdout | test/new.test.ts > REQ-1 adds"],
			["tests/test_new.py", "SKIPPED [1] tests/test_new.py:3: later"],
			["test/new.test.js", "# Subtest: test/new.test.js"],
			["test/new.test.js", "    at Object.log (test/new.test.js:2:11)"],
			["test/new.test.js", "a test: PASS test/new.test.js"],
		] as const)
			expect(
				classifyRedRun({ output: `${line}\nFAIL old`, passed: false }, [file]),
			).toMatchObject({ ok: false });
	});

	test("B6 REQ-1: RED matches whole test paths and stems", () => {
		for (const name of [
			"tests/auth.test.tsx",
			"auth.test.ts.bak",
			"auth.test-extra",
			"other-tests/auth.test.ts",
		])
			expect(
				classifyRedRun({ output: `FAIL ${name}`, passed: false }, [
					"tests/auth.test.ts",
				]),
			).toMatchObject({ ok: false });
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
		// The same file name in another folder is not the new test.
		expect(
			classifyRedRun(
				{ output: "FAIL packages/api/login.test.ts", passed: false },
				["packages/web/login.test.ts"],
			),
		).toEqual({
			ok: false,
			reason: expect.stringContaining("does not name the new tests"),
		});
		for (const output of [
			"FAIL packages/web/login.test.ts",
			"FAIL ./web/login.test.ts > logs in",
			"FAIL C:\\work\\app\\packages\\web\\login.test.ts",
			"(fail) login.test > logs in",
		])
			expect(
				classifyRedRun({ output, passed: false }, [
					"packages/web/login.test.ts",
				]),
			).toEqual({ ok: true });
		// A line reporting the new test as passing does not make it red.
		expect(
			classifyRedRun(
				{
					output:
						"test/old.test.ts:\n(fail) legacy\n\ntest/new.test.ts:\n(pass) REQ-1 login\n\n 1 pass\n 1 fail",
					passed: false,
				},
				["test/new.test.ts"],
			),
		).toMatchObject({ ok: false });
		expect(
			classifyRedRun(
				{ output: "PASS new.test.ts\nFAIL old.test.ts", passed: false },
				["test/new.test.ts"],
			),
		).toEqual({
			ok: false,
			reason: expect.stringContaining("does not name the new tests"),
		});
		expect(
			classifyRedRun({
				output: 'error: Expected ")" but found "}"',
				passed: false,
			}),
		).toEqual({
			ok: false,
			reason: expect.stringContaining("syntax error"),
		});
		// Assertion text and test names that mention a syntax error are red.
		for (const output of [
			'expect(received).toBe(expected)\nExpected "a" but found "b"',
			"(fail) REQ-2 rejects SyntaxError input",
			"(fail) REQ-3 reports Unexpected token in config",
		])
			expect(classifyRedRun({ output, passed: false })).toEqual({ ok: true });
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
		mkdirSync(fileB);
		expect(verifyLockedTestHashes(root, locked)).toEqual([
			"test/a.test.ts",
			"test/b.test.ts",
		]);
	});

	test("REQ-1 a line-ending rewrite by Git does not break a test lock", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		const path = "test/a.test.ts";
		const file = join(root, path);
		for (const [locked, checkedOut, changed] of [
			["one\ntwo\n", "one\r\ntwo\r\n", false],
			["one\r\ntwo\r\n", "one\ntwo\n", false],
			["one\ntwo\n", "one\r\nTWO\r\n", true],
			["\0one\n", "\0one\r\n", true],
		] as const) {
			writeFileSync(file, locked);
			const locks = { [path]: hashFile(file) };
			writeFileSync(file, checkedOut);
			const expected = changed ? [path] : [];
			expect(verifyLockedTestHashes(root, locks)).toEqual(expected);
			expect(
				findChangedTestFiles(
					root,
					locks,
					defaultTestGlobs,
					defaultIgnoreGlobs,
				).map((entry) => entry.path),
			).toEqual(expected);
		}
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

	test("closing the lock gate relocks the active and parked tasks' tests", () => {
		mkdirSync(join(root, "test"), { recursive: true });
		mkdirSync(join(root, ".trume"), { recursive: true });
		const file = join(root, "test", "a.test.ts");
		writeFileSync(file, "original\n");
		const task = {
			id: "F001-T01",
			phase: "code",
			reqs: [],
			baseTestSnapshots: {},
			lockedTests: { "test/a.test.ts": hashFile(file) },
		};
		writeFileSync(
			stateFilePath(root),
			`${JSON.stringify({
				attempts: {},
				task,
				feature: {
					id: "F001",
					name: "Locks",
					route: "feature",
					phase: "implement",
					tasks: [
						{
							id: "T02",
							title: "parked",
							reqs: [],
							files: [],
							depends: [],
							done: false,
							blockedTask: { ...task, id: "F001-T02", phase: "blocked" },
						},
					],
				},
			})}\n`,
		);
		setOverride(root, "lock", { ms: 60_000 }, "cli");
		writeFileSync(file, "edited while open\n");
		expect(clearOverride(root, "lock", "cli")).toBe(true);
		const state = readState(stateFilePath(root));
		expect(state.task?.lockedTests["test/a.test.ts"]).toBe(hashFile(file));
		expect(
			state.feature?.tasks?.[0]?.blockedTask?.lockedTests["test/a.test.ts"],
		).toBe(hashFile(file));
	});

	test("starts a task in test phase and reopens locked tests with audit log", async () => {
		expect(() => reopenTest(root, " ")).toThrow("reason");
		expect(() => reopenTest(root, "adjust requirement")).toThrow(
			"No task is active",
		);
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
					baseCommits: { default: "a".repeat(40) },
					lockedTests: {
						"test/base.test.ts": hashFile(join(root, "test", "base.test.ts")),
					},
					reviewStatus: "approved",
				},
			})}\n`,
		);

		writeFileSync(advice, "old\n");
		const locked = readState(statePath);
		expect(() => startTask(root, { id: "T02" })).toThrow(
			"Task T01 is still at step CODE",
		);
		expect(readState(statePath)).toEqual(locked);
		expect(readFileSync(advice, "utf8")).toBe("old\n");
		expect(
			await runCli(root, [
				"task",
				"reopen-test",
				"--reason=the test has the wrong boundary",
			]),
		).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("Current step: test"),
		});
		const reopened = readState(statePath).task;
		if (!reopened) throw new Error("Expected the reopened task");
		expect(existsSync(advice)).toBe(false);
		expect(reopened.phase).toBe("test");
		expect(reopened.baseCommits).toEqual({ default: "a".repeat(40) });
		expect(reopened.lockedTests).toEqual({});
		expect(reopened.reopenLog).toEqual([
			{ at: expect.any(String), reason: "the test has the wrong boundary" },
		]);
		const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
		expect(audit).toContain("reopen-test");
		expect(audit).toContain("the test has the wrong boundary");
	});

	test("does not reopen the tests of a finished task", () => {
		const started = startTask(root, { id: "T01" });
		const statePath = stateFilePath(root);
		writeFileSync(
			statePath,
			`${JSON.stringify({
				...readState(statePath),
				task: { ...started, phase: "done", reviewStatus: "approved" },
			})}\n`,
		);
		expect(() => reopenTest(root, "reason")).toThrow("is done");
		expect(readState(statePath).task?.phase).toBe("done");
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
		expect(testLine).toContain("planned Edge case");
		expect(testLine).not.toMatch(/^\s*[[{]/);

		const codeTask = {
			...testTask,
			phase: "code" as const,
			lockedTests: { "test/a.test.ts": "a".repeat(64) },
		};
		const codeLine = taskContextLine(codeTask);
		expect(codeLine).toContain("CODE");
		expect(codeLine).toContain("implementer");
		expect(codeLine).toContain("test/a.test.ts");
		expect(codeLine).not.toMatch(/^\s*[[{]/);
		expect(formatTaskStatus(codeTask)).toContain("test/a.test.ts");

		const refactor = { ...codeTask, phase: "refactor" as const };
		expect(taskContextLine(refactor)).toContain(
			"Call subagent code-simplifier",
		);
		expect(taskContextLine({ ...refactor, refactorFinished: true })).toContain(
			"Stop to verify",
		);

		const failedTask = {
			...codeTask,
			reviewStatus: "failed" as const,
			reviewAttempts: 1,
			lastReviewFile: ".trume/reviews/T01/review-1.md",
		};
		const failedCodeLine = taskContextLine(failedTask);
		const status = formatTaskStatus(failedTask);
		expect(status).toContain("Review: failed (attempt 1)");
		expect(status).toContain(
			"Latest review record: .trume/reviews/T01/review-1.md",
		);
		expect(failedCodeLine).toContain("implementer");
		expect(failedCodeLine).toContain(".trume/reviews/T01/review-1.md");
		expect(failedCodeLine).not.toMatch(/^\s*[[{]/);

		const reviewLine = taskContextLine({
			...codeTask,
			phase: "review" as const,
			reviewStatus: "pending" as const,
		});
		expect(reviewLine).toContain("REVIEW");
		expect(reviewLine).toContain("reviewer");
		expect(reviewLine).not.toMatch(/^\s*[[{]/);

		expect(taskContextLine({ ...codeTask, phase: "done" })).toBeUndefined();
		expect(taskContextLine({ ...codeTask, phase: "blocked" })).toBeUndefined();
	});

	test("snapshots files inside an untracked child repo even with invalid project YAML", () => {
		commitAll(root);
		const nested = join(root, "nested");
		mkdirSync(nested);
		const file = join(nested, "notes.txt");
		writeFileSync(file, "A tracked note\n");
		commitAll(nested);
		writeFileSync(join(root, "trume", "project.yaml"), "repos: invalid\n");
		expect(snapshotFiles(root, (file) => file.endsWith(".txt"))).toEqual({
			"nested/notes.txt": hashFile(file),
		});
	});

	test("an open TEST task is replaced only when the caller allows it", () => {
		const started = startTask(root, { id: "T01" });
		const state = readState(stateFilePath(root));
		const next = { ...started, id: "T02" };
		expect(() => openTask(root, state, next, false)).toThrow(
			"Task T01 is still at step TEST",
		);
		expect(state.task?.id).toBe("T01");
		openTask(root, state, next);
		expect(state.task?.id).toBe("T02");
	});

	test("reads an empty legacy {} state.json as default attempts map", () => {
		const path = stateFilePath(root);
		mkdirSync(join(root, ".trume"), { recursive: true });
		writeFileSync(path, "{}\n");
		expect(readState(path)).toEqual({ attempts: {} });
	});
});

test.if(process.platform !== "win32")(
	"a new dangling symlink is recorded by its target",
	() => {
		const dir = mkdtempSync(join(tmpdir(), "trume-link-"));
		try {
			mkdirSync(join(dir, "trume"));
			writeFileSync(join(dir, "trume", "project.yaml"), "mode: idea");
			commitAll(dir);
			symlinkSync("missing.js", join(dir, "link.js"));
			expect(changedFiles(dir)?.["link.js"]).toBe("link:missing.js");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

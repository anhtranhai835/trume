import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookEvent } from "../src/core/event.ts";
import { taskEscalation } from "../src/core/layout.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import {
	removeSimplification,
	revertSimplification,
	saveSimplification,
} from "../src/core/simplify.ts";
import { readState, updateState, withTask } from "../src/core/state.ts";
import { hashFile, startTask } from "../src/core/task.ts";
import {
	recordSessionBaseline,
	trimFailureLog,
	verifyStop,
	writeReviewDiff,
} from "../src/core/verify.ts";
import { commitAll } from "./fixtures/git.ts";

describe("trimFailureLog", () => {
	const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);

	test("strips ANSI and keeps up to 40 lines starting at the first failure", () => {
		const output = [
			"pass",
			"\u001b[31m✗ first\u001b[0m",
			"failure two",
			...lines,
		].join("\r\n");
		expect(trimFailureLog(output).split("\n")).toEqual([
			"✗ first",
			"failure two",
			...lines.slice(0, 38),
		]);
	});

	test("keeps the last 40 lines when no failure marker matches", () => {
		expect(trimFailureLog(lines.join("\n"))).toBe(lines.slice(-40).join("\n"));
	});

	test("caps line length and supplies a message for blank output", () => {
		expect(trimFailureLog(`ERROR ${"a".repeat(500)}`)).toHaveLength(300);
		expect(trimFailureLog(" \u001b[31m\r\n")).toBe("(no output)");
	});
});

describe("verifyStop", () => {
	let temp: string;
	let root: string;
	let config: string;
	let state: string;
	let escalation: string;
	let advice: string;
	let event: Extract<HookEvent, { kind: "stop" }>;

	beforeEach(() => {
		temp = mkdtempSync(join(tmpdir(), "trume-verify-"));
		root = join(temp, "project");
		mkdirSync(join(root, "trume"), { recursive: true });
		config = join(root, "trume", "project.yaml");
		state = join(root, ".trume", "state.json");
		escalation = join(root, ".trume", "escalation.md");
		advice = join(root, ".trume", "advice.md");
		event = {
			cli: "claude",
			sessionId: "session-a",
			cwd: root,
			kind: "stop",
			stopHookActive: false,
		};
	});

	function removeTempDir(dir: string) {
		if (!existsSync(dir)) return;
		const stack = [dir];
		while (stack.length > 0) {
			const current = stack.pop();
			if (!current) continue;
			try {
				chmodSync(current, 0o777);
			} catch {}
			try {
				for (const entry of readdirSync(current, { withFileTypes: true })) {
					const full = join(current, entry.name);
					if (entry.isDirectory()) {
						stack.push(full);
					} else {
						try {
							chmodSync(full, 0o666);
						} catch {}
					}
				}
			} catch {}
		}
		const delay = new Int32Array(new SharedArrayBuffer(4));
		for (let attempt = 0; attempt < 25; attempt++) {
			try {
				rmSync(dir, { recursive: true, force: true });
				return;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (
					attempt === 24 ||
					(code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")
				) {
					throw error;
				}
				Atomics.wait(delay, 0, 0, 100);
			}
		}
	}

	afterEach(() => {
		removeTempDir(temp);
	});

	function runGit(...args: string[]) {
		execFileSync("git", args, { cwd: root, stdio: "pipe" });
	}

	function initGit() {
		runGit("init", "--quiet");
		runGit("add", ".");
		runGit(
			"-c",
			"user.name=trume test",
			"-c",
			"user.email=test@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"fixture",
		);
	}

	test("counts failures per session, escalates on 3, and resumes after removal", async () => {
		const command =
			"node -e \"console.error('ERROR test failed'); process.exit(1)\"";
		writeFileSync(config, `commands:\n  test: ${command}\n`);
		initGit();
		const first = await verifyStop(event, root);
		expect(first).toMatchObject({
			type: "continue",
			reason: `trume: VERIFY — tests do not pass yet (attempt 1/3): ${command}\nNext: Find and fix the cause in the output below, then rerun the tests.\nERROR test failed`,
		});
		if (first.type === "continue")
			expect(first.reason).not.toContain("debugger");
		const active = { ...event, stopHookActive: true };
		expect(
			await verifyStop({ ...active, sessionId: "session-b" }, root),
		).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("attempt 1/3"),
		});
		expect(await verifyStop(active, root)).toMatchObject({
			type: "continue",
			reason: expect.stringMatching(
				/attempt 2\/3[\s\S]*debugger[\s\S]*\.trume\/advice\.md/,
			),
		});
		expect(await verifyStop(active, root)).toEqual({ type: "allow" });
		const report = readFileSync(escalation, "utf8");
		expect(report).toContain(command);
		expect(report).toContain("ERROR test failed");
		expect(report.match(/^\d\. \d{4}-\d{2}-\d{2}T.*Z$/gm)).toHaveLength(3);
		expect(report).toContain("delete this file to continue");
		expect(await verifyStop(active, root)).toEqual({ type: "allow" });
		rmSync(escalation);
		expect(await verifyStop(active, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("attempt 1/3"),
		});
	}, 15_000);

	test("omits the second red reminder when debugger is disabled", async () => {
		writeFileSync(
			config,
			'debugger: false\ncommands:\n  test: node -e "process.exit(1)"\n',
		);
		await verifyStop(event, root);
		const second = await verifyStop(event, root);
		const reason = second.type === "continue" ? second.reason : "";
		expect(reason).toContain("attempt 2/3");
		expect(reason).toContain("trume:debug");
		expect(reason).not.toContain("debugger");
	});

	test("removes advice after a passing test run without a task", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		mkdirSync(join(root, ".trume"));
		writeFileSync(advice, "old advice\n");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(existsSync(advice)).toBe(false);
	});

	test.each([false, true])(
		"adds a debugger hint on the second unsuccessful TEST stop only if the run was red (red: %s)",
		async (red) => {
			writeFileSync(config, "commands:\n  test: node bad.test.cjs\n");
			startTask(root, { id: "T01", reqs: ["REQ-1"] });
			writeFileSync(
				join(root, "bad.test.cjs"),
				red ? "// REQ-1\nfunction broken( {\n" : "// REQ-1\nprocess.exit(0);\n",
			);
			await verifyStop(event, root);
			const second = await verifyStop(event, root);
			const reason = second.type === "continue" ? second.reason : "";
			expect(reason).toContain("attempt 2/3");
			expect(reason.includes("debugger")).toBe(red);
		},
	);

	test("skips the tests for a session that changed nothing since it started", async () => {
		writeFileSync(config, "commands:\n  test: node record.cjs\n");
		writeFileSync(
			join(root, "record.cjs"),
			'require("node:fs").appendFileSync("../marker.txt", "x"); process.exit(1);',
		);
		initGit();
		const marker = join(temp, "marker.txt");
		const start = {
			cli: "claude",
			sessionId: "session-a",
			cwd: root,
			kind: "session-start",
			source: "startup",
		} as const;
		recordSessionBaseline(start, root);
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(existsSync(marker)).toBe(false);

		// Resume/compaction keeps the first baseline, so later edits still count.
		writeFileSync(join(root, "edited.txt"), "x");
		recordSessionBaseline({ ...start, source: "compact" }, root);
		expect((await verifyStop(event, root)).type).toBe("continue");
		expect(readFileSync(marker, "utf8")).toBe("x");

		// A session without a baseline (hook missed) still verifies.
		expect(
			(await verifyStop({ ...event, sessionId: "session-c" }, root)).type,
		).toBe("continue");
	});

	test("caches the fingerprint after the test and reruns for tracked and untracked changes", async () => {
		writeFileSync(config, "commands:\n  test: node record.cjs\n");
		writeFileSync(join(root, "tracked.txt"), "first");
		writeFileSync(
			join(root, "record.cjs"),
			[
				'const fs = require("node:fs");',
				'fs.appendFileSync("../marker.txt", "x");',
				'fs.writeFileSync("generated output.txt", "generated");',
			].join("\n"),
		);
		initGit();
		const marker = join(temp, "marker.txt");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({
			lastPassFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
			attempts: {},
		});
		expect(readFileSync(join(root, ".trume", ".gitignore"), "utf8")).toBe(
			"*\n",
		);
		// The first run created the output file, so it ran again on the new files.
		writeFileSync(join(root, ".trume", "raw.jsonl"), "runtime noise");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readFileSync(marker, "utf8")).toBe("xx");
		writeFileSync(join(root, "generated output.txt"), "changed");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readFileSync(marker, "utf8")).toBe("xxxx");
		writeFileSync(join(root, "tracked.txt"), "second");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readFileSync(marker, "utf8")).toBe("xxxxx");
		runGit("update-index", "--assume-unchanged", "trume/project.yaml");
		writeFileSync(config, "commands:\n  test: node record.cjs changed\n");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readFileSync(marker, "utf8")).toBe("xxxxxx");
	}, 15_000);

	test("records no green run for files that keep changing while tests run", async () => {
		writeFileSync(config, "commands:\n  test: node edit.cjs\n");
		writeFileSync(join(root, "app.js"), "0");
		writeFileSync(
			join(root, "edit.cjs"),
			'const fs = require("node:fs"); fs.appendFileSync("app.js", "1");',
		);
		initGit();
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("kept changing"),
		});
		expect(existsSync(state)).toBe(false);
	});

	test("clears only the passing session's retry history", async () => {
		writeFileSync(config, "commands:\n  test: node runner.cjs\n");
		const runner = join(root, "runner.cjs");
		writeFileSync(runner, "process.exit(1);");
		initGit();
		expect((await verifyStop(event, root)).type).toBe("continue");
		const other = { ...event, sessionId: "__proto__" };
		expect((await verifyStop(other, root)).type).toBe("continue");
		writeFileSync(runner, "process.exit(0);");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		writeFileSync(runner, "process.exit(1);");
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("attempt 1/3"),
		});
		expect(await verifyStop(other, root)).toMatchObject({
			reason: expect.stringContaining("trume:debug"),
		});
	}, 15_000);

	test("reruns when Git cannot provide a fingerprint", async () => {
		writeFileSync(config, "commands:\n  test: node record.cjs\n");
		writeFileSync(
			join(root, "record.cjs"),
			'require("node:fs").appendFileSync("../marker.txt", "x");',
		);
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readFileSync(join(temp, "marker.txt"), "utf8")).toBe("xx");
		expect(
			JSON.parse(readFileSync(state, "utf8")).lastPassFingerprint,
		).toBeUndefined();
	});

	test("counts a timeout as unverified", async () => {
		writeFileSync(
			config,
			'commands:\n  test: node -e "setTimeout(() => {}, 1500)"\n  timeout: 1\n',
		);
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("could not verify (timed out after 1s)"),
		});
	});

	test("leaves state untouched without a test command", async () => {
		writeFileSync(config, "commands:\n  timeout: 10\n");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(existsSync(state)).toBe(false);
	});

	test.each([
		"{",
		'{"attempts":{"session-a":1}}',
		'{"attempts":{"__proto__":1}}',
	])("fails closed when state is corrupt: %s", async (data) => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		mkdirSync(join(root, ".trume"));
		writeFileSync(state, data);
		await expect(verifyStop(event, root)).rejects.toThrow(".trume/state.json");
		expect(readFileSync(state, "utf8")).toBe(data);
	});

	test("a done task's locks end when Stop closes its plan task", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		mkdirSync(join(root, ".trume"), { recursive: true });
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		const file = join(root, "test", "a.test.cjs");
		writeFileSync(file, "// v1\n");
		const seed = (planDone: boolean) =>
			writeFileSync(
				state,
				JSON.stringify({
					attempts: {},
					feature: {
						id: "F001",
						name: "Demo",
						route: "feature",
						phase: planDone ? "closed" : "implement",
						tasks: [
							{
								id: "T01",
								title: "T01",
								reqs: [],
								files: [],
								depends: [],
								done: planDone,
							},
						],
					},
					task: {
						id: "F001-T01",
						phase: "done",
						reqs: [],
						baseTestSnapshots: {},
						lockedTests: { "test/a.test.cjs": hashFile(file) },
					},
				}),
			);
		seed(false);
		writeFileSync(file, "// v2\n");
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("changed without permission"),
		});
		writeFileSync(file, "// v1\n");
		seed(true);
		writeFileSync(file, "// v2\n");
		const decision = await verifyStop(event, root);
		expect(decision.type === "continue" ? decision.reason : "").not.toContain(
			"changed without permission",
		);
	});

	test("the CODE step also locks tests written before the task", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(
			config,
			"execution: multi\nsimplify: false\ncommands:\n  test: node test/new.test.cjs\n",
		);
		const oldTest = join(root, "test", "old.test.cjs");
		writeFileSync(oldTest, "// REQ-0\nprocess.exit(0);\n");
		startTask(root, { id: "T02", reqs: ["REQ-1"] });
		writeFileSync(
			join(root, "test", "new.test.cjs"),
			'// REQ-1\nrequire("../src/missing.cjs");\n',
		);
		expect(await verifyStop(event, root)).toMatchObject({ type: "continue" });
		const task = readState(state).task;
		expect(task?.phase).toBe("code");
		expect(task?.lockedTests).toMatchObject({
			"test/old.test.cjs": hashFile(oldTest),
		});
		writeFileSync(oldTest, "// REQ-0 weakened\nprocess.exit(0);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("changed without permission"),
		});
	});

	test("test phase requires a new/modified test mentioning REQ IDs and failing cleanly before locking and transitioning to code", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		// Test runner executes test/calc.test.cjs with node.
		writeFileSync(
			config,
			"execution: multi\nsimplify: false\ncommands:\n  test: node test/calc.test.cjs\n",
		);
		startTask(root, { id: "T01", reqs: ["REQ-1"] });

		// 1. No new test file yet -> continue (attempt 1/3)
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("no new or edited test file"),
		});
		expect(readState(state).task?.phase).toBe("test");

		// 2. Test file added without REQ-1 -> continue (attempt 2/3)
		const testFile = join(root, "test", "calc.test.cjs");
		writeFileSync(testFile, "process.exit(1);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("REQ-1"),
		});
		expect(readState(state).task?.phase).toBe("test");

		// 3. Reset attempts by starting fresh task; test passes already -> continue
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		writeFileSync(testFile, "// REQ-1\nprocess.exit(0);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("already pass"),
		});
		expect(readState(state).task?.phase).toBe("test");

		// 4. Syntax error in test file -> rejected as invalid RED
		writeFileSync(testFile, "// REQ-1\nfunction broken( {\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("syntax error"),
		});
		expect(readState(state).task?.phase).toBe("test");

		// 5. Valid RED (imports missing src/calc.cjs) -> locks hash, transitions to code, resets attempts
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		writeFileSync(
			testFile,
			'// REQ-1\nconst { add } = require("../src/calc.cjs");\nif (add(1, 2) !== 3) process.exit(1);\n',
		);
		const expectedHash = hashFile(testFile);
		const lockedDecision = await verifyStop(event, root);
		expect(lockedDecision).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("implementer"),
		});
		const afterLock = readState(state);
		expect(afterLock.task?.phase).toBe("code");
		expect(afterLock.task?.reviewStatus).toBe("pending");
		expect(afterLock.task?.lockedTests).toEqual({
			"test/calc.test.cjs": expectedHash,
		});
		expect(afterLock.attempts).toEqual({});

		// 6. Layer 2 tamper detection: modifying the locked test file out-of-band is blocked even if tests pass
		writeFileSync(testFile, "// REQ-1 cheated\nprocess.exit(0);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("changed without permission"),
		});
		expect(readState(state).task?.phase).toBe("code");

		// 7. Restore locked test & implement src/calc.cjs WITHOUT implementer SubagentStop -> fail-closed
		writeFileSync(
			testFile,
			'// REQ-1\nconst { add } = require("../src/calc.cjs");\nif (add(1, 2) !== 3) process.exit(1);\n',
		);
		writeFileSync(
			join(root, "src", "calc.cjs"),
			"exports.add = (a, b) => a + b;\n",
		);
		const withoutImplementer = await verifyStop(event, root);
		const implementerReason =
			withoutImplementer.type === "continue" ? withoutImplementer.reason : "";
		expect(implementerReason).toMatch(/attempt 2\/3.*implementer/);
		expect(implementerReason).not.toContain("debugger");
		expect(readState(state).task?.phase).toBe("code");

		// 8. Record valid implementer SubagentStop -> verifyStop passes tests and drives to review
		const implTranscript = join(root, "impl.jsonl");
		writeFileSync(
			implTranscript,
			'{"type":"assistant","message":{"role":"assistant","model":"claude-haiku-5-5","content":[]}}\n',
		);
		handleSubagentStop(
			{
				cli: "claude",
				sessionId: "session-a",
				cwd: root,
				kind: "subagent-stop",
				agentId: "impl-1",
				agentType: "implementer",
				agentTranscriptPath: implTranscript,
				stopHookActive: false,
			},
			root,
		);
		writeFileSync(advice, "old advice\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("reviewer"),
		});
		expect(existsSync(advice)).toBe(false);
		expect(readState(state).task?.phase).toBe("review");
		// The read-only reviewer gets the diff it cannot produce itself.
		expect(
			readFileSync(join(root, ".trume", "review-diff.patch"), "utf8"),
		).toContain("New files");

		// 9. Reviewer returns fail -> bounces to code & clears codeVerifiedBy
		const revTranscript = join(root, "rev.jsonl");
		writeFileSync(
			revTranscript,
			'{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-5-5","content":[]}}\n',
		);
		handleSubagentStop(
			{
				cli: "claude",
				sessionId: "session-a",
				cwd: root,
				kind: "subagent-stop",
				agentId: "rev-1",
				agentType: "reviewer",
				agentTranscriptPath: revTranscript,
				lastMessage: "## Issues\nNeeds cleanup.\n\nVERDICT: fail",
				stopHookActive: false,
			},
			root,
		);
		expect(readState(state).task?.phase).toBe("code");
		expect(readState(state).task?.codeVerifiedBy).toBeUndefined();

		// 10. Implementer fixes -> code -> review -> reviewer pass -> done -> Stop allows
		handleSubagentStop(
			{
				cli: "claude",
				sessionId: "session-a",
				cwd: root,
				kind: "subagent-stop",
				agentId: "impl-2",
				agentType: "implementer",
				agentTranscriptPath: implTranscript,
				stopHookActive: false,
			},
			root,
		);
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("reviewer"),
		});
		handleSubagentStop(
			{
				cli: "claude",
				sessionId: "session-a",
				cwd: root,
				kind: "subagent-stop",
				agentId: "rev-2",
				agentType: "reviewer",
				agentTranscriptPath: revTranscript,
				lastMessage: "## Summary\nClean.\n\nVERDICT: pass",
				stopHookActive: false,
			},
			root,
		);
		expect(readState(state).task?.phase).toBe("done");
		expect(readState(state).task?.reviewStatus).toBe("approved");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
	});

	test.each([
		["single", true, false],
		["single", true, true],
		["multi", true, true],
		["single", false, false],
	] as const)(
		"handles simplification with execution=%s, simplify=%s, failing suite=%s",
		async (execution, simplify, fails) => {
			writeFileSync(
				config,
				`execution: ${execution}\nsimplify: ${simplify}\ncommands:\n  test: node test/calc.test.cjs\n`,
			);
			mkdirSync(join(root, "src"));
			mkdirSync(join(root, "test"));
			const source = join(root, "src/calc.cjs");
			const unrelated = join(root, "src/unrelated.cjs");
			const testFile = join(root, "test/calc.test.cjs");
			const green = "module.exports = () => 1;\n";
			const refined = `module.exports = () => ${fails ? 0 : 1}; // refined\n`;
			writeFileSync(source, "module.exports = () => -1;\n");
			writeFileSync(unrelated, "// preexisting\n");
			startTask(root, { id: "T01", reqs: ["REQ-1"], files: ["src/calc.cjs"] });
			writeFileSync(
				testFile,
				"// REQ-1\nif (require('../src/calc.cjs')() !== 1) process.exit(1);\n",
			);
			const locked = hashFile(testFile);
			expect(await verifyStop(event, root)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("locked 1 test files"),
			});
			writeFileSync(source, green);
			writeFileSync(unrelated, "// unrelated work\n");
			const codexStop = { ...event, cli: "codex" as const };
			const stopAgent = (agentType: string, model: string) => ({
				...codexStop,
				kind: "subagent-stop" as const,
				agentId: agentType,
				agentType,
				model,
			});
			if (execution === "multi")
				handleSubagentStop(stopAgent("implementer", "gpt-6-luna"), root);
			expect(await verifyStop(codexStop, root)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining(simplify ? "SIMPLIFY" : "reviewer"),
			});
			if (simplify) {
				const task = readState(state).task;
				expect(task?.phase).toBe("simplify");
				expect(task?.simplifySnapshot).toEqual(["src/calc.cjs"]);
				writeFileSync(source, refined);
				if (execution === "multi") {
					const simplifier = stopAgent("simplifier", "gpt-6-luna");
					expect(await verifyStop(codexStop, root)).toMatchObject({
						type: "continue",
						reason: expect.stringContaining("subagent simplifier"),
					});
					handleSubagentStart({ ...simplifier, kind: "subagent-start" }, root);
					handleSubagentStop(simplifier, root);
				}
				expect(await verifyStop(codexStop, root)).toMatchObject({
					type: "continue",
					reason: expect.stringContaining(
						fails ? "restored the green CODE files" : "passes after SIMPLIFY",
					),
				});
				expect(
					existsSync(
						join(root, `.trume/simplify-${task?.simplifyBackup}.json`),
					),
				).toBe(false);
			}
			expect(readState(state).task?.phase).toBe("review");
			expect(readFileSync(source, "utf8")).toBe(
				simplify && !fails ? refined : green,
			);
			expect(readFileSync(unrelated, "utf8")).toBe("// unrelated work\n");
			expect(hashFile(testFile)).toBe(locked);
		},
	);

	test.each(["locked test", "changing artifact"] as const)(
		"a persistent SIMPLIFY %s problem blocks the task after three Stops",
		async (problem) => {
			writeFileSync(
				config,
				"execution: single\nsimplify: true\ncommands:\n  test: node test/calc.test.cjs\n",
			);
			mkdirSync(join(root, "src"));
			mkdirSync(join(root, "test"));
			const source = join(root, "src/calc.cjs");
			const testFile = join(root, "test/calc.test.cjs");
			const suite =
				"// REQ-1\nif (require('../src/calc.cjs')() !== 1) process.exit(1);\n" +
				"const fs = require('node:fs');\n" +
				"if (fs.existsSync('generate-report')) fs.appendFileSync('report.json', 'x');\n";
			commitAll(root);
			writeFileSync(source, "module.exports = () => -1;\n");
			startTask(root, { id: "T01", reqs: ["REQ-1"], files: ["src/calc.cjs"] });
			writeFileSync(testFile, suite);
			await verifyStop(event, root);
			writeFileSync(source, "module.exports = () => 1;\n");
			await verifyStop(event, root);
			expect(readState(state).task?.phase).toBe("simplify");
			const flag = join(root, "generate-report");
			if (problem === "locked test")
				writeFileSync(testFile, `${suite}// edited\n`);
			else writeFileSync(flag, "");
			for (const attempt of [1, 2])
				expect(
					await verifyStop({ ...event, stopHookActive: attempt > 1 }, root),
				).toMatchObject({
					type: "continue",
					reason: expect.stringContaining(`attempt ${attempt}/3`),
				});
			expect(
				await verifyStop({ ...event, stopHookActive: true }, root),
			).toEqual({ type: "allow" });
			expect(readState(state).task).toMatchObject({
				phase: "blocked",
				blockedFrom: "simplify",
			});
			const escalation = join(root, taskEscalation(undefined, "T01"));
			expect(readFileSync(escalation, "utf8")).toContain("stuck in SIMPLIFY");
			expect(await verifyStop(event, root)).toEqual({ type: "allow" });
			// The user restores the test and deletes escalation.md: SIMPLIFY resumes.
			writeFileSync(testFile, suite);
			if (problem === "changing artifact") rmSync(flag);
			rmSync(escalation);
			await verifyStop(event, root);
			expect(readState(state).task?.phase).toBe("review");
		},
	);

	test("a task that failed one review resumes CODE when its escalation is deleted", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(1)"\n');
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		updateState(state, (current) => {
			if (current.task)
				current.task = withTask(current.task, {
					phase: "blocked",
					blockedFrom: "code",
					reviewStatus: "failed",
					reviewAttempts: 1,
				});
		});
		await verifyStop(event, root);
		expect(readState(state).task?.phase).toBe("code");
	});

	test("restores only the saved green product bytes", () => {
		mkdirSync(join(root, ".trume"));
		const source = join(root, "calc.cjs");
		const unrelated = join(root, "other.cjs");
		writeFileSync(source, "green\r\n");
		writeFileSync(unrelated, "before\n");
		const id = saveSimplification(root, ["calc.cjs"]);
		writeFileSync(source, "red\n");
		writeFileSync(unrelated, "other change\n");
		revertSimplification(root, id, ["calc.cjs"]);
		removeSimplification(root, id);
		expect(readFileSync(source, "utf8")).toBe("green\r\n");
		expect(readFileSync(unrelated, "utf8")).toBe("other change\n");
		expect(readdirSync(join(root, ".trume"))).toEqual([]);
	});

	test("the review diff keeps changes committed during CODE", () => {
		writeFileSync(config, "commands:\n  test: bun test\n");
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
				{ cwd: root, stdio: "pipe" },
			);
		git("init", "-q");
		git("add", "-A");
		git("commit", "-qm", "seed");
		const task = startTask(root, { id: "T01", reqs: [] });
		writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
		git("commit", "-qam", "code");
		writeReviewDiff(root, task);
		expect(
			readFileSync(join(root, ".trume", "review-diff.patch"), "utf8"),
		).toContain("+export const a = 2;");
	});

	test("restores a file whose folder SIMPLIFY removed", () => {
		mkdirSync(join(root, ".trume"));
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "sub", "helper.cjs"), "green\n");
		const id = saveSimplification(root, ["sub/helper.cjs"]);
		rmSync(join(root, "sub"), { recursive: true });
		revertSimplification(root, id, ["sub/helper.cjs"]);
		expect(readFileSync(join(root, "sub", "helper.cjs"), "utf8")).toBe(
			"green\n",
		);
	});

	test("marks active task as blocked and writes escalation after 3 failed Stop checks", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		startTask(root, { id: "T02", reqs: ["REQ-2"] });

		expect((await verifyStop(event, root)).type).toBe("continue");
		expect((await verifyStop(event, root)).type).toBe("continue");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(existsSync(escalation)).toBe(true);
		expect(readState(state).task?.phase).toBe("blocked");
		expect(readState(state).attempts).toEqual({});
		const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(audit.map((row) => row.action)).toEqual([
			"verify-retry",
			"verify-retry",
			"escalation",
		]);
		for (const row of audit) {
			expect(row).toMatchObject({
				skill: "tdd",
				sessionId: event.sessionId,
				targets: [],
			});
		}
	});

	test("code phase requires commands.test instead of silently allowing", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		const testFile = join(root, "test", "calc.test.cjs");
		writeFileSync(config, "commands:\n  timeout: 10\n");
		writeFileSync(testFile, "// REQ-1\nprocess.exit(1);\n");
		startTask(root, { id: "T03", reqs: ["REQ-1"] });
		const current = readState(state);
		writeFileSync(
			state,
			`${JSON.stringify({
				...current,
				task: {
					...current.task,
					phase: "code",
					lockedTests: { "test/calc.test.cjs": hashFile(testFile) },
					reviewStatus: "pending",
					codeVerifiedBy: {
						agentId: "impl-1",
						agentType: "implementer",
						model: "claude-haiku-5-5",
						at: new Date().toISOString(),
					},
				},
			})}\n`,
		);

		const decision = await verifyStop(event, root);
		expect(decision).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("commands.test"),
		});
		expect(readState(state).task?.phase).toBe("code");
	});

	test("code phase failing 3 times writes CODE escalation with task ID and blocks task", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		const testFile = join(root, "test", "calc.test.cjs");
		writeFileSync(
			config,
			"execution: multi\ncommands:\n  test: node test/calc.test.cjs\n",
		);
		writeFileSync(testFile, "// REQ-1\nprocess.exit(1);\n");
		startTask(root, { id: "T04", reqs: ["REQ-1"] });
		const current = readState(state);
		const verifiedImpl = {
			agentId: "impl-1",
			agentType: "implementer",
			model: "claude-haiku-5-5",
			at: new Date().toISOString(),
		};
		writeFileSync(
			state,
			`${JSON.stringify({
				...current,
				task: {
					...current.task,
					phase: "code",
					lockedTests: { "test/calc.test.cjs": hashFile(testFile) },
					reviewStatus: "pending",
					codeVerifiedBy: verifiedImpl,
				},
			})}\n`,
		);

		const first = await verifyStop(event, root);
		expect(first.type).toBe("continue");
		if (first.type === "continue")
			expect(first.reason).not.toContain("debugger");
		expect(readState(state).task?.codeVerifiedBy).toBeUndefined();
		for (const attempt of [2, 3]) {
			const next = readState(state);
			writeFileSync(
				state,
				`${JSON.stringify({
					...next,
					task: { ...next.task, codeVerifiedBy: verifiedImpl },
				})}\n`,
			);
			const decision = await verifyStop(event, root);
			expect(decision.type).toBe(attempt === 3 ? "allow" : "continue");
			if (decision.type === "continue") {
				expect(decision.reason).toContain(
					"subagent debugger (model sonnet, read-only, fresh context",
				);
				expect(decision.reason).toContain(".trume/advice.md");
				expect(decision.reason).toContain(
					"pass the diagnosis to the implementer",
				);
			}
		}
		const report = readFileSync(escalation, "utf8");
		expect(report).toContain("T04");
		expect(report).toContain("CODE");
		expect(readState(state).task?.phase).toBe("blocked");
		expect(readState(state).task?.blockedFrom).toBe("code");

		// Still blocked while escalation.md exists.
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readState(state).task?.phase).toBe("blocked");

		// Deleting escalation.md resumes CODE with fresh counters.
		rmSync(escalation);
		const resumed = await verifyStop(event, root);
		expect(resumed.type).toBe("continue");
		if (resumed.type === "continue") {
			expect(resumed.reason).toContain("attempt 1/3");
			expect(resumed.reason).toContain("implementer");
		}
		const task = readState(state).task;
		expect(task?.phase).toBe("code");
		expect(task?.blockedFrom).toBeUndefined();
	});

	test("review phase Stop without valid reviewer fails closed and escalates on 3", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		const testFile = join(root, "test", "calc.test.cjs");
		writeFileSync(config, "commands:\n  test: node test/calc.test.cjs\n");
		writeFileSync(testFile, "// REQ-1\nprocess.exit(0);\n");
		startTask(root, { id: "T05", reqs: ["REQ-1"] });
		const current = readState(state);
		writeFileSync(
			state,
			`${JSON.stringify({
				...current,
				task: {
					...current.task,
					phase: "review",
					lockedTests: { "test/calc.test.cjs": hashFile(testFile) },
					reviewStatus: "pending",
					reviewRejectedReason: "Subagent runs model haiku, not sonnet",
				},
			})}\n`,
		);

		const d1 = await verifyStop(event, root);
		expect(d1.type).toBe("continue");
		if (d1.type === "continue") {
			expect(d1.reason).toContain("reviewer");
			expect(d1.reason).toContain("haiku");
		}
		expect((await verifyStop(event, root)).type).toBe("continue");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		const report = readFileSync(escalation, "utf8");
		expect(report).toContain("T05");
		expect(report).toContain("REVIEW");
		expect(readState(state).task?.phase).toBe("blocked");
	});

	test("grants one allow grace turn without counting an attempt when activeSubagent is running in code or review phase", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		const testFile = join(root, "test", "calc.test.cjs");
		writeFileSync(
			config,
			"execution: multi\ncommands:\n  test: node test/calc.test.cjs\n",
		);
		writeFileSync(testFile, "// REQ-1\nprocess.exit(0);\n");
		startTask(root, { id: "T06", reqs: ["REQ-1"] });

		const seedActive = (
			phase: "code" | "review",
			role: "implementer" | "reviewer",
		) => {
			const current = readState(state);
			writeFileSync(
				state,
				`${JSON.stringify({
					...current,
					attempts: {},
					task: {
						...current.task,
						phase,
						lockedTests: { "test/calc.test.cjs": hashFile(testFile) },
						reviewStatus: "pending",
						activeSubagent: {
							agentId: `${role}-bg`,
							agentType: `trume-${role}`,
							role,
							startedAt: new Date().toISOString(),
							waited: false,
						},
					},
				})}\n`,
			);
		};

		// Code phase with active implementer -> first Stop allows once (waited=true, 0 attempts), second Stop clears & counts 1/3
		seedActive("code", "implementer");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		let nextState = readState(state);
		expect(nextState.task?.activeSubagent?.waited).toBe(true);
		expect(nextState.attempts[event.sessionId]).toBeUndefined();

		const secondCode = await verifyStop(event, root);
		expect(secondCode.type).toBe("continue");
		nextState = readState(state);
		expect(nextState.task?.activeSubagent).toBeUndefined();
		expect(nextState.attempts[event.sessionId]).toHaveLength(1);

		// Review phase with active reviewer -> first Stop allows once (waited=true, 0 attempts), second Stop clears & counts 1/3
		seedActive("review", "reviewer");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		nextState = readState(state);
		expect(nextState.task?.activeSubagent?.waited).toBe(true);
		expect(nextState.attempts[event.sessionId]).toBeUndefined();

		const secondReview = await verifyStop(event, root);
		expect(secondReview.type).toBe("continue");
		nextState = readState(state);
		expect(nextState.task?.activeSubagent).toBeUndefined();
		expect(nextState.attempts[event.sessionId]).toHaveLength(1);
	});

	test("warns once Code is green about files changed outside the task's Files", async () => {
		writeFileSync(
			config,
			'simplify: false\ncommands:\n  test: node -e "process.exit(0)"\n',
		);
		mkdirSync(join(root, "src"));
		for (const name of ["a.ts", "b.ts", "c.ts"]) {
			writeFileSync(join(root, "src", name), "export {};\n");
		}
		initGit();
		// Dirty before the task starts and left alone: not this task's change.
		writeFileSync(join(root, "src", "draft.ts"), "export {};\n");
		startTask(root, { id: "F001-T01", reqs: ["REQ-1"], files: ["src/a.ts"] });
		writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
		writeFileSync(join(root, "src", "b.ts"), "export const b = 1;\n");
		rmSync(join(root, "src", "c.ts"));
		writeFileSync(join(root, "src", "a.test.ts"), "// REQ-1\n");
		writeFileSync(join(root, "trume", "notes.md"), "x\n");
		const raw = JSON.parse(readFileSync(state, "utf8"));
		raw.task.phase = "code";
		raw.task.codeVerifiedBy = {
			agentId: "impl-1",
			agentType: "implementer",
			model: "claude-haiku-5-5",
			at: new Date().toISOString(),
		};
		writeFileSync(state, JSON.stringify(raw));

		const decision = await verifyStop(event, root);
		const reason = decision.type === "continue" ? decision.reason : "";
		expect(reason).toContain("reviewer");
		expect(reason).toContain(
			"outside the Files of task F001-T01 were changed: src/b.ts, src/c.ts",
		);
		expect(reason).not.toMatch(/draft\.ts|notes\.md|a\.test\.ts|src\/a\.ts/);
		const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
		expect(audit).toContain('"action":"scope-warning"');
		expect(readState(state).task?.phase).toBe("review");
	});
});

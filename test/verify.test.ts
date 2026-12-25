import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	closeWork,
	startBacklogFeature,
	startFix,
} from "../src/core/feature.ts";
import { inputBacklog } from "../src/core/inputs.ts";
import { stagePath } from "../src/core/layout.ts";
import { defaultTestGlobs, readProjectConfig } from "../src/core/project.ts";
import { resume } from "../src/core/project-commands.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import * as reviewDiff from "../src/core/review-diff.ts";
import { readState, updateState, withTask } from "../src/core/state.ts";
import { startTask } from "../src/core/task.ts";
import { hashFile, reopenTest } from "../src/core/test-lock.ts";
import {
	runTest,
	suiteFingerprint,
	trimFailureLog,
} from "../src/core/test-runner.ts";
import { recordSessionBaseline, verifyStop } from "../src/core/verify.ts";
import type { HookEvent } from "../src/hooks/event.ts";
import { git } from "./fixtures/git.ts";
import { layeredLoginPlan } from "./fixtures/plan.ts";

const { ChildProcess } = childProcess;
const {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} = fs;

describe("trimFailureLog", () => {
	const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);

	test("strips ANSI and keeps up to 20 lines starting at the first failure", () => {
		const output = [
			"pass",
			"\u001b[31m✗ first\u001b[0m",
			"failure two",
			...lines,
		].join("\r\n");
		expect(trimFailureLog(output).split("\n")).toEqual([
			"✗ first",
			"failure two",
			...lines.slice(0, 18),
		]);
	});

	test("keeps the last 20 lines when no failure marker matches", () => {
		expect(trimFailureLog(lines.join("\n"))).toBe(lines.slice(-20).join("\n"));
	});

	test("REQ-1 starts at the failure, not at a passing test named after an error", () => {
		const output = [
			"(pass) returns an error for bad input",
			...lines,
			"(fail) adds",
		].join("\n");
		expect(trimFailureLog(output)).toBe("(fail) adds");
	});

	test("caps line length and supplies a message for blank output", () => {
		expect(trimFailureLog(`ERROR ${"a".repeat(500)}`)).toHaveLength(200);
		expect(trimFailureLog(" \u001b[31m\r\n")).toBe("(no output)");
	});
});

test("falls back to killing the child when process-tree cleanup fails", async () => {
	const platform = process.platform;
	const child = new ChildProcess();
	Object.defineProperties(child, {
		pid: { value: 1234 },
		stdout: { value: null },
		stderr: { value: null },
	});
	const spawn = spyOn(childProcess, "spawn").mockReturnValue(child);
	const taskkill = spyOn(childProcess, "spawnSync").mockReturnValue({
		pid: 1235,
		status: 1,
		signal: null,
		output: [],
		stdout: Buffer.alloc(0),
		stderr: Buffer.alloc(0),
	});
	const killGroup = spyOn(process, "kill").mockImplementation(() => {
		throw new Error("missing process group");
	});
	const killChild = spyOn(child, "kill").mockReturnValue(true);
	try {
		Object.defineProperty(process, "platform", { value: "win32" });
		expect(await runTest("test command", process.cwd(), 0)).toMatchObject({
			problem: "could not verify (timed out after 0s)",
		});
		expect(taskkill).toHaveBeenCalledWith(
			"taskkill",
			["/pid", "1234", "/T", "/F"],
			{ windowsHide: true, timeout: 5_000 },
		);
		expect(killChild).toHaveBeenCalledWith("SIGKILL");

		Object.defineProperty(process, "platform", { value: "linux" });
		killChild.mockClear();
		await runTest("test command", process.cwd(), 0);
		expect(killGroup).toHaveBeenCalledWith(-1234, "SIGKILL");
		expect(killChild).toHaveBeenCalledWith("SIGKILL");

		spawn.mockImplementationOnce(() => {
			throw new Error("invalid spawn options");
		});
		expect(await runTest("test command", process.cwd(), 0)).toEqual({
			output: "",
			problem: "could not verify (invalid spawn options)",
		});
		const running = runTest("test command", process.cwd(), 60);
		child.emit("error", new Error("spawn failed"));
		expect(await running).toEqual({
			output: "",
			problem: "could not verify (spawn failed)",
		});
	} finally {
		Object.defineProperty(process, "platform", { value: platform });
		killChild.mockRestore();
		killGroup.mockRestore();
		taskkill.mockRestore();
		spawn.mockRestore();
	}
});

test("reports an exit for a missing test command as unverified", async () => {
	expect(
		await runTest('node -e "process.exit(127)"', process.cwd(), 10),
	).toEqual({
		output: "",
		problem: "could not verify (the test command did not finish)",
	});
});

test("REQ-1 takes the command's exit code when a background process keeps its output open", async () => {
	const dir = mkdtempSync(join(tmpdir(), "trume-background-"));
	try {
		writeFileSync(
			join(dir, "check.cjs"),
			[
				'const { spawn } = require("node:child_process");',
				'const cwd = require("node:os").tmpdir();',
				'spawn(process.execPath, ["-e", "setTimeout(() => {}, 9000)"], { cwd, detached: true, stdio: "inherit" }).unref();',
				'console.log("1 pass");',
				"process.exit(0);",
			].join("\n"),
		);
		expect(await runTest("node check.cjs", dir, 6)).toEqual({
			output: "1 pass",
			passed: true,
			exitCode: 0,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 15_000);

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

	// The third failed Stop reports the escalation; the next one goes through.
	const stuck = {
		type: "continue",
		reason: expect.stringContaining("trume resume"),
	};

	function startSubagent(
		agentId: string,
		agentType: "implementer" | "reviewer",
		cli: "claude" | "codex" = "claude",
	) {
		handleSubagentStart(
			{
				cli,
				sessionId: "session-a",
				cwd: root,
				kind: "subagent-start",
				agentId,
				agentType,
			},
			root,
		);
	}

	function finishRefactor(stop = event) {
		const agent = { ...stop, agentType: "code-simplifier", agentId: "clean" };
		handleSubagentStart({ ...agent, kind: "subagent-start" }, root);
		handleSubagentStop({ ...agent, kind: "subagent-stop" }, root);
		return verifyStop(stop, root);
	}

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

	function initGit() {
		git(root, "init", "--quiet");
		git(root, "add", ".");
		git(
			root,
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"fixture",
		);
	}

	test("keys green Stop results and checkout baselines on ignored brace-glob inputs", async () => {
		writeFileSync(
			config,
			"commands:\n  test: node check.cjs\npaths:\n  tests: ['fixtures/{staging,local}.json']\n",
		);
		writeFileSync(join(root, ".gitignore"), "fixtures/\n");
		mkdirSync(join(root, "fixtures"));
		const fixture = join(root, "fixtures/local.json");
		writeFileSync(fixture, "ok");
		writeFileSync(
			join(root, "check.cjs"),
			'const fs = require("node:fs"); process.exit(fs.readFileSync("fixtures/local.json", "utf8") === "ok" ? 0 : 1);',
		);
		initGit();
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readState(state).lastPassFingerprint).toBeString();
		writeFileSync(fixture, "broken");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("tests do not pass"),
		});
		recordSessionBaseline(
			{ ...event, kind: "session-start", source: "startup" },
			root,
		);
		expect(
			readState(state).checkoutBaselines?.[event.sessionId]?.files[
				"fixtures/local.json"
			],
		).toBeString();
	});

	test("Bug 10b: workspace TEST needs a runner for each changed test", async () => {
		writeFileSync(
			config,
			"repos:\n  api:\n    path: api\n    commands:\n      test: node check.cjs\n  web:\n    path: web\n    commands:\n      test: node check.cjs\n",
		);
		for (const repo of ["api", "web"])
			mkdirSync(join(root, repo, "test"), { recursive: true });
		writeFileSync(
			join(root, "api/check.cjs"),
			'console.log("FAIL test/auth.test.cjs"); process.exit(1);',
		);
		const runner = join(root, "web/check.cjs");
		writeFileSync(runner, 'console.log("PASS test/auth.test.cjs");');
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		const outside = join(root, "auth.test.cjs");
		writeFileSync(outside, "// REQ-1\n");
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("root commands.test"),
		});
		rmSync(outside);
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		writeFileSync(join(root, "web/test/auth.test.cjs"), "// REQ-1\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("does not name the new tests"),
		});
		expect(readState(state).task?.phase).toBe("test");
		writeFileSync(
			runner,
			'console.log("FAIL api/test/auth.test.cjs"); process.exit(1);',
		);
		await verifyStop(event, root);
		expect(readState(state).task?.phase).toBe("test");
		writeFileSync(
			runner,
			'console.log("FAIL test/auth.test.cjs"); process.exit(1);',
		);
		await verifyStop(event, root);
		expect(readState(state).task?.phase).toBe("code");
	});

	test("REQ-1 TEST does not accept a test case id an earlier feature wrote", async () => {
		writeFileSync(config, "commands:\n  test: node login.test.cjs\n");
		const file = join(root, "login.test.cjs");
		writeFileSync(file, "// TC-1\n");
		const feature = {
			id: "F002",
			name: "Login",
			route: "feature",
			phase: "implement",
		} as const;
		for (const [stage, text] of [
			["spec", "## Requirements\n- REQ-1: Login.\n"],
			["plan", layeredLoginPlan],
		] as const) {
			const path = join(root, stagePath(feature, stage));
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		}
		startTask(root, { id: "F002-T01", reqs: ["REQ-1"] });
		updateState(state, (latest) => {
			latest.feature = {
				...feature,
				layeredPlan: true,
				testReqs: {},
				tasks: [
					{
						id: "T01",
						title: "Login",
						reqs: ["REQ-1"],
						tests: ["TC-1"],
						files: [],
						depends: [],
						done: false,
					},
				],
			};
		});
		const red = "// REQ-1\nprocess.exit(1);\n";
		writeFileSync(file, `// TC-1\n${red}`);
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("TC-1 is not mentioned"),
		});
		writeFileSync(file, `// TC-1\n// TC-1\n${red}`);
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("CODE step"),
		});
	});

	test("REQ-1 a task without the tdd gate needs no red run and still moves on", async () => {
		// A workspace repo without a test command does not block.
		writeFileSync(
			config,
			"repos:\n  api:\n    path: api\n    commands:\n      test: node a.cjs\n  web:\n    path: web\n",
		);
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		expect(await verifyStop(event, root, false)).toEqual({ type: "allow" });
		writeFileSync(config, "commands:\n  test: node green.test.cjs\n");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		for (let i = 0; i < 4; i++)
			expect(await verifyStop(event, root, false)).toEqual({ type: "allow" });
		expect(readState(state).task?.phase).toBe("test");
		writeFileSync(join(root, "green.test.cjs"), "// REQ-1\n");
		expect(await verifyStop(event, root, false)).toMatchObject({
			reason: expect.stringContaining("no red run was needed"),
		});
		expect(readState(state).task?.phase).toBe("code");
		// No implementer is needed in CODE either.
		writeFileSync(
			config,
			"execution: multi\ncommands:\n  test: node green.test.cjs\n",
		);
		await verifyStop(event, root, false);
		expect(readState(state).task?.phase).not.toBe("code");
	});

	test("REQ-1 without the tdd gate a task with code but no test moves on", async () => {
		writeFileSync(config, "commands:\n  test: node --version\n");
		initGit();
		startTask(root, { id: "T01", reqs: ["REQ-1"], files: ["app.js"] });
		expect(await verifyStop(event, root, false)).toEqual({ type: "allow" });
		writeFileSync(join(root, "app.js"), "0");
		await verifyStop(event, root, false);
		expect(readState(state).task?.phase).toBe("code");
	});

	test("TEST drops a baseline file from the lock when it is excluded but still exists", async () => {
		const command = "commands:\n  test: node red.test.cjs\n";
		writeFileSync(config, command);
		const legacy = join(root, "legacy.test.cjs");
		writeFileSync(legacy, "// Existing test\n");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		writeFileSync(config, `${command}paths:\n  ignore: [legacy.test.cjs]\n`);
		writeFileSync(join(root, "red.test.cjs"), "// REQ-1\nprocess.exit(1);\n");
		await verifyStop(event, root);
		expect(readState(state).task).toMatchObject({ phase: "code" });
		expect(Object.keys(readState(state).task?.lockedTests ?? {})).toEqual([
			"red.test.cjs",
		]);
		expect(existsSync(legacy)).toBe(true);
	});

	test("expanding paths.tests does not turn an existing red test into new evidence", async () => {
		const command = "commands:\n  test: node old.cjs\n";
		writeFileSync(config, `${command}paths:\n  tests: [new.cjs]\n`);
		writeFileSync(join(root, "old.cjs"), "// REQ-1\nprocess.exit(1);\n");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		writeFileSync(config, `${command}paths:\n  tests: [new.cjs, old.cjs]\n`);
		await verifyStop(event, root);
		expect(readState(state).task?.phase).toBe("test");
	});

	test("reopened TEST requires an edit after unlocking the previous red tests", async () => {
		writeFileSync(config, "commands:\n  test: node task.test.cjs\n");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		const file = join(root, "task.test.cjs");
		writeFileSync(file, "// REQ-1: five attempts\nprocess.exit(1);\n");
		await verifyStop(event, root);
		expect(readState(state).task?.phase).toBe("code");
		reopenTest(root, "require three attempts");
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("tests are unchanged (task.test.cjs)"),
		});
		expect(readState(state).task?.phase).toBe("test");
		writeFileSync(file, "// REQ-1: three attempts\nprocess.exit(1);\n");
		await verifyStop(event, root);
		expect(readState(state).task?.phase).toBe("code");
	});

	test("a workspace root command stays green when it writes an excluded report", async () => {
		writeFileSync(
			config,
			"commands:\n  test: node check.cjs\npaths:\n  ignore: ['reports/**']\nrepos:\n  web:\n    path: web\n",
		);
		mkdirSync(join(root, "web"));
		git(join(root, "web"), "init", "--quiet");
		mkdirSync(join(root, "reports"));
		const report = join(root, "reports/test-run.json");
		writeFileSync(report, "");
		writeFileSync(
			join(root, "check.cjs"),
			'require("node:fs").appendFileSync("reports/test-run.json", "x");',
		);
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readState(state).lastPassFingerprint).toBeString();
		expect(readFileSync(report, "utf8")).toBe("x");
	});

	test("a plain Stop discards a failed result after a task opens", async () => {
		writeFileSync(config, "commands:\n  test: node fail.cjs\n");
		writeFileSync(
			join(root, "fail.cjs"),
			'console.log("stale failure"); process.exit(1);',
		);
		const pending = verifyStop(event, root);
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		expect(await pending).toEqual({ type: "allow" });
		expect(readState(state)).toMatchObject({
			task: { phase: "test" },
			attempts: {},
		});
		expect(existsSync(join(root, ".trume/last-test.log"))).toBe(false);
	});

	test("a plain workspace Stop leaves suite and repo caches alone after a feature opens", async () => {
		writeFileSync(
			config,
			"repos:\n  web:\n    path: web\n    commands:\n      test: node check.cjs\n",
		);
		const web = join(root, "web");
		mkdirSync(web);
		git(web, "init", "--quiet");
		writeFileSync(join(web, "check.cjs"), "process.exit(0);");
		const pending = verifyStop(event, root);
		startFix(root, "Fix the login prompt");
		expect(await pending).toEqual({ type: "allow" });
		expect(readState(state).lastPassFingerprint).toBeUndefined();
		expect(readState(state).repoPasses).toBeUndefined();
	});

	test("counts failures per session, escalates on 3, and resumes after removal", async () => {
		const command =
			"node -e \"console.error('ERROR test failed'); process.exit(1)\"";
		writeFileSync(config, `commands:\n  test: ${command}\n`);
		initGit();
		const first = await verifyStop(event, root);
		expect(first).toMatchObject({
			type: "continue",
			reason: `trume: VERIFY — tests do not pass yet (attempt 1/3): ${command}\nNext: Find and fix the cause in the output below, then rerun the tests.\nERROR test failed\nFull test output: .trume/last-test.log.`,
		});
		expect(readFileSync(join(root, ".trume/last-test.log"), "utf8")).toContain(
			"ERROR test failed",
		);
		if (first.type === "continue")
			expect(first.reason).not.toContain("debugger");
		const active = { ...event, stopHookActive: true };
		const log = join(root, ".trume/last-test.log");
		rmSync(log);
		mkdirSync(log);
		expect(
			await verifyStop({ ...active, sessionId: "session-b" }, root),
		).toMatchObject({
			type: "continue",
			reason: expect.stringMatching(
				/attempt 1\/3[\s\S]*Could not save the full test output/,
			),
		});
		rmSync(log, { recursive: true });
		expect(await verifyStop(active, root)).toMatchObject({
			type: "continue",
			reason: expect.stringMatching(
				/attempt 2\/3[\s\S]*debugger[\s\S]*\.trume\/advice\.md/,
			),
		});
		expect(await verifyStop(active, root)).toMatchObject(stuck);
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

	test("resuming a Quick Fix reruns verification after a new session baseline", async () => {
		writeFileSync(config, "commands:\n  test: node check.cjs\n");
		writeFileSync(join(root, "check.cjs"), "process.exit(1);\n");
		initGit();
		startFix(root, "Fix the check");
		for (let attempt = 0; attempt < 3; attempt++) await verifyStop(event, root);
		expect(existsSync(escalation)).toBe(true);
		const next = { ...event, sessionId: "session-b" };
		recordSessionBaseline(
			{ ...next, kind: "session-start", source: "startup" },
			root,
		);
		expect(resume(root)).toContain("unstuck");
		expect(await verifyStop(next, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("attempt 1/3"),
		});
	});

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
			if (red) {
				expect(await verifyStop(event, root)).toMatchObject(stuck);
				expect(readFileSync(escalation, "utf8")).toContain("stuck in TEST");
			}
		},
	);

	test("drops a TEST result when another session moved the task on meanwhile", async () => {
		writeFileSync(config, "commands:\n  test: node moved.test.cjs\n");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		writeFileSync(
			join(root, "moved.test.cjs"),
			[
				"// REQ-1",
				'const fs = require("node:fs");',
				'const data = JSON.parse(fs.readFileSync(".trume/state.json", "utf8"));',
				'data.task.phase = "code";',
				'fs.writeFileSync(".trume/state.json", JSON.stringify(data));',
			].join("\n"),
		);
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readState(state).attempts).toEqual({});
	});

	test("rejects a TEST step that deleted an existing test", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(1)"\n');
		mkdirSync(join(root, "test"));
		const old = join(root, "test", "old.test.cjs");
		writeFileSync(old, "// REQ-9\n");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		rmSync(old);
		writeFileSync(join(root, "test", "new.test.cjs"), "// REQ-1\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining(
				"existing test files were deleted: test/old.test.cjs",
			),
		});
		expect(readState(state).task?.phase).toBe("test");
	});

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
		git(root, "update-index", "--assume-unchanged", "trume/project.yaml");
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
		const changed = await verifyStop(event, root);
		expect(changed.type === "continue" && changed.reason).toContain(
			"kept changing",
		);
		expect(readState(state).lastPassFingerprint).toBeUndefined();
	});

	test("counts files that never settle toward the retry limit", async () => {
		writeFileSync(config, "commands:\n  test: node edit.cjs\n");
		writeFileSync(join(root, "app.js"), "0");
		writeFileSync(
			join(root, "edit.cjs"),
			'require("node:fs").appendFileSync("app.js", "1");',
		);
		initGit();
		for (const attempt of [1, 2])
			expect(await verifyStop(event, root)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining(`attempt ${attempt}/3`),
			});
		expect(await verifyStop(event, root)).toMatchObject(stuck);
		expect(readFileSync(escalation, "utf8")).toContain("kept changing");
	}, 30_000);

	test.each(["implicit", "generated"])(
		"stays stable when tests write ignored output under %s default test paths",
		async (defaults) => {
			const paths =
				defaults === "generated"
					? `paths:\n  tests: ${JSON.stringify(defaultTestGlobs)}\n`
					: "";
			writeFileSync(config, `commands:\n  test: node record.cjs\n${paths}`);
			writeFileSync(join(root, ".gitignore"), "tests/output.txt\n");
			writeFileSync(
				join(root, "record.cjs"),
				[
					'const fs = require("node:fs");',
					'fs.mkdirSync("tests", { recursive: true });',
					'fs.appendFileSync("tests/output.txt", "x");',
				].join("\n"),
			);
			initGit();
			expect(await verifyStop(event, root)).toEqual({ type: "allow" });
			expect(readState(state).lastPassFingerprint).toBeString();
			expect(readFileSync(join(root, "tests/output.txt"), "utf8")).toBe("x");
		},
	);

	test("reruns when an ignored file that matches declared paths.tests changes", () => {
		writeFileSync(
			config,
			`commands:\n  test: node record.cjs\npaths:\n  tests: ${JSON.stringify([...defaultTestGlobs, "tests/local.json"])}\n`,
		);
		writeFileSync(join(root, ".gitignore"), "tests/local.json\n");
		mkdirSync(join(root, "tests"));
		writeFileSync(join(root, "tests", "local.json"), "a");
		initGit();
		const project = readProjectConfig(root);
		const first = suiteFingerprint(root, project);
		expect(first).toBeString();
		writeFileSync(join(root, "tests", "local.json"), "b");
		expect(suiteFingerprint(root, project)).not.toBe(first);
		const review = suiteFingerprint(root, project, true);
		mkdirSync(join(root, "trume/05-plans"), { recursive: true });
		writeFileSync(join(root, "trume/05-plans/F001-login.md"), "- [x] done\n");
		expect(suiteFingerprint(root, project, true)).toBe(review);
	});

	test("fingerprints a checkout whose file list is longer than 16 MB", () => {
		writeFileSync(config, "commands:\n  test: node record.cjs\n");
		initGit();
		const index = (input: string, ...args: string[]) =>
			childProcess.execFileSync("git", args, { cwd: root, input });
		const blob = index("x", "hash-object", "-w", "--stdin").toString().trim();
		const folder = Array(9).fill("d".repeat(100)).join("/");
		index(
			Array.from(
				{ length: 20_000 },
				(_, file) => `100644 ${blob}\t${folder}/${file}\n`,
			).join(""),
			"update-index",
			"--index-info",
		);
		expect(suiteFingerprint(root, readProjectConfig(root))).toBeString();
	}, 30_000);

	test.skipIf(process.platform === "win32")(
		"fingerprints each target of a tracked broken symlink",
		() => {
			writeFileSync(config, "commands:\n  test: node record.cjs\n");
			const link = join(root, "link");
			fs.symlinkSync("missing-original", link);
			initGit();
			const project = readProjectConfig(root);
			const retarget = (target: string) => {
				fs.unlinkSync(link);
				fs.symlinkSync(target, link);
				return suiteFingerprint(root, project);
			};
			const first = retarget("missing-first");
			expect(first).toBeString();
			expect(retarget("missing-second")).not.toBe(first);
		},
	);

	test("REQ-1 a snapshot file that the passing run extends is not locked", async () => {
		writeFileSync(
			config,
			"execution: single\ncommands:\n  test: node run.cjs\n",
		);
		mkdirSync(join(root, "test"));
		const snapshot = "test/calc.test.cjs.snap";
		writeFileSync(join(root, snapshot), "old\n");
		writeFileSync(
			join(root, "run.cjs"),
			`const fs = require("node:fs");
if (!fs.existsSync("app.js")) { console.log("FAIL test/calc.test.cjs"); process.exit(1); }
fs.writeFileSync("${snapshot}", "old\\nnew\\n");`,
		);
		initGit();
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		writeFileSync(join(root, "test/calc.test.cjs"), "// REQ-1\n");
		await verifyStop(event, root);
		expect(Object.keys(readState(state).task?.lockedTests ?? {})).toEqual([
			"test/calc.test.cjs",
		]);
		// trume 1.0.2 locked the snapshot too.
		updateState(state, (current) => {
			if (current.task)
				current.task.lockedTests[snapshot] = hashFile(join(root, snapshot));
		});
		writeFileSync(join(root, "app.js"), "0");
		// The first green run writes the snapshot; the next one is stable.
		await verifyStop(event, root);
		await verifyStop(event, root);
		expect(readState(state).task?.phase).toBe("refactor");
	});

	test("keeps CODE open for unstable tests, changed locks and incomplete review diffs", async () => {
		writeFileSync(
			config,
			"execution: single\ncommands:\n  test: node edit.cjs\n",
		);
		writeFileSync(join(root, "app.js"), "0");
		mkdirSync(join(root, "test"));
		const file = join(root, "test/calc.test.cjs");
		const reviewed = "// REQ-1\n";
		writeFileSync(file, reviewed);
		const runner = join(root, "edit.cjs");
		writeFileSync(runner, 'require("node:fs").appendFileSync("app.js", "1");');
		initGit();
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		updateState(state, (current) => {
			if (!current.task) throw new Error("Expected an active task");
			current.task.phase = "code";
			current.task.lockedTests = { "test/calc.test.cjs": hashFile(file) };
		});
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("kept changing"),
		});
		writeFileSync(
			runner,
			'require("node:fs").appendFileSync("test/calc.test.cjs", "// changed");',
		);
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining(
				"locked test files were changed without permission",
			),
		});
		writeFileSync(file, reviewed);
		writeFileSync(runner, "");
		updateState(state, (current) => {
			if (!current.task?.baseCommits) throw new Error("Expected a task base");
			for (const repo of Object.keys(current.task.baseCommits))
				current.task.baseCommits[repo] = "missing-review-base";
			current.attempts = {};
		});
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("review diff is incomplete"),
		});
		expect(readState(state).task?.phase).toBe("code");
		expect(readState(state).lastPassFingerprint).toBeUndefined();
	});

	test("keeps CODE open when the checkout moves while the review diff is written", async () => {
		writeFileSync(
			config,
			"execution: single\ncommands:\n  test: node runner.cjs\n",
		);
		writeFileSync(join(root, "app.js"), "0");
		writeFileSync(join(root, "runner.cjs"), "process.exit(0);");
		initGit();
		startTask(root, { id: "T01", reqs: [] });
		updateState(state, (current) => {
			if (!current.task) throw new Error("Expected an active task");
			current.task.phase = "code";
		});
		const write = reviewDiff.writeReviewDiff;
		const spy = spyOn(reviewDiff, "writeReviewDiff");
		spy.mockImplementationOnce((...args) => {
			const problem = write(...args);
			writeFileSync(join(root, "app.js"), "edited after the diff");
			return problem;
		});
		try {
			expect(await verifyStop(event, root)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("kept changing"),
			});
		} finally {
			spy.mockRestore();
		}
		expect(readState(state).task?.phase).toBe("code");
		expect(readState(state).task?.reviewFingerprint).toBeUndefined();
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

		initGit();
		const project = readProjectConfig(root);
		const changing = join(root, "disappearing.cjs");
		writeFileSync(changing, "// transient\n");
		expect(suiteFingerprint(root, project)).toBeString();
		const read = spyOn(fs, "readFileSync").mockImplementationOnce(() => {
			rmSync(changing);
			readFileSync(changing);
			throw new Error("Expected the removed file to be missing");
		});
		try {
			expect(suiteFingerprint(root, project)).toBeUndefined();
		} finally {
			read.mockRestore();
		}
	});

	test("REQ-1 counts code that returns to the last green run as passing", async () => {
		writeFileSync(config, "commands:\n  test: node check.cjs\n");
		writeFileSync(
			join(root, "check.cjs"),
			'process.exit(require("node:fs").readFileSync("value.txt", "utf8") === "ok" ? 0 : 1);',
		);
		const value = join(root, "value.txt");
		writeFileSync(value, "ok");
		initGit();
		await verifyStop(event, root);
		for (const broken of ["first", "second", "third"]) {
			writeFileSync(value, broken);
			expect(await verifyStop(event, root)).toMatchObject({
				reason: expect.stringContaining("attempt 1/3"),
			});
			writeFileSync(value, "ok");
			expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		}
	}, 15_000);

	test("REQ-1 ties a green run to an untracked repository inside the checkout", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		initGit();
		const nested = join(root, "vendor");
		mkdirSync(nested);
		const file = join(nested, "value.txt");
		writeFileSync(file, "first");
		git(nested, "init", "-q");
		await verifyStop(event, root);
		const first = readState(state).lastPassFingerprint;
		expect(first).toBeString();
		writeFileSync(file, "second");
		await verifyStop(event, root);
		expect(readState(state).lastPassFingerprint).not.toBe(first);
	});

	test("reruns after a second edit inside a dirty submodule", async () => {
		const sub = join(temp, "sub");
		mkdirSync(sub);
		writeFileSync(join(sub, "value.txt"), "ok");
		git(sub, "init", "-q");
		git(sub, "add", "-A");
		git(sub, "commit", "-qm", "seed");
		writeFileSync(config, "commands:\n  test: node check.cjs\n");
		writeFileSync(
			join(root, "check.cjs"),
			'const fs = require("node:fs"); fs.appendFileSync("../marker.txt", "x"); process.exit(fs.readFileSync("lib/value.txt", "utf8").startsWith("ok") ? 0 : 1);',
		);
		initGit();
		git(
			root,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			"-q",
			sub,
			"lib",
		);
		git(root, "commit", "-qm", "submodule");
		writeFileSync(join(root, "lib", "value.txt"), "ok again");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		writeFileSync(join(root, "lib", "value.txt"), "broken");
		expect((await verifyStop(event, root)).type).toBe("continue");
		expect(readFileSync(join(temp, "marker.txt"), "utf8")).toBe("xx");
	}, 15_000);

	test("records a green run when the tracked diff is larger than 16 MiB", async () => {
		writeFileSync(config, "commands:\n  test: node record.cjs\n");
		writeFileSync(
			join(root, "record.cjs"),
			'require("node:fs").appendFileSync("../marker.txt", "x");',
		);
		writeFileSync(join(root, "big.txt"), "small\n");
		initGit();
		writeFileSync(join(root, "big.txt"), "line of text\n".repeat(1_400_000));
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(JSON.parse(readFileSync(state, "utf8")).lastPassFingerprint).toMatch(
			/^[0-9a-f]{64}$/,
		);
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		expect(readFileSync(join(temp, "marker.txt"), "utf8")).toBe("x");
	}, 30_000);

	test("reports the failure printed after more than 16 MiB of output", async () => {
		writeFileSync(config, "commands:\n  test: node noisy.cjs\n");
		writeFileSync(
			join(root, "noisy.cjs"),
			[
				'const line = "progress ".repeat(100) + "\\n";',
				"let i = 0;",
				"function more() {",
				"  while (i < 20000) {",
				"    i++;",
				"    if (!process.stdout.write(line)) return process.stdout.once('drain', more);",
				"  }",
				"  process.stdout.write('FAIL math > adds\\nexpected 3 to be 4\\n', () => process.exit(1));",
				"}",
				"more();",
			].join("\n"),
		);
		const result = await verifyStop(event, root);
		expect(result).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("expected 3 to be 4"),
		});
	}, 30_000);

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

	test.each(["simplify", "blocked"])(
		"a beta.2 task saved at %s runs CODE verification again",
		async (phase) => {
			writeFileSync(config, "commands:\n  test: node calc.test.cjs\n");
			const file = join(root, "calc.test.cjs");
			writeFileSync(file, "// REQ-1\nprocess.exit(1);\n");
			const snapshot = { "calc.test.cjs": hashFile(file) };
			mkdirSync(join(root, ".trume"));
			const task = {
				id: "T01",
				reqs: ["REQ-1"],
				baseTestSnapshots: snapshot,
				lockedTests: snapshot,
			};
			writeFileSync(
				state,
				JSON.stringify({
					task: {
						...task,
						phase,
						...(phase === "blocked" && { blockedFrom: "simplify" }),
						simplifySnapshot: ["calc.cjs"],
						simplifyBackup: "aee6f43e-f0d8-4c9f-a91d-c4b881c18caa",
						...(phase === "simplify"
							? {
									activeSubagent: {
										agentId: "simplifier-1",
										agentType: "simplifier",
										role: "simplifier",
										startedAt: "2026-12-07T00:00:00.000Z",
										waited: false,
									},
								}
							: { simplifierFinished: true }),
					},
				}),
			);
			expect(readState(state).task).toEqual({
				...task,
				phase: phase === "simplify" ? "code" : "blocked",
				...(phase === "blocked" && { blockedFrom: "code" }),
			});
			expect(await verifyStop(event, root)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("CODE"),
			});
			expect(readState(state).task).toMatchObject({ ...task, phase: "code" });
		},
	);

	test.each(["review", "blocked"])(
		"a beta.2 task saved in %s without a review fingerprint gets a fresh review diff",
		async (phase) => {
			writeFileSync(
				config,
				"execution: single\ncommands:\n  test: node calc.test.cjs\n",
			);
			const product = join(root, "calc.cjs");
			const file = join(root, "calc.test.cjs");
			writeFileSync(product, "module.exports = 1;\n");
			writeFileSync(
				file,
				'// REQ-1\nrequire("node:assert/strict").equal(require("./calc.cjs"), 2);\n',
			);
			initGit();
			writeFileSync(product, "module.exports = 2;\n");
			mkdirSync(join(root, ".trume"));
			const diff = join(root, reviewDiff.reviewDiffFile);
			writeFileSync(diff, "stale review diff\n");
			const snapshot = { "calc.test.cjs": hashFile(file) };
			const task = {
				id: "T01",
				reqs: ["REQ-1"],
				baseTestSnapshots: snapshot,
				lockedTests: snapshot,
			};
			writeFileSync(
				state,
				JSON.stringify({
					task: {
						...task,
						phase,
						...(phase === "blocked" && { blockedFrom: "review" }),
						reviewStatus: "pending",
					},
				}),
			);

			expect(readState(state).task).toMatchObject({
				...task,
				phase: phase === "review" ? "code" : "blocked",
				...(phase === "blocked" && { blockedFrom: "code" }),
			});
			expect(await verifyStop(event, root)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("every test passes"),
			});
			writeFileSync(product, "module.exports = 2; // simplified\n");
			await finishRefactor();
			expect(readState(state).task).toMatchObject({
				...task,
				phase: "review",
				reviewFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
			});
			expect(readFileSync(diff, "utf8")).toContain(
				"+module.exports = 2; // simplified",
			);
		},
	);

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
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		writeFileSync(file, "// v2\n");
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("changed without permission"),
		});
		writeFileSync(escalation, "Already escalated.\n");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		rmSync(escalation);
		writeFileSync(file, "// v1\n");
		seed(true);
		writeFileSync(file, "// v2\n");
		const decision = await verifyStop(event, root);
		expect(decision.type === "continue" ? decision.reason : "").not.toContain(
			"changed without permission",
		);
	});

	test("TEST blocks unknown REQs in changed files using the feature spec", async () => {
		writeFileSync(config, "commands:\n  test: node calc.test.cjs\n");
		const feature = {
			id: "F001",
			name: "Calc",
			route: "feature",
			phase: "implement",
		} as const;
		mkdirSync(join(root, "trume/03-specs"));
		writeFileSync(
			join(root, stagePath(feature, "spec")),
			"## Requirements\n- REQ-1: Calculate.\n- REQ-2: Show an error.\n",
		);
		writeFileSync(join(root, "older.test.cjs"), "// REQ-99\n");
		startTask(root, { id: "F001-T01", reqs: ["REQ-1"] });
		updateState(state, (latest) => {
			latest.feature = { ...feature };
		});
		const file = join(root, "calc.test.cjs");
		writeFileSync(file, "// REQ-1 REQ-2 REQ-8\nprocess.exit(1);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringMatching(/REQ-8.*calc\.test\.cjs/),
		});
		expect(readState(state).task?.phase).toBe("test");

		writeFileSync(file, "// REQ-1 REQ-2\nprocess.exit(1);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("CODE step"),
		});
		expect(readState(state).task?.phase).toBe("code");
	});

	test("legacy TEST checks required REQs by presence in changed tests", async () => {
		writeFileSync(config, "commands:\n  test: node calc.test.cjs\n");
		const feature = {
			id: "F001",
			name: "Calc",
			route: "feature",
			phase: "implement",
		} as const;
		mkdirSync(join(root, "trume/03-specs"));
		writeFileSync(
			join(root, stagePath(feature, "spec")),
			"## Requirements\n- REQ-2: Show an error.\n",
		);
		const file = join(root, "calc.test.cjs");
		writeFileSync(file, "// REQ-1\n");
		startTask(root, { id: "F001-T01", reqs: ["REQ-2"] });
		updateState(state, (latest) => {
			latest.feature = { ...feature };
			if (latest.task) delete latest.task.baseTestReqs;
		});
		writeFileSync(file, "// REQ-1\nprocess.exit(1);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining(
				"the new tests do not mention these requirement ids: REQ-2",
			),
		});

		mkdirSync(join(root, "trume/00-baseline"));
		writeFileSync(join(root, inputBacklog), "- F001 Calc\n");
		expect(closeWork(root)).toContain("paused feature F001");
		expect(startBacklogFeature(root)?.id).toBe("F001");
		expect(readState(state).task?.baseTestReqs).toBeUndefined();

		writeFileSync(file, "// REQ-1 REQ-2\nprocess.exit(1);\n");
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("CODE step"),
		});
		expect(readState(state).task).toMatchObject({
			phase: "code",
			testReqs: { "calc.test.cjs": ["REQ-2"] },
		});
	});

	test.each(["legacy", "modern"])(
		"TEST checks existing requirement markers for a new task in a %s feature",
		async (kind) => {
			writeFileSync(config, "commands:\n  test: node calc.test.cjs\n");
			const feature = {
				id: "F001",
				name: "Calc",
				route: "feature",
				phase: "implement",
				...(kind === "modern" && { testReqs: {} }),
			} as const;
			mkdirSync(join(root, "trume/03-specs"));
			writeFileSync(
				join(root, stagePath(feature, "spec")),
				"## Requirements\n- REQ-1: Calculate.\n",
			);
			const file = join(root, "calc.test.cjs");
			const assertion = (expected: number) =>
				`// REQ-1\nrequire("node:assert/strict").equal(1 + 1, ${expected});\n`;
			writeFileSync(file, assertion(2));
			const task = startTask(root, { id: "F001-T01", reqs: ["REQ-1"] });
			updateState(state, (latest) => {
				latest.feature = { ...feature };
			});
			expect(task.baseTestReqs).toEqual({ "calc.test.cjs": { "REQ-1": 1 } });
			writeFileSync(file, assertion(3));

			const decision = await verifyStop(event, root);
			if (kind === "modern") {
				expect(decision).toMatchObject({
					type: "continue",
					reason: expect.stringContaining(
						"the new tests do not mention these requirement ids: REQ-1",
					),
				});
				expect(readState(state).task?.phase).toBe("test");
				return;
			}
			expect(decision).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("CODE step"),
			});
			expect(readState(state).task).toMatchObject({
				phase: "code",
				lockedTests: { "calc.test.cjs": hashFile(file) },
			});
			expect(readState(state).task?.testReqs).toEqual({});
		},
	);

	test("the CODE step also locks tests written before the task", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(
			config,
			"execution: multi\ncommands:\n  test: node test/new.test.cjs\n",
		);
		const oldTest = join(root, "test", "old.test.cjs");
		const original = "// REQ-0\nprocess.exit(0);\n";
		writeFileSync(oldTest, original);
		startTask(root, { id: "T02", reqs: ["REQ-1"] });
		writeFileSync(
			join(root, "test", "new.test.cjs"),
			"// REQ-1\nprocess.exit(1);\n",
		);
		const extraTest = join(root, "test", "extra.test.cjs");
		const originalConfig = readFileSync(config, "utf8");
		const pendingConfig = verifyStop(event, root);
		writeFileSync(config, originalConfig.replace("node test/", "node ./test/"));
		expect(await pendingConfig).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("test configuration changed"),
		});
		expect(readState(state).task?.phase).toBe("test");
		writeFileSync(config, originalConfig);
		for (const change of [
			() => writeFileSync(oldTest, "// changed during the run\n"),
			() => rmSync(oldTest),
			() => writeFileSync(extraTest, "// REQ-1 added during the run\n"),
		]) {
			const pending = verifyStop(event, root);
			change();
			expect(await pending).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("kept changing"),
			});
			expect(readState(state).task?.phase).toBe("test");
			writeFileSync(oldTest, original);
			rmSync(extraTest, { force: true });
		}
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

	test("a stale CODE run leaves a reopened TEST attempt alone", async () => {
		writeFileSync(
			config,
			"execution: single\ncommands:\n  test: node calc.test.cjs\n",
		);
		const file = join(root, "calc.test.cjs");
		writeFileSync(file, "// REQ-1\n");
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		updateState(state, (current) => {
			if (!current.task) throw new Error("Expected an active task");
			current.task.phase = "code";
			current.task.lockedTests = { "calc.test.cjs": hashFile(file) };
		});
		const pending = verifyStop(event, root);
		updateState(state, (current) => {
			if (!current.task) throw new Error("Expected an active task");
			current.task = withTask(current.task, { phase: "test", lockedTests: {} });
		});
		writeFileSync(file, "// REQ-1 updated\n");
		expect(await pending).toEqual({ type: "allow" });
		expect(readState(state)).toMatchObject({
			task: { phase: "test" },
			attempts: {},
		});

		// Another hook can reopen TEST while a pre-run tamper report waits for
		// the state lock, even though the verifier did not await a test command.
		updateState(state, (current) => {
			if (!current.task) throw new Error("Expected an active task");
			current.task.phase = "code";
			current.task.lockedTests = { "calc.test.cjs": hashFile(file) };
		});
		writeFileSync(file, "// edited before the suite\n");
		const open = fs.openSync;
		const lock = spyOn(fs, "openSync").mockImplementationOnce(() => {
			updateState(state, (current) => {
				if (!current.task) throw new Error("Expected an active task");
				current.task = withTask(current.task, {
					phase: "test",
					lockedTests: {},
				});
			});
			return open(`${state}.lock`, "wx");
		});
		try {
			expect(await verifyStop(event, root)).toEqual({ type: "allow" });
			expect(readState(state)).toMatchObject({
				task: { phase: "test" },
				attempts: {},
			});
		} finally {
			lock.mockRestore();
		}

		// A concurrent reviewer verdict or task close must not receive a stale failure.
		updateState(state, (current) => {
			if (!current.task) throw new Error("Expected an active task");
			current.task = withTask(current.task, {
				phase: "review",
				reviewFingerprint: null,
				lockedTests: { "calc.test.cjs": hashFile(file) },
				reviewStatus: "pending",
			});
			current.attempts = {};
		});
		const reviewLock = spyOn(fs, "openSync").mockImplementationOnce(() => {
			updateState(state, (current) => {
				if (!current.task) throw new Error("Expected an active task");
				current.task = withTask(current.task, {
					phase: "done",
					reviewStatus: "approved",
				});
			});
			return open(`${state}.lock`, "wx");
		});
		try {
			expect(await verifyStop(event, root)).toEqual({ type: "allow" });
			expect(readState(state)).toMatchObject({
				task: { phase: "done", reviewStatus: "approved" },
				attempts: {},
			});
		} finally {
			reviewLock.mockRestore();
		}

		updateState(state, (current) => {
			current.feature = {
				id: "F001",
				name: "Calc",
				route: "feature",
				phase: "implement",
				tasks: [
					{
						id: "T01",
						title: "T01",
						reqs: [],
						files: [],
						depends: [],
						done: false,
					},
				],
			};
			current.task = {
				id: "F001-T01",
				phase: "done",
				reqs: [],
				baseTestSnapshots: {},
				lockedTests: { "calc.test.cjs": hashFile(file) },
			};
			current.attempts = {};
		});
		writeFileSync(file, "// tampered while closing\n");
		const closingLock = spyOn(fs, "openSync").mockImplementationOnce(() => {
			updateState(state, (current) => {
				if (current.feature?.tasks?.[0]) current.feature.tasks[0].done = true;
			});
			return open(`${state}.lock`, "wx");
		});
		try {
			expect(await verifyStop(event, root)).toEqual({ type: "allow" });
			expect(readState(state).attempts).toEqual({});
		} finally {
			closingLock.mockRestore();
		}
	});

	test("test phase requires a new/modified test mentioning REQ IDs and failing cleanly before locking and transitioning to code", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		// Test runner executes test/calc.test.cjs with node.
		writeFileSync(
			config,
			"execution: multi\ncommands:\n  test: node test/calc.test.cjs\n",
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
		const redTest =
			'// REQ-1\nconst { add } = require("../src/calc.cjs");\nif (add(1, 2) !== 3) process.exit(1); // REQ-1\n';
		writeFileSync(testFile, redTest);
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
		expect(afterLock.task?.testReqs).toEqual({
			"test/calc.test.cjs": ["REQ-1"],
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
		writeFileSync(testFile, redTest);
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
		startSubagent("impl-1", "implementer");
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
			reason: expect.stringContaining("code-simplifier"),
		});
		expect(await finishRefactor()).toMatchObject({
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
		startSubagent("rev-1", "reviewer");
		handleSubagentStop(
			{
				cli: "claude",
				sessionId: "session-a",
				cwd: root,
				kind: "subagent-stop",
				agentId: "rev-1",
				agentType: "reviewer",
				agentTranscriptPath: revTranscript,
				lastMessage: "Reviewed: task T01\nNeeds cleanup.\n\nVERDICT: fail",
				stopHookActive: false,
			},
			root,
		);
		expect(readState(state).task?.phase).toBe("code");
		expect(readState(state).task?.codeVerifiedBy).toBeUndefined();

		// 10. Implementer fixes -> code -> review -> reviewer pass -> done -> Stop allows
		startSubagent("impl-2", "implementer");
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
			reason: expect.stringContaining("code-simplifier"),
		});
		expect(await finishRefactor()).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("reviewer"),
		});
		startSubagent("rev-2", "reviewer");
		handleSubagentStop(
			{
				cli: "claude",
				sessionId: "session-a",
				cwd: root,
				kind: "subagent-stop",
				agentId: "rev-2",
				agentType: "reviewer",
				agentTranscriptPath: revTranscript,
				lastMessage: "Reviewed: task T01\nClean.\n\nVERDICT: pass",
				stopHookActive: false,
			},
			root,
		);
		expect(readState(state).task?.phase).toBe("done");
		expect(readState(state).task?.reviewStatus).toBe("approved");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
	});

	test.each(["single", "multi"] as const)(
		"REFACTOR waits for its agent and rechecks the suite with execution=%s",
		async (execution) => {
			writeFileSync(
				config,
				`execution: ${execution}\ncommands:\n  test: node test/calc.test.cjs\n`,
			);
			mkdirSync(join(root, "src"));
			mkdirSync(join(root, "test"));
			const source = join(root, "src/calc.cjs");
			const unrelated = join(root, "src/unrelated.cjs");
			const testFile = join(root, "test/calc.test.cjs");
			const green = "module.exports = () => 1;\n";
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
			if (execution === "multi") {
				startSubagent("implementer", "implementer", "codex");
				handleSubagentStop(
					{
						...codexStop,
						kind: "subagent-stop" as const,
						agentId: "implementer",
						agentType: "implementer",
						model: "gpt-6-luna",
					},
					root,
				);
			}
			const stale = {
				...codexStop,
				agentId: "early",
				agentType: "code-simplifier",
			};
			handleSubagentStart({ ...stale, kind: "subagent-start" }, root);
			expect(await verifyStop(codexStop, root)).toMatchObject({
				reason: expect.stringContaining("code-simplifier"),
			});
			handleSubagentStop({ ...stale, kind: "subagent-stop" }, root);
			expect(await verifyStop(codexStop, root)).toMatchObject({
				reason: expect.stringContaining("REFACTOR"),
			});
			expect(readState(state).task?.phase).toBe("refactor");
			writeFileSync(source, "module.exports = () => 0;\n");
			expect(await finishRefactor(codexStop)).toMatchObject({
				reason: expect.stringContaining("tests do not pass"),
			});
			expect(readState(state).task?.refactorFinished).toBeUndefined();
			expect(readState(state).task?.phase).toBe("refactor");
			writeFileSync(source, green);
			expect(await finishRefactor(codexStop)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("reviewer"),
			});
			expect(readState(state).task?.phase).toBe("review");
			expect(readFileSync(source, "utf8")).toBe(green);
			expect(readFileSync(unrelated, "utf8")).toBe("// unrelated work\n");
			expect(hashFile(testFile)).toBe(locked);
		},
	);

	test("REQ-1 CODE asks once for the findings of a failed review before the next one", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		initGit();
		startTask(root, { id: "T01", reqs: ["REQ-1"] });
		updateState(state, (current) => {
			if (current.task)
				current.task = withTask(current.task, { phase: "refactor" });
		});
		await finishRefactor();
		startSubagent("rev", "reviewer");
		handleSubagentStop(
			{
				...event,
				kind: "subagent-stop",
				agentId: "rev",
				agentType: "reviewer",
				lastMessage: "Reviewed: task T01\nHardcoded.\n\nVERDICT: fail",
			},
			root,
		);
		for (const [reason, phase] of [
			["has not changed since the failed review", "code"],
			["code-simplifier", "refactor"],
		] as const) {
			expect(await verifyStop(event, root)).toMatchObject({
				type: "continue",
				reason: expect.stringContaining(reason),
			});
			expect(readState(state).task?.phase).toBe(phase);
		}
	});

	test("REQ-1 a failing CODE stop points at a spec that changed since its approval", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(1)"\n');
		startTask(root, { id: "F001-T01", reqs: ["REQ-1"] });
		updateState(state, (current) => {
			current.feature = {
				id: "F001",
				name: "Calc",
				route: "feature",
				phase: "implement",
				approvals: { spec: "0".repeat(64) },
			};
			if (current.task)
				current.task = withTask(current.task, { phase: "code" });
		});
		expect(await verifyStop(event, root)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("reopen-test"),
		});
	});

	test("REQ-6 pausing a feature leaves its red tests alone until something else changes", async () => {
		writeFileSync(config, "commands:\n  test: node calc.test.cjs\n");
		initGit();
		recordSessionBaseline(
			{ ...event, kind: "session-start", source: "startup" },
			root,
		);
		startTask(root, { id: "F001-T01", reqs: ["REQ-1"] });
		updateState(state, (current) => {
			current.feature = {
				id: "F001",
				name: "Calc",
				route: "feature",
				phase: "implement",
			};
		});
		writeFileSync(join(root, "calc.test.cjs"), "// REQ-1\nprocess.exit(1);\n");
		expect(closeWork(root)).toContain("calc.test.cjs");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		writeFileSync(join(root, "other.cjs"), "");
		expect(await verifyStop(event, root)).toMatchObject({ type: "continue" });
	});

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

	test("the review diff keeps changes committed during CODE", () => {
		writeFileSync(config, "commands:\n  test: bun test\n");
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
		git(root, "init", "-q");
		git(root, "add", "-A");
		git(root, "commit", "-qm", "seed");
		const task = startTask(root, { id: "T01", reqs: [] });
		writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
		git(root, "commit", "-qam", "code");
		reviewDiff.writeReviewDiff(root, task);
		expect(
			readFileSync(join(root, ".trume", "review-diff.patch"), "utf8"),
		).toContain("+export const a = 2;");
	});

	test("the review diff covers the first commit of a repo without history", () => {
		writeFileSync(config, "commands:\n  test: bun test\n");
		git(root, "init", "-q");
		const task = startTask(root, { id: "T01", reqs: [] });
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
		git(root, "add", "-A");
		git(root, "commit", "-qm", "first");
		expect(reviewDiff.writeReviewDiff(root, task)).toBeUndefined();
		expect(
			readFileSync(join(root, ".trume", "review-diff.patch"), "utf8"),
		).toContain("+export const a = 1;");
		// A base Git cannot read leaves the reviewer a partial diff.
		const [repo = ""] = Object.keys(task.baseCommits ?? {});
		const bad = { ...task, baseCommits: { [repo]: "0".repeat(40) } };
		expect(reviewDiff.writeReviewDiff(root, bad)).toContain("git diff");
	});

	test("marks active task as blocked and writes escalation after 3 failed Stop checks", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		startTask(root, { id: "T02", reqs: ["REQ-2"] });

		expect((await verifyStop(event, root)).type).toBe("continue");
		expect((await verifyStop(event, root)).type).toBe("continue");
		expect(await verifyStop(event, root)).toMatchObject(stuck);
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

	test("TEST and CODE both require a configured test command", async () => {
		mkdirSync(join(root, "test"), { recursive: true });
		const testFile = join(root, "test", "calc.test.cjs");
		writeFileSync(config, "commands:\n  timeout: 10\n");
		writeFileSync(testFile, "// REQ-1\nprocess.exit(1);\n");
		startTask(root, { id: "T03", reqs: ["REQ-1"] });
		expect(await verifyStop(event, root)).toMatchObject({
			reason: expect.stringContaining("TEST step could not be verified"),
		});
		expect(readState(state).task?.phase).toBe("test");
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
			expect(decision.type).toBe("continue");
			if (attempt === 3) expect(decision).toMatchObject(stuck);
			else if (decision.type === "continue") {
				expect(decision.reason).toContain(
					"subagent debugger (read-only, fresh context",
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
					reviewFingerprint: null,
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
		expect(await verifyStop(event, root)).toMatchObject(stuck);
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
						...(phase === "review" && { reviewFingerprint: null }),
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

		// The second Stop counts an attempt, while the implementer can still finish.
		seedActive("code", "implementer");
		expect(await verifyStop(event, root)).toEqual({ type: "allow" });
		let nextState = readState(state);
		expect(nextState.task?.activeSubagent?.waited).toBe(true);
		expect(nextState.attempts[event.sessionId]).toBeUndefined();

		const secondCode = await verifyStop(event, root);
		expect(secondCode.type).toBe("continue");
		nextState = readState(state);
		expect(nextState.attempts[event.sessionId]).toHaveLength(1);
		handleSubagentStop(
			{
				...event,
				kind: "subagent-stop",
				agentType: "implementer",
				agentId: "implementer-bg",
			},
			root,
		);
		expect(readState(state).task?.codeVerifiedBy?.agentId).toBe(
			"implementer-bg",
		);
		expect(readState(state).task?.activeSubagent).toBeUndefined();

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

	test("warns once Refactor is green about files changed outside the task's Files", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		mkdirSync(join(root, "src"));
		for (const name of ["a.ts", "b.ts", "c.ts"]) {
			writeFileSync(join(root, "src", name), "export {};\n");
		}
		initGit();
		// Dirty before the task starts and left alone: not this task's change.
		writeFileSync(join(root, "src", "draft.ts"), "export {};\n");
		mkdirSync(join(root, "src", "auth"));
		startTask(root, {
			id: "F001-T01",
			reqs: ["REQ-1"],
			files: ["src/a.ts", "./src/auth/"],
		});
		writeFileSync(join(root, "src", "auth", "login.ts"), "export {};\n");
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

		await verifyStop(event, root);
		const decision = await finishRefactor();
		const reason = decision.type === "continue" ? decision.reason : "";
		expect(reason).toContain("reviewer");
		expect(reason).toContain(
			"outside the Files of task F001-T01 were changed: src/b.ts, src/c.ts",
		);
		expect(reason).not.toMatch(
			/draft\.ts|notes\.md|a\.test\.ts|src\/a\.ts|auth\/login\.ts/,
		);
		const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
		expect(audit).toContain('"action":"scope-warning"');
		expect(readState(state).task?.phase).toBe("review");
	});

	test("warns about a file outside the task's Files even after it was committed", async () => {
		writeFileSync(config, 'commands:\n  test: node -e "process.exit(0)"\n');
		mkdirSync(join(root, "src"));
		for (const name of ["a.ts", "b.ts"]) {
			writeFileSync(join(root, "src", name), "export {};\n");
		}
		writeFileSync(join(root, ".gitignore"), ".trume/\n");
		initGit();
		startTask(root, { id: "F001-T01", reqs: ["REQ-1"], files: ["src/a.ts"] });
		writeFileSync(join(root, "src", "b.ts"), "export const b = 1;\n");
		git(root, "commit", "--quiet", "-am", "b");
		writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
		const raw = JSON.parse(readFileSync(state, "utf8"));
		raw.task.phase = "code";
		raw.task.codeVerifiedBy = {
			agentId: "impl-1",
			agentType: "implementer",
			model: "claude-haiku-5-5",
			at: new Date().toISOString(),
		};
		writeFileSync(state, JSON.stringify(raw));
		await verifyStop(event, root);
		const decision = await finishRefactor();
		const reason = decision.type === "continue" ? decision.reason : "";
		expect(reason).toContain(
			"outside the Files of task F001-T01 were changed: src/b.ts",
		);
	});
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { startNextTask } from "../src/core/feature-tasks.ts";
import { type SkillLesson, skillLessonReport } from "../src/core/feedback.ts";
import { setOverride } from "../src/core/gates.ts";
import { inputBacklog } from "../src/core/inputs.ts";
import { taskEscalation } from "../src/core/layout.ts";
import { readProjectConfig } from "../src/core/project.ts";
import {
	doctor,
	resume,
	staleLockMs,
	staleWorktreeLockMs,
	statusReport,
} from "../src/core/project-commands.ts";
import { appendLog } from "../src/core/raw-log.ts";
import { reviewDiffFile, writeReviewDiff } from "../src/core/review-diff.ts";
import * as runtimeState from "../src/core/state.ts";
import { newTask } from "../src/core/task.ts";
import { filesOutsideScope } from "../src/core/task-changes.ts";
import { hashFile } from "../src/core/test-lock.ts";
import { installMissingAgents } from "../src/install/agents.ts";
import { runCli } from "./fixtures/cli.ts";
import { commitAll, git } from "./fixtures/git.ts";

const { readState, stateFilePath, writeAtomic } = runtimeState;
let root: string;
const escalation = () => join(root, ".trume", "escalation.md");

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-commands-"));
	mkdirSync(join(root, "trume"), { recursive: true });
	mkdirSync(join(root, ".trume"), { recursive: true });
	writeFileSync(
		join(root, "trume", "project.yaml"),
		"commands:\n  test: bun test\n",
	);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function seedBlocked() {
	writeAtomic(
		stateFilePath(root),
		`${JSON.stringify({
			attempts: { s1: [new Date().toISOString()] },
			task: {
				id: "T01",
				phase: "blocked",
				blockedFrom: "code",
				reqs: [],
				baseTestSnapshots: {},
				lockedTests: {},
				reviewAttempts: 3,
			},
		})}\n`,
	);
	writeFileSync(escalation(), "# stuck\n");
}

describe("resume", () => {
	test("clears the escalation, retry counters and resumes a blocked task", async () => {
		seedBlocked();
		expect(await runCli(root, ["resume"])).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("T01"),
		});
		const state = readState(stateFilePath(root));
		expect(existsSync(escalation())).toBe(false);
		expect(state.attempts).toEqual({});
		expect(state.task?.phase).toBe("code");
		expect(state.task?.blockedFrom).toBeUndefined();
		expect(state.task?.reviewAttempts).toBe(0);
		const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
		expect(JSON.parse(audit.trim()).action).toBe("resume");
	});

	test("Bug 8a: swapping blocked tasks keeps their RED locks separate", () => {
		const blocked = (id: string) => ({
			id,
			phase: "blocked",
			blockedFrom: "code",
			reqs: [],
			baseTestSnapshots: {},
			lockedTests: { [`${id}.test.ts`]: "a".repeat(64) },
			reviewAttempts: 3,
		});
		const planTask = (id: string) => ({
			id,
			title: id,
			reqs: [],
			files: [],
			depends: [],
			done: false,
		});
		writeAtomic(
			stateFilePath(root),
			`${JSON.stringify({
				attempts: {},
				feature: {
					id: "F001",
					name: "Demo",
					route: "feature",
					phase: "implement",
					tasks: [
						{ ...planTask("T01"), blockedTask: blocked("F001-T01") },
						planTask("T02"),
					],
				},
				task: blocked("F001-T02"),
			})}\n`,
		);
		installMissingAgents(root);
		expect(doctor(root)).toMatchObject({
			ok: false,
			lines: expect.arrayContaining([
				expect.stringMatching(/^✗ .*trume resume F001-T01\./),
				expect.stringMatching(/^✗ .*trume resume F001-T02\./),
			]),
		});
		expect(() => resume(root, "F999-T01")).toThrow("No blocked task F999-T01");
		expect(resume(root, "T01")).toContain("task F001-T01 is back");
		const state = readState(stateFilePath(root));
		expect(state.task?.id).toBe("F001-T01");
		expect(state.task?.phase).toBe("code");
		expect(state.task?.lockedTests).toEqual(blocked("F001-T01").lockedTests);
		expect(state.feature?.tasks?.[1]?.blockedTask?.id).toBe("F001-T02");
		expect(state.feature?.tasks?.[0]?.blockedTask).toBeUndefined();
	});

	function resumeParked(task: runtimeState.TaskState) {
		runtimeState.updateState(stateFilePath(root), (state) => {
			state.feature = {
				id: "F001",
				name: "Demo",
				route: "feature",
				phase: "implement",
				tasks: [
					{
						id: "T01",
						title: "First",
						reqs: ["REQ-1"],
						files: task.files ?? [],
						depends: [],
						done: false,
						blockedTask: { ...task, phase: "blocked", blockedFrom: "code" },
					},
				],
			};
		});
		resume(root, "T01");
		const restored = readState(stateFilePath(root)).task;
		if (!restored) throw new Error("missing task");
		return restored;
	}

	test("D2: REQ-1 resumed review and scope retain unplanned commits", () => {
		writeFileSync(join(root, "shared.ts"), "original\n");
		commitAll(root);
		const first = newTask(root, { id: "F001-T01", files: ["a.ts"] });
		writeFileSync(join(root, "shared.ts"), "rejected\n");
		commitAll(root);
		const path = stateFilePath(root);
		runtimeState.updateState(path, (state) => {
			state.feature = {
				id: "F001",
				name: "Demo",
				route: "feature",
				phase: "implement",
				tasks: ["a.ts", "b.ts"].map((file, i) => ({
					id: `T0${i + 1}`,
					title: file,
					reqs: ["REQ-1"],
					files: [file],
					depends: [],
					done: false,
				})),
			};
			state.task = {
				...first,
				phase: "blocked",
				blockedFrom: "code",
				reviewStatus: "failed",
				reviewAttempts: 2,
			};
		});
		expect(startNextTask(root, "s2")).toContain("T02");
		writeFileSync(join(root, "b.ts"), "independent\n");
		commitAll(root);
		runtimeState.updateState(path, (state) => {
			delete state.task;
		});
		resume(root, "T01");
		const restored = readState(path).task;
		if (!restored) throw new Error("missing task");
		expect(
			filesOutsideScope(root, restored, readProjectConfig(root).paths),
		).toEqual(["shared.ts"]);
		expect(writeReviewDiff(root, restored)).toBeUndefined();
		const patch = readFileSync(join(root, reviewDiffFile), "utf8");
		expect(patch).toContain("+rejected");
		expect(patch).not.toContain("independent");
	});

	test("B4 REQ-1: resuming preserves rejected commits in the review diff", () => {
		writeFileSync(join(root, "a.ts"), "original\n");
		commitAll(root);
		const task = newTask(root, { id: "F001-T01", files: ["a.ts"] });
		writeFileSync(join(root, "a.ts"), "rejected\n");
		commitAll(root);
		writeFileSync(join(root, "b.ts"), "independent\n");
		commitAll(root);
		expect(writeReviewDiff(root, resumeParked(task))).toBeUndefined();
		const patch = readFileSync(join(root, reviewDiffFile), "utf8");
		expect(patch).toContain("+rejected");
		expect(patch).not.toContain("independent");
	});

	test("Bug 8b: resume excludes intervening commits from scope and review but keeps local task edits", () => {
		writeFileSync(join(root, "a.ts"), "original\n");
		commitAll(root);
		writeFileSync(join(root, "draft.ts"), "prior\n");
		const files = ["a.ts", "draft.ts"];
		const task = newTask(root, { id: "F001-T01", files });
		writeFileSync(join(root, "draft.ts"), "revised\n");
		writeFileSync(join(root, "a.ts"), "unfinished\n");
		writeFileSync(join(root, "b.ts"), "other task\n");
		git(root, "add", "b.ts");
		git(root, "commit", "-qm", "T02");
		writeFileSync(join(root, "c.ts"), "in progress\n");
		const restored = resumeParked(task);
		const { paths } = readProjectConfig(root);
		expect(filesOutsideScope(root, restored, paths)).toEqual([]);
		expect(restored.baseChanges).toEqual({
			...task.baseChanges,
			"c.ts": hashFile(join(root, "c.ts")),
		});
		expect(writeReviewDiff(root, restored)).toBeUndefined();
		const patch = readFileSync(join(root, reviewDiffFile), "utf8");
		expect(patch).toContain("+unfinished");
		expect(patch).not.toContain("b.ts");
	});

	test("status and doctor report the escalation of a parked task", () => {
		const feature = {
			id: "F001",
			name: "Demo",
			route: "feature",
			phase: "implement",
			dir: "F001-demo",
			tasks: [
				{
					id: "T01",
					title: "T01",
					reqs: ["REQ-1"],
					files: [],
					depends: [],
					done: false,
					blockedTask: {
						id: "F001-T01",
						phase: "blocked",
						blockedFrom: "code",
						reqs: ["REQ-1"],
						baseTestSnapshots: {},
						lockedTests: {},
					},
				},
			],
		};
		writeAtomic(
			stateFilePath(root),
			`${JSON.stringify({ attempts: {}, feature })}\n`,
		);
		const file = taskEscalation(
			readState(stateFilePath(root)).feature,
			"F001-T01",
		);
		mkdirSync(join(root, file, ".."), { recursive: true });
		writeFileSync(join(root, file), "# stuck\n");
		expect(statusReport(root)).toContain(`Stuck: read ${file}`);
		expect(doctor(root).lines.join("\n")).toContain(`${file} exists`);
	});

	test("resume names the full id, and never touches an open or closing task", () => {
		const task = (id: string, phase: string) => ({
			id,
			phase,
			...(phase === "blocked" && { blockedFrom: "code" }),
			reqs: [],
			baseTestSnapshots: {},
			lockedTests: {},
		});
		const planTask = (id: string) => ({
			id,
			title: id,
			reqs: [],
			files: [],
			depends: [],
			done: false,
		});
		const seed = (current: ReturnType<typeof task>) =>
			writeAtomic(
				stateFilePath(root),
				`${JSON.stringify({
					attempts: { s1: [new Date().toISOString()] },
					feature: {
						id: "F001",
						name: "Demo",
						route: "feature",
						phase: "implement",
						tasks: [
							{ ...planTask("T01"), blockedTask: task("F001-T01", "blocked") },
							planTask("T02"),
						],
					},
					task: current,
				})}\n`,
			);
		seed(task("F001-T02", "code"));
		expect(() => resume(root)).toThrow("F001-T02 is in progress");
		expect(readState(stateFilePath(root)).attempts).not.toEqual({});
		seed(task("F001-T02", "done"));
		expect(() => resume(root, "F001-T01")).toThrow("not closed yet");
		expect(readState(stateFilePath(root)).task?.id).toBe("F001-T02");
		seed(task("F001-T02", "blocked"));
		expect(resume(root, "F001-T01")).toContain("task F001-T01 is back");
	});

	test("resuming CODE keeps relocked tests and leaves deleted tests unlocked", () => {
		const own = "a".repeat(64);
		const later = "b".repeat(64);
		const planTask = (id: string, done: boolean) => ({
			id,
			title: id,
			reqs: [],
			files: [],
			depends: [],
			done,
		});
		writeAtomic(
			stateFilePath(root),
			`${JSON.stringify({
				attempts: {},
				feature: {
					id: "F001",
					name: "Demo",
					route: "feature",
					phase: "implement",
					tasks: [
						{
							...planTask("T01", false),
							blockedTask: {
								id: "F001-T01",
								phase: "blocked",
								blockedFrom: "code",
								reqs: [],
								baseTestSnapshots: {},
								lockedTests: { "test/t01.test.ts": own },
							},
						},
						planTask("T02", true),
					],
				},
				task: {
					id: "F001-T02",
					phase: "done",
					reqs: [],
					baseTestSnapshots: {
						"test/t01.test.ts": later,
						"test/deleted.test.ts": later,
					},
					lockedTests: { "test/t02.test.ts": later },
				},
			})}\n`,
		);
		expect(resume(root, "T01")).toContain("task F001-T01 is back");
		expect(readState(stateFilePath(root)).task?.lockedTests).toEqual({
			"test/t01.test.ts": own,
			"test/t02.test.ts": later,
		});
	});

	test("a resumed task keeps the tests of every task finished while it waited", () => {
		const hash = (letter: string) => letter.repeat(64);
		const planTask = (id: string, done: boolean) => ({
			id,
			title: id,
			reqs: [],
			files: [],
			depends: [],
			done,
		});
		const blocked = (id: string, lockedTests: Record<string, string>) => ({
			id,
			phase: "blocked",
			blockedFrom: "code",
			reqs: [],
			baseTestSnapshots: {},
			lockedTests,
		});
		// T03 started after T02 finished, so both tests were locked at its start.
		const inherited = {
			"test/t01.test.ts": hash("a"),
			"test/t02.test.ts": hash("b"),
		};
		const older = { "test/old.test.ts": hash("e") };
		const edited = { "test/old.test.ts": hash("f") };
		writeAtomic(
			stateFilePath(root),
			`${JSON.stringify({
				attempts: {},
				feature: {
					id: "F001",
					name: "Demo",
					route: "feature",
					phase: "implement",
					tasks: [
						{
							...planTask("T01", false),
							blockedTask: {
								...blocked("F001-T01", {
									...older,
									"test/t01.test.ts": hash("a"),
								}),
								baseTestSnapshots: older,
							},
						},
						planTask("T02", true),
						planTask("T03", false),
					],
				},
				task: {
					...blocked("F001-T03", { ...inherited, ...edited }),
					baseTestSnapshots: { ...inherited, ...older },
				},
			})}\n`,
		);
		expect(resume(root, "T01")).toContain("task F001-T01 is back");
		const state = readState(stateFilePath(root));
		// T03 edited the older test and holds its lock.
		expect(state.task?.lockedTests).toEqual({
			"test/t01.test.ts": hash("a"),
			"test/t02.test.ts": hash("b"),
		});
		expect(state.feature?.tasks?.[2]?.blockedTask?.id).toBe("F001-T03");

		// T01 finishes with an edited test and a baseline lock for a pending test.
		const { feature, task } = state;
		if (!feature?.tasks?.[0] || !task) throw new Error("Expected task T01");
		feature.tasks[0].done = true;
		task.phase = "done";
		task.baseTestSnapshots = { "test/draft.test.ts": hash("d") };
		task.lockedTests = {
			"test/t01.test.ts": hash("c"),
			"test/draft.test.ts": hash("d"),
		};
		writeAtomic(stateFilePath(root), `${JSON.stringify(state)}\n`);

		expect(resume(root, "T03")).toContain("task F001-T03 is back at step code");
		expect(readState(stateFilePath(root)).task?.lockedTests).toEqual({
			...edited,
			"test/t01.test.ts": hash("c"),
			"test/t02.test.ts": hash("b"),
		});
	});

	test("accepts the feature prefix of a task id in any case", () => {
		writeAtomic(
			stateFilePath(root),
			`${JSON.stringify({
				attempts: {},
				feature: {
					id: "F001",
					name: "Demo",
					route: "feature",
					phase: "implement",
				},
				task: {
					id: "F001-T01",
					phase: "blocked",
					blockedFrom: "code",
					reqs: [],
					baseTestSnapshots: {},
					lockedTests: {},
				},
			})}\n`,
		);
		expect(resume(root, "f001-T01")).toContain("task F001-T01 is back");
	});

	test("rechecks the task that changed after the first read", () => {
		const task = (phase: string) => ({
			id: "F001-T02",
			phase,
			...(phase === "blocked" && { blockedFrom: "code" }),
			reqs: [],
			baseTestSnapshots: {},
			lockedTests: {},
		});
		const seed = (phase: string) =>
			writeAtomic(
				stateFilePath(root),
				`${JSON.stringify({
					attempts: {},
					feature: {
						id: "F001",
						name: "Demo",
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
								blockedTask: { ...task("blocked"), id: "F001-T01" },
							},
							{
								id: "T02",
								title: "T02",
								reqs: [],
								files: [],
								depends: [],
								done: false,
							},
						],
					},
					task: task(phase),
				})}\n`,
			);
		seed("blocked");
		const stale = readState(stateFilePath(root));
		// The blocked task passed review and waits to close before the update.
		seed("done");
		const read = spyOn(runtimeState, "readState").mockReturnValueOnce(stale);
		try {
			expect(() => resume(root)).toThrow("not closed yet");
		} finally {
			read.mockRestore();
		}
		const state = readState(stateFilePath(root));
		expect(state.task).toMatchObject({ id: "F001-T02", phase: "done" });
		expect(state.feature?.tasks?.[0]?.blockedTask?.id).toBe("F001-T01");
	});

	test("is harmless when nothing is stuck", () => {
		expect(resume(root)).toContain("nothing is stuck");
	});

	test("resuming a parked TEST task keeps its own baseline and refreshes the finished task's tests", () => {
		const hash = (letter: string) => letter.repeat(64);
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(join(root, "test", "a.test.ts"), "// REQ-1\n");
		writeFileSync(join(root, "test", "b.test.ts"), "// REQ-2\n");
		writeFileSync(join(root, "test", "c.test.ts"), "// REQ-3\n");
		writeFileSync(join(root, "test", "d.test.ts"), "// REQ-4\n");
		const planTask = (id: string, done: boolean) => ({
			id,
			title: id,
			reqs: [],
			files: [],
			depends: [],
			done,
		});
		writeAtomic(
			stateFilePath(root),
			`${JSON.stringify({
				attempts: {},
				feature: {
					id: "F001",
					name: "Demo",
					route: "feature",
					phase: "implement",
					tasks: [
						{
							...planTask("T01", false),
							blockedTask: {
								id: "F001-T01",
								phase: "blocked",
								blockedFrom: "review",
								reviewFingerprint: null,
								reqs: [],
								baseTestSnapshots: {},
								lockedTests: { "test/a.test.ts": hash("a") },
							},
						},
						planTask("T02", true),
						planTask("T03", false),
					],
				},
				task: {
					id: "F001-T03",
					phase: "blocked",
					blockedFrom: "test",
					reqs: ["REQ-4"],
					baseTestSnapshots: {
						"test/a.test.ts": hash("d"),
						"test/b.test.ts": hash("b"),
					},
					baseTestReqs: { "test/b.test.ts": { "REQ-1": 1 } },
					lockedTests: {},
				},
			})}\n`,
		);

		expect(resume(root, "T01")).toContain(
			"task F001-T01 is back at step review",
		);
		const resumedT01 = readState(stateFilePath(root));
		expect(resumedT01.task?.phase).toBe("review");
		expect(resumedT01.feature?.tasks?.[2]?.blockedTask?.id).toBe("F001-T03");

		// Finish T01 with a new test file c.test.ts, then resume the parked TEST-blocked T03.
		const doneState = readState(stateFilePath(root));
		if (doneState.feature?.tasks?.[0]) doneState.feature.tasks[0].done = true;
		if (doneState.task) {
			const parkedTest = "test/d.test.ts";
			const parkedHash = hashFile(join(root, parkedTest));
			doneState.task.phase = "done";
			doneState.task.baseTestSnapshots[parkedTest] = parkedHash;
			doneState.task.lockedTests = {
				"test/a.test.ts": hashFile(join(root, "test", "a.test.ts")),
				"test/c.test.ts": hashFile(join(root, "test", "c.test.ts")),
				[parkedTest]: parkedHash,
			};
		}
		writeAtomic(stateFilePath(root), `${JSON.stringify(doneState)}\n`);

		expect(resume(root, "T03")).toContain("task F001-T03 is back at step test");
		const resumedT03 = readState(stateFilePath(root));
		expect(resumedT03.task?.phase).toBe("test");
		expect(resumedT03.task?.lockedTests).toEqual({});
		expect(resumedT03.task?.baseTestSnapshots).toEqual({
			"test/a.test.ts": hashFile(join(root, "test", "a.test.ts")),
			"test/b.test.ts": hash("b"),
			"test/c.test.ts": hashFile(join(root, "test", "c.test.ts")),
		});
		expect(resumedT03.task?.baseTestReqs).toEqual({
			"test/a.test.ts": { "REQ-1": 1 },
			"test/b.test.ts": { "REQ-1": 1 },
			"test/c.test.ts": { "REQ-3": 1 },
		});
	});
});

test("feedback CLI appends a single line to an existing project", async () => {
	const cli = async (message: string) =>
		(await runCli(root, ["feedback", message])).code;
	expect(await cli("  \n")).toBe(2);
	const feedback = join(root, "trume", "FEEDBACK.md");
	expect(existsSync(feedback)).toBe(false);
	expect(await cli("The spec gate needs an example.")).toBe(0);
	const initial = readFileSync(feedback, "utf8");
	expect(await cli("Add a review example.\r\nUse a diff.")).toBe(0);
	expect(readFileSync(feedback, "utf8")).toBe(
		`${initial}- Add a review example. Use a diff.\n`,
	);
});

describe("statusReport", () => {
	test("reports only skills meeting both thresholds and omits audit details", () => {
		const record = (event: object) =>
			appendLog(root, "audit.jsonl", { reason: "private output", ...event });
		record({ action: "verify-retry", skill: "tdd", sessionId: "a" });
		record({ action: "scope-warning", skill: "tdd", sessionId: "a" });
		record({
			event: "tool-pre",
			decision: "allow",
			skill: "tdd",
			sessionId: "b",
		});
		record({ action: "reopen-test", skill: "tdd" });
		record({ action: "review-fail", skill: "review", sessionId: "a" });
		record({ action: "review-fail", skill: "review", sessionId: "b" });
		record({ action: "review-fail" });
		expect(statusReport(root)).not.toContain("should be reviewed");
		record({
			event: "tool-pre",
			decision: "block",
			skill: "tdd",
			sessionId: "b",
		});
		const expected =
			"Skill tdd should be reviewed (4 signals across 2 sessions).";
		expect(statusReport(root)).toContain(expected);
		expect(statusReport(root)).not.toContain("private output");
		installMissingAgents(root);
		expect(doctor(root)).toMatchObject({ ok: true });
		expect(doctor(root).lines).toContain(expected);
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"skillSignals:\n  minSignals: 5\n  minSessions: 2\n",
		);
		expect(statusReport(root)).not.toContain("should be reviewed");
	});

	test("REQ-1 names a damaged overlay file and still reports the rest", () => {
		const overlays = join(root, "trume", "overlays");
		mkdirSync(overlays);
		writeFileSync(join(overlays, "skill--tdd.json"), "<<<<<<< HEAD\n{}\n");
		const report = statusReport(root);
		expect(report).toContain("skill--tdd.json is not a valid overlay");
		expect(report).toContain("Gate levels:");
	});

	test("shows task, gate levels, overrides and escalation", async () => {
		seedBlocked();
		expect(await runCli(root, ["override", "guard"])).toMatchObject({
			code: 2,
			stderr: expect.stringContaining("Gate: verify, tdd, lock, system."),
		});
		expect(
			(await runCli(root, ["override", "lock", "--for", "bad"])).code,
		).toBe(2);
		expect(
			await runCli(root, ["override", "lock", "--for", "1h"]),
		).toMatchObject({
			code: 0,
			stdout: expect.stringContaining("opened gate lock"),
		});
		const report = statusReport(root);
		expect(report).toContain("T01");
		expect(report).toContain("lock: shadow");
		expect(report).toContain("verify: hard");
		expect(report).toContain("escalation.md");
		expect(
			(await runCli(root, ["override", "lock", "--off"])).stdout,
		).toContain("locked gate lock again");
		expect(
			(await runCli(root, ["override", "lock", "--off"])).stdout,
		).toContain("gate lock is not open");
		expect(
			(await runCli(root, ["override", "lock", "--task"])).stdout,
		).toContain("until task T01 is done");
		expect((await runCli(root, ["status", "extra"])).code).toBe(2);
	});

	test("shows an expired override as closed without changing state or audit", () => {
		seedBlocked();
		setOverride(root, "lock", { ms: 3_600_000 }, "cli", Date.now() - 7_200_000);
		const files = [stateFilePath(root), join(root, ".trume", "audit.jsonl")];
		const before = files.map((file) => readFileSync(file));
		const report = statusReport(root);
		expect(report).toContain("lock: hard");
		expect(report).not.toContain("opened by the user");
		expect(files.map((file) => readFileSync(file))).toEqual(before);
	});

	test("shows the next backlog feature when no task is open", () => {
		expect(statusReport(root)).toContain("No trume task is open");
		mkdirSync(join(root, "trume", "00-baseline"));
		writeFileSync(join(root, inputBacklog), "## Features\n- F001 Login\n");
		expect(statusReport(root)).toContain("Next backlog feature: F001 Login");
	});
});

describe("doctor", () => {
	test.each(["main checkout", "task worktree"])(
		"reports a local blocked task without an escalation in a multi %s",
		async (checkout) => {
			writeFileSync(join(root, "trume", "project.yaml"), "execution: multi\n");
			installMissingAgents(root);
			seedBlocked();
			rmSync(escalation());
			if (checkout === "task worktree")
				runtimeState.updateState(stateFilePath(root), (state) => {
					state.parent = { root: tmpdir(), branch: "feat/x", task: "T01" };
				});
			const result = await runCli(root, ["doctor"]);
			expect(result.code).toBe(1);
			expect(result.stdout).toContain(
				"Task T01 is blocked; run trume resume T01.",
			);
			expect(result.stdout).not.toContain("No stuck task");
		},
	);

	test("reports missing state for an unmerged reservation without editing locks", async () => {
		writeFileSync(join(root, "trume", "project.yaml"), "execution: multi\n");
		installMissingAgents(root);
		const locks = join(root, ".trume", "locks.json");
		const worktree = join(root, "missing-worktree");
		writeFileSync(
			locks,
			JSON.stringify({
				T01: { worktree, files: [], branch: "feat/x-T01" },
				T02: { worktree, files: [], branch: "feat/x-T02", merged: true },
			}),
		);
		const before = readFileSync(locks, "utf8");
		const legacyOverlay = join(root, ".trume", "overlays", "skill--tdd.json");
		const overlay = JSON.stringify({ base: "# Bundled", content: "# Local" });
		mkdirSync(join(root, ".trume", "overlays"));
		writeFileSync(legacyOverlay, overlay);
		appendLog(root, "audit.jsonl", {
			action: "verify-retry",
			skill: "tdd",
			sessionId: "a",
		});

		const result = await runCli(root, ["doctor"]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain(
			`Task T01 is missing ${stateFilePath(worktree)}`,
		);
		expect(result.stdout).toContain(
			"remove the T01 entry from .trume/locks.json",
		);
		expect(result.stdout).not.toContain("Task T02");
		expect(readFileSync(locks, "utf8")).toBe(before);
		expect(readFileSync(legacyOverlay, "utf8")).toBe(overlay);
		expect(existsSync(join(root, "trume", "overlays"))).toBe(false);
	});

	test("reports blocked worktrees and corrupt worktree metadata", async () => {
		writeFileSync(
			join(root, "trume", "project.yaml"),
			"execution: multi\ncommands:\n  test: bun test\n",
		);
		installMissingAgents(root);
		const worktree = join(root, "wt-T01");
		const locks = join(root, ".trume", "locks.json");
		mkdirSync(join(worktree, ".trume"), { recursive: true });
		writeAtomic(
			stateFilePath(worktree),
			`${JSON.stringify({
				attempts: {},
				parent: { root, branch: "feat/x", task: "T01" },
				task: {
					id: "T01",
					phase: "blocked",
					blockedFrom: "code",
					reqs: [],
					baseTestSnapshots: {},
					lockedTests: {},
					reviewAttempts: 3,
				},
			})}\n`,
		);
		const brokenTree = join(root, "wt-T02");
		mkdirSync(join(brokenTree, ".trume"), { recursive: true });
		writeFileSync(stateFilePath(brokenTree), "{not json");
		writeAtomic(
			locks,
			`${JSON.stringify({
				T02: { files: [], worktree: brokenTree, branch: "feat/x-T02" },
				T01: { files: [], worktree, branch: "feat/x-T01" },
			})}\n`,
		);
		const badState = await runCli(root, ["doctor"]);
		writeFileSync(locks, "{not json");
		const badLocks = await runCli(root, ["doctor"]);
		expect([badState.code, badLocks.code]).toEqual([1, 1]);
		expect([badState.stderr, badLocks.stderr]).toEqual(["", ""]);
		expect(badState.stdout).toContain(
			`✗ ${stateFilePath(brokenTree)} is broken`,
		);
		expect(badState.stdout).toContain(`Task T01 is blocked in ${worktree}`);
		expect(badLocks.stdout).toContain("✗ .trume/locks.json is broken");
		expect(badLocks.stdout).toContain("✓ No stale state lock");
	});

	test("passes on a healthy project with synced agents", async () => {
		installMissingAgents(root);
		const result = doctor(root);
		expect(result.ok).toBe(true);
		expect(result.lines.every((line) => !line.startsWith("✗"))).toBe(true);
		expect((await runCli(root, ["doctor"])).code).toBe(0);
	});

	test("reports drifted agents, stale lock, escalation and a bad state file", async () => {
		installMissingAgents(root);
		writeFileSync(join(root, ".claude", "agents", "reviewer.md"), "old\n");
		writeFileSync(`${stateFilePath(root)}.lock`, "");
		const old = new Date(Date.now() - staleLockMs - 1_000);
		utimesSync(`${stateFilePath(root)}.lock`, old, old);
		writeFileSync(escalation(), "# stuck\n");
		writeFileSync(stateFilePath(root), "{not json");
		const result = await runCli(root, ["doctor"]);
		expect(result).toMatchObject({ code: 1, stderr: "" });
		expect(result.stdout).toContain("trume init");
		expect(result.stdout).toContain("state.json.lock");
		expect(result.stdout).toContain("trume resume");
		expect(result.stdout).toContain(".trume/state.json is broken");
	});

	test("reports a stale task worktree lock", () => {
		installMissingAgents(root);
		const lock = join(root, ".trume", "worktrees.lock");
		writeFileSync(lock, "");
		const old = new Date(Date.now() - staleWorktreeLockMs - 1_000);
		utimesSync(lock, old, old);
		const result = doctor(root);
		expect(result.ok).toBe(false);
		expect(result.lines.join("\n")).toContain(".trume/worktrees.lock");
	});

	test("REQ-1 the lock of a killed hook does not block the next one", async () => {
		const lock = `${stateFilePath(root)}.lock`;
		mkdirSync(join(root, ".trume"), { recursive: true });
		const { pid } = spawnSync(process.execPath, ["--version"]);
		for (const [owner, seconds] of [
			[`${hostname()}\n${pid}`, 0],
			// Killed before it wrote its name.
			["", 10],
			// Another process got the pid of the killed hook.
			[`${hostname()}\n${process.pid}`, 7_200],
		] as const) {
			rmSync(stateFilePath(root), { force: true });
			writeFileSync(lock, owner);
			const written = new Date(Date.now() - seconds * 1_000);
			utimesSync(lock, written, written);
			const started = Date.now();
			expect((await runCli(root, ["fix", "Typo"])).code).toBe(0);
			expect(Date.now() - started).toBeLessThan(5_000);
			expect(existsSync(lock)).toBe(false);
		}
	});

	test("reports a state lock held right now as busy, not stale", () => {
		installMissingAgents(root);
		writeFileSync(`${stateFilePath(root)}.lock`, "");
		const result = doctor(root);
		expect(result.ok).toBe(true);
		const text = result.lines.join("\n");
		expect(text).toContain("State is busy");
		expect(text).not.toContain("left over");
	});

	test("reports a broken project.yaml without throwing", async () => {
		writeFileSync(join(root, "trume", "project.yaml"), "gates:\n  tdd: off\n");
		const result = doctor(root);
		expect(result.ok).toBe(false);
		expect(result.lines.join("\n")).toContain("gates.tdd");
		expect((await runCli(root, ["doctor"])).code).toBe(1);
	});
});

describe("skill lessons", () => {
	const lessonLine = (ts: string, skill: string, feature?: string) =>
		`- ${ts} skill:${skill}${feature ? ` feature:${feature}` : ""} | cue: a | lesson: b | evidence: c\n`;
	const writeLessons = (...lines: string[]) =>
		writeFileSync(
			join(root, "trume", "FEEDBACK.md"),
			`# trume feedback\n\n${lines.join("")}`,
		);
	const flag = "Skill tdd should be reviewed (2 lessons across 2 features).";

	test("flags a skill with lessons from two features", () => {
		writeLessons(
			lessonLine("2026-01-01T00:00:00.000Z", "tdd", "F001"),
			lessonLine("2026-01-02T00:00:00.000Z", "tdd", "F002"),
			lessonLine("2026-01-01T00:00:00.000Z", "review", "F001"),
			lessonLine("2026-01-02T00:00:00.000Z", "review", "F002"),
		);
		expect(statusReport(root)).toContain(flag);
		expect(
			doctor(root).lines.filter((line) => line.includes("lessons across")),
		).toEqual([
			"Skill review should be reviewed (2 lessons across 2 features).",
			flag,
		]);
		expect(doctor(root).lines).toContain(flag);
		mkdirSync(join(root, ".trume/overlays"));
		writeFileSync(join(root, ".trume/overlays/skill--tdd.json"), "{invalid");
		expect(doctor(root).lines).toContain(flag);
	});

	test("does not flag lessons from one feature or without a feature", () => {
		writeLessons(
			lessonLine("2026-01-01T00:00:00.000Z", "tdd", "F001"),
			lessonLine("2026-01-02T00:00:00.000Z", "tdd", "F001"),
			lessonLine("2026-01-03T00:00:00.000Z", "tdd"),
		);
		expect(statusReport(root)).not.toContain("Skill tdd should be reviewed");
		expect(doctor(root).lines.join("\n")).not.toContain(
			"Skill tdd should be reviewed",
		);
	});

	test("doctor reports a broken state file when a lesson exists", () => {
		writeLessons(lessonLine("2026-01-01T00:00:00.000Z", "tdd"));
		writeFileSync(stateFilePath(root), "{not json");
		const result = doctor(root);
		expect(result.ok).toBe(false);
		expect(result.lines.join("\n")).toContain(".trume/state.json is broken");
	});

	test("counts only lessons since the overlay was applied", () => {
		const lesson = (ts: string, feature: string): SkillLesson => ({
			ts,
			skill: "tdd",
			feature,
			cue: "a",
			lesson: "b",
			evidence: "c",
		});
		const lessons = [
			lesson("2026-01-01T00:00:00.000Z", "F001"),
			lesson("2026-03-01T00:00:00.000Z", "F002"),
			lesson("2026-02-01T00:00:00.000Z", "F003"),
		];
		const since = (appliedAt: string) =>
			skillLessonReport(lessons, () => appliedAt);
		expect(since("2026-02-01T00:00:00.000Z")).toEqual([flag]);
		expect(since("2026-02-15T00:00:00.000Z")).toEqual([]);
	});
});

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeToEvent } from "../src/adapters/claude.ts";
import {
	characterizationGuard,
	inventoryFile,
} from "../src/core/characterize.ts";
import {
	closeWork,
	startBacklogFeature,
	startFeature,
	startFix,
} from "../src/core/feature.ts";
import { featureTaskStop, startNextTask } from "../src/core/feature-tasks.ts";
import * as gitCommands from "../src/core/git.ts";
import { inputBacklog } from "../src/core/inputs.ts";
import { stagePath } from "../src/core/layout.ts";
import { parsePlan } from "../src/core/plan.ts";
import { readProjectConfig } from "../src/core/project.ts";
import { resume, statusReport } from "../src/core/project-commands.ts";
import { handleSubagentStart, handleSubagentStop } from "../src/core/review.ts";
import * as reviewDiff from "../src/core/review-diff.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { filesOutsideScope } from "../src/core/task-changes.ts";
import * as taskLocks from "../src/core/task-locks.ts";
import {
	blockedWorktrees,
	dropFeatureLocks,
	filesOfOtherTasks,
	multiTaskLine,
	readLocks,
	updateLocks,
} from "../src/core/task-locks.ts";
import {
	acceptSyncedTests,
	hashFile,
	reopenTest,
} from "../src/core/test-lock.ts";
import { suiteFingerprint } from "../src/core/test-runner.ts";
import { verifyStop } from "../src/core/verify.ts";
import { startTaskWorktree } from "../src/core/worktree.ts";
import { mergeTaskWorktree } from "../src/core/worktree-merge.ts";
import { pruneMergedWorktrees } from "../src/core/worktree-prune.ts";
import { guard } from "../src/hooks/guard.ts";
import { initProject } from "../src/install/init.ts";
import claudePreTool from "./fixtures/claude-code/PreToolUse-subagent.json";
import { runCli } from "./fixtures/cli.ts";
import { git } from "./fixtures/git.ts";
import { layeredLoginPlan } from "./fixtures/plan.ts";

const {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} = fs;

let temp: string;
let root: string;
const task = (id: string, files: string[]) => ({
	id,
	title: id,
	reqs: ["REQ-1"],
	files,
	depends: [],
	done: false,
});

beforeEach(() => {
	// trume commits in the worktree with the user's identity; CI has none.
	process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "t";
	process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL =
		"t@example.test";
	temp = mkdtempSync(join(tmpdir(), "trume-worktree-"));
	root = join(temp, "app");
	mkdirSync(join(root, "trume"), { recursive: true });
	mkdirSync(join(root, "src"));
	writeFileSync(
		join(root, "trume", "project.yaml"),
		'execution: multi\ncommands:\n  test: node -e "process.exit(0)"\n',
	);
	writeFileSync(join(root, ".gitignore"), ".trume/\n");
	for (const name of ["a.js", "b.js"]) {
		writeFileSync(join(root, "src", name), "export {};\n");
	}
	git(root, "init", "--quiet", "-b", "feat");
	git(root, "add", ".");
	git(root, "commit", "--quiet", "-m", "seed");
	mkdirSync(join(root, ".trume"));
	writeFileSync(
		stateFilePath(root),
		JSON.stringify({
			attempts: {},
			feature: {
				id: "F001",
				name: "Demo",
				route: "feature",
				phase: "implement",
				tasks: [
					task("T01", ["src/a.js"]),
					task("T02", ["src/b.js"]),
					task("T03", ["src/a.js"]),
				],
			},
		}),
	);
});

afterEach(() => {
	git(root, "worktree", "prune");
	rmSync(temp, { recursive: true, force: true });
});

test("D4: REQ-1 stale migration worktrees cannot bypass a new plan", () => {
	const path = stateFilePath(root);
	const planned = task("T01", ["src/a.js"]);
	const assign = (phase: "plan" | "implement", unit: string) =>
		updateState(path, (state) => {
			if (!state.feature) throw new Error("Expected a feature");
			state.feature.phase = phase;
			state.feature.tasks = [planned];
			state.feature.migrationUnits = [unit];
			state.feature.legacyVersion =
				phase === "plan" ? undefined : "a".repeat(64);
		});
	assign("implement", "bill");
	const child = startTaskWorktree(root, "T01");
	const previous = readState(stateFilePath(child.path));
	writeFileSync(join(child.path, "src/a.js"), "export const bill = 1;\n");
	for (const [phase, unit] of [
		["plan", "bill"],
		["implement", "tax"],
	] as const) {
		assign(phase, unit);
		expect(mergeTaskWorktree(child.path, previous, planned)).toContain(
			"parent plan",
		);
		expect(git(root, "log", "-1", "--format=%s")).toBe("seed");
	}
	assign("plan", "tax");
	closeWork(root);
	expect(startFeature(root, "Demo").phase).toBe("plan");
	expect(readLocks(root).T01).toBeUndefined();
	assign("implement", "tax");
	expect(startTaskWorktree(root, "T01")).toEqual(child);
	expect(readState(stateFilePath(child.path))).toMatchObject({
		feature: { migrationUnits: ["tax"] },
		task: { phase: "test" },
	});
}, 30_000);

test("a backlog pause restores reservations and leaves running worktree tasks intact", async () => {
	const backlog = join(root, inputBacklog);
	mkdirSync(dirname(backlog), { recursive: true });
	writeFileSync(backlog, "- [ ] F001 Demo\n");
	writeFileSync(
		join(root, "trume/project.yaml"),
		"execution: multi\ncommands:\n  test: node red.test.cjs\n",
	);
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("Expected a feature");
	const spec = join(root, stagePath(feature, "spec"));
	mkdirSync(dirname(spec), { recursive: true });
	writeFileSync(spec, "## Requirements\n\n- REQ-1: Demo\n");
	writeFileSync(join(root, "red.test.cjs"), "// REQ-1\nprocess.exit(0);\n");
	git(root, "add", "trume", "red.test.cjs");
	git(root, "commit", "-qm", "prepare backlog feature");
	updateState(stateFilePath(root), (state) => {
		if (!state.feature) throw new Error("Expected a feature");
		state.feature.testReqs = { "red.test.cjs": ["REQ-1"] };
		const third = state.feature.tasks?.find(({ id }) => id === "T03");
		if (third) third.files = ["src/c.js"];
	});
	const first = startTaskWorktree(root, "T01");
	const second = startTaskWorktree(root, "T02");
	const removed = startTaskWorktree(root, "T03");
	writeFileSync(
		join(first.path, "red.test.cjs"),
		"// REQ-1\nprocess.exit(1);\n",
	);
	expect(
		await verifyStop(
			{
				cli: "claude",
				kind: "stop",
				sessionId: "tester",
				cwd: first.path,
				stopHookActive: false,
			},
			first.path,
		),
	).toMatchObject({ reason: expect.stringContaining("fail as expected") });
	const firstState = readState(stateFilePath(first.path));
	const secondState = readState(stateFilePath(second.path));
	expect(firstState.task?.phase).toBe("code");
	expect(secondState.task?.phase).toBe("test");
	const { T01, T02 } = readLocks(root);
	if (!T01 || !T02) throw new Error("Expected both worktree reservations");
	expect(closeWork(root)).toContain("paused feature F001");
	expect(readLocks(root)).toEqual({});
	git(root, "worktree", "remove", "--force", removed.path);
	const kept = {
		files: ["src/a.js"],
		worktree: join(temp, "app.F002-T01"),
		branch: "trume/F002-T01",
		merged: true,
	};
	updateLocks(root, (locks) => {
		locks.T01 = kept;
	});
	expect(startFeature(root, "Demo")).toMatchObject({
		id: "F001",
		phase: "implement",
	});
	expect(readLocks(root)).toEqual({ T01, T02, [kept.branch]: kept });
	expect(readState(stateFilePath(first.path))).toEqual(firstState);
	expect(readState(stateFilePath(second.path))).toEqual(secondState);
	expect(() => startTaskWorktree(root, "T01")).toThrow("already running");
	expect(startTaskWorktree(root, "T03")).toEqual(removed);
}, 30_000);

test("prunes generated skills under a nested project with brackets in its Git path", () => {
	const nested = join(root, "apps", "caf\u00e9 [web]");
	mkdirSync(join(nested, "trume"), { recursive: true });
	writeFileSync(join(nested, "trume/project.yaml"), "execution: multi\n");
	git(root, "config", "core.quotePath", "true");
	git(root, "add", "apps");
	git(root, "commit", "-qm", "seed nested project");
	mkdirSync(join(nested, ".trume"));
	writeFileSync(stateFilePath(nested), readFileSync(stateFilePath(root)));
	const worktree = startTaskWorktree(nested, "T01");
	const installed = join(worktree.path, ".claude/skills/trume-tdd/SKILL.md");
	mkdirSync(dirname(installed), { recursive: true });
	writeFileSync(installed, "installed\n");
	updateLocks(nested, (locks) => {
		const reservation = locks.T01;
		if (reservation) reservation.merged = true;
	});
	expect(pruneMergedWorktrees(nested)).toEqual(["T01"]);
	expect(existsSync(worktree.path)).toBe(false);
}, 30_000);

test.each(["done", "feature", "next", "fix"] as const)(
	"%s directs a task worktree back to the main checkout",
	(command) => {
		const { path } = startTaskWorktree(root, "T01");
		const before = readState(stateFilePath(path));
		const actions = {
			done: () => closeWork(path),
			feature: () => startFeature(path, "Other feature"),
			next: () => startBacklogFeature(path),
			fix: () => startFix(path, "Other fix"),
		};
		expect(actions[command]).toThrow(`main checkout (${root})`);
		expect(readState(stateFilePath(path))).toEqual(before);
	},
	30_000,
);

test("REQ-3 reopening TEST carries a revised TC and checklist for the same REQ into the parent", () => {
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	const spec = join(root, stagePath(feature, "spec"));
	const plan = join(root, stagePath(feature, "plan"));
	mkdirSync(dirname(spec), { recursive: true });
	mkdirSync(dirname(plan), { recursive: true });
	writeFileSync(spec, "## Requirements\n- REQ-1: Login\n");
	writeFileSync(plan, layeredLoginPlan.replaceAll("TC-1", "TC-2"));
	git(root, "add", "trume");
	git(root, "commit", "-qm", "revise login test case");
	const [original] = parsePlan(layeredLoginPlan, ["REQ-1"], true).tasks;
	if (!original) throw new Error("missing login task");
	updateState(stateFilePath(root), (state) => {
		state.feature = {
			...feature,
			layeredPlan: true,
			approvals: { spec: hashFile(spec) },
			tasks: [{ ...original, done: false }],
		};
	});
	const { path } = startTaskWorktree(root, "T01");
	updateState(stateFilePath(path), (state) => {
		if (state.task) state.task.phase = "code";
	});
	reopenTest(path, "use the revised login case");
	const child = readState(stateFilePath(path));
	expect(mergeTaskWorktree(path, child, original)).toBeUndefined();
	const merged = readState(stateFilePath(root)).feature?.tasks?.[0];
	expect(merged?.tests).toEqual(["TC-2"]);
	expect(merged?.checkItems).toContain("Tests: TC-2 in test/login.test.ts");
	expect(merged?.testCaseVersion).not.toBe(original.testCaseVersion);
}, 30_000);

test("runs tasks in locked worktrees and keeps review approval on a merge retry", async () => {
	const featurePlan = readState(stateFilePath(root)).feature;
	if (!featurePlan) throw new Error("missing feature");
	const plan = stagePath(featurePlan, "plan");
	const planFile = join(root, plan);
	mkdirSync(dirname(planFile), { recursive: true });
	writeFileSync(
		planFile,
		"## Tasks\n\n### T01 A\n- [x] A\n\n### T02 B\n- [x] B\n",
	);
	git(root, "add", plan);
	git(root, "commit", "-qm", "track plan");
	const finish = (path: string) => {
		updateState(stateFilePath(path), (state) => {
			if (!state.task) throw new Error("missing task");
			state.task.phase = "done";
		});
		return featureTaskStop(path, "review", readProjectConfig(path));
	};
	// T03 shares src/a.js with T01, so it waits.
	expect(startNextTask(root, "s1")).toContain("tasks ready now: T01, T02.");

	expect(await runCli(root, ["task", "worktree", "T01"])).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("branch trume/F001-T01"),
	});
	const lock = readLocks(root).T01;
	if (!lock) throw new Error("Expected a worktree lock for T01");
	const t01 = { path: lock.worktree };
	const inside = readState(stateFilePath(t01.path));
	expect(inside.parent).toEqual({ root, branch: "feat", task: "T01" });
	expect(inside.task).toMatchObject({
		id: "F001-T01",
		phase: "test",
		files: ["src/a.js"],
	});
	// A worktree never starts another task.
	expect(startNextTask(t01.path, "s2", true)).toBeUndefined();
	expect(() => startTaskWorktree(root, "T01")).toThrow("already running");
	expect(() => startTaskWorktree(root, "T03")).toThrow("src/a.js (T01)");
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	expect(multiTaskLine(root, feature)).toContain("tasks ready now: T02.");
	expect(() => startTaskWorktree(t01.path, "T02")).toThrow("main checkout");

	const t02 = startTaskWorktree(root, "T02");
	expect(filesOfOtherTasks(t01.path, inside)).toEqual({ "src/b.js": "T02" });
	expect(filesOfOtherTasks(root, readState(stateFilePath(root)))).toEqual({
		"src/a.js": "T01",
		"src/b.js": "T02",
	});

	// T01 passes: committed in its worktree and merged into the feature branch.
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	const saveLocks = taskLocks.updateLocks;
	const observed: boolean[] = [];
	const observe = spyOn(taskLocks, "updateLocks").mockImplementation(
		(dir, change) =>
			saveLocks(dir, (locks) => {
				const result = change(locks);
				if (dir === root && locks.T01?.merged)
					observed.push(
						readState(stateFilePath(t01.path)).feature?.tasks?.[0]?.done ===
							true,
					);
				return result;
			}),
	);
	try {
		expect(await finish(t01.path)).toMatchObject({
			reason: expect.stringContaining("committed and merged into branch feat"),
		});
	} finally {
		observe.mockRestore();
	}
	expect(observed).toEqual([true]);
	expect(git(root, "log", "--format=%s", "-2")).toContain(
		"Merge T01 (F001) into feat",
	);
	expect(git(root, "show", "HEAD:src/a.js")).toBe("export const a = 1;");
	expect(readState(stateFilePath(root)).feature?.tasks?.[0]?.done).toBe(true);
	expect(readLocks(root).T01?.merged).toBe(true);

	// The main checkout cleans up merged worktrees and T03 can start now.
	const line = startNextTask(root, "s3") ?? "";
	expect(existsSync(t01.path)).toBe(false);
	expect(readLocks(root).T01).toBeUndefined();
	expect(line).toContain("tasks ready now: T03");
	expect(line).toContain(`Running: T02 (${t02.path})`);

	// A conflicting change on the feature branch: the merge is undone.
	writeFileSync(join(root, "src", "b.js"), "export const b = 'main';\n");
	git(root, "commit", "--quiet", "-am", "change b on feat");
	writeFileSync(join(t02.path, "src", "b.js"), "export const b = 'task';\n");
	const newFile = "src/new file.js";
	writeFileSync(join(t02.path, newFile), "export const added = true;\n");
	const config = readProjectConfig(t02.path);
	updateState(stateFilePath(t02.path), (state) => {
		if (!state.task) throw new Error("missing task");
		state.task.phase = "review";
		state.task.reviewFingerprint = suiteFingerprint(t02.path, config, true);
	});
	const reviewer = {
		cli: "claude",
		sessionId: "review",
		cwd: t02.path,
		agentId: "reviewer",
		agentType: "reviewer",
	} as const;
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, t02.path);
	handleSubagentStop(
		{
			...reviewer,
			kind: "subagent-stop",
			stopHookActive: false,
			lastMessage: "Reviewed: task F001-T02\nVERDICT: pass",
		},
		t02.path,
	);
	const approval = readState(stateFilePath(t02.path)).task;
	expect(approval).toMatchObject({
		phase: "done",
		reviewStatus: "approved",
		reviewedProduct: expect.any(String),
	});
	// Git warns about the line endings of a file edited in the main checkout.
	git(root, "config", "core.autocrlf", "input");
	writeFileSync(join(root, "src", "a.js"), "export const a = 2;\r\n");
	const conflict = await featureTaskStop(t02.path, "review", config);
	expect(conflict).toMatchObject({
		reason: expect.stringContaining("merge conflict: src/b.js"),
	});
	expect(conflict).not.toMatchObject({
		reason: expect.stringContaining("src/a.js"),
	});
	expect(git(t02.path, "show", `HEAD:${newFile}`)).toBe(
		"export const added = true;",
	);
	await featureTaskStop(t02.path, "review", config);
	expect(readState(stateFilePath(t02.path)).task).toEqual(approval);
	expect(existsSync(join(root, ".git", "MERGE_HEAD"))).toBe(false);
	expect(readLocks(root).T02?.merged).toBeUndefined();
	expect(pruneMergedWorktrees(root)).toEqual([]);
}, 30_000);

test("a manual conflict resolution cannot inherit the task worktree verdict", async () => {
	const started = startTaskWorktree(root, "T01");
	const child = readState(stateFilePath(started.path));
	const plan = child.feature?.tasks?.[0];
	if (!plan) throw new Error("missing task");
	writeFileSync(join(root, "src/a.js"), "export const a = 'parent';\n");
	git(root, "commit", "-qam", "parent change");
	writeFileSync(join(started.path, "src/a.js"), "export const a = 'task';\n");
	expect(mergeTaskWorktree(started.path, child, plan)).toContain(
		"merge conflict",
	);
	expect(() => git(root, "merge", "--no-edit", started.branch)).toThrow();
	writeFileSync(join(root, "src/a.js"), "export const a = 'resolution';\n");
	git(root, "add", "src/a.js");
	git(root, "commit", "-qm", "resolve task conflict manually");
	expect(mergeTaskWorktree(started.path, child, plan)).toContain("review");
	expect(readState(stateFilePath(root)).feature?.tasks?.[0]?.done).toBe(false);
});

test("REQ-1 a plan that changed while a task runs starts no task of the old plan", () => {
	startTaskWorktree(root, "T01");
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	const plan = join(root, stagePath(feature, "plan"));
	mkdirSync(dirname(plan), { recursive: true });
	writeFileSync(
		plan,
		"## Tasks\n\n### T04 D\n- REQ: REQ-1\n- Files: src/d.js, src/d.test.js\n- Depends:\n- [ ] D\n",
	);
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.approvals = { plan: "0".repeat(64) };
	});
	expect(startNextTask(root, "s1")).toMatch(
		/Finish those tasks first\.\n.*no more tasks can start yet\. Running: T01/,
	);
});

test("a stale worktree lock does not reserve a slot after the parent records completion", () => {
	const config = join(root, "trume/project.yaml");
	writeFileSync(config, `${readFileSync(config, "utf8")}maxParallel: 1\n`);
	git(root, "commit", "-qam", "limit tasks to one slot");
	startTaskWorktree(root, "T01");
	updateState(stateFilePath(root), ({ feature }) => {
		const first = feature?.tasks?.[0];
		const next = feature?.tasks?.[1];
		if (!first || !next) throw new Error("missing tasks");
		first.done = true;
		next.depends = ["T01"];
	});
	expect(startNextTask(root, "parent")).toContain("tasks ready now: T02");
	expect(readLocks(root).T01?.merged).toBeUndefined();
});

test("binds a review snapshot to file contents, removals and Git links through staging", () => {
	const { path } = startTaskWorktree(root, "T01");
	const task = readState(stateFilePath(path)).task;
	if (!task) throw new Error("missing task");
	const project = join(path, "src");
	mkdirSync(join(project, "trume"));
	writeFileSync(join(project, "trume", "project.yaml"), "mode: idea\n");
	const snapshot = () => reviewDiff.productSnapshot(project, task);
	const base = snapshot();
	const removed = "a.js";
	rmSync(join(project, removed));
	const deletion = snapshot();
	expect(deletion).toBeString();
	expect(deletion).not.toBe(base);
	const removedPath = join(project, removed);
	symlinkSync(join(path, "trume"), removedPath, "junction");
	const linked = snapshot();
	expect(linked).toBeString();
	expect(linked).not.toBe(deletion);
	rmSync(removedPath);
	const file = process.platform === "win32" ? "space file" : 'quote" and\nline';
	writeFileSync(join(project, file), "new content\n");
	if (process.platform !== "win32")
		symlinkSync("missing.js", join(project, "a-link"));
	const nested = join(project, "nested");
	mkdirSync(nested);
	git(nested, "init", "-q");
	writeFileSync(join(nested, "README.md"), "Nested repo\n");
	git(nested, "add", "README.md");
	git(nested, "commit", "-qm", "nested seed");
	const before = snapshot();
	expect(before).toBeString();
	expect(before).not.toBe(deletion);
	git(project, "add", "--", removed, file, "nested");
	if (process.platform !== "win32") git(project, "add", "--", "a-link");
	expect(snapshot()).toBe(before);
	git(project, "commit", "-qm", "reviewed changes");
	expect(snapshot()).toBe(before);
	git(nested, "commit", "--allow-empty", "-qm", "new nested commit");
	expect(snapshot()).not.toBe(before);
	const stat = spyOn(fs, "lstatSync").mockImplementationOnce(() => {
		throw new Error("cannot read working-tree path");
	});
	try {
		expect(snapshot()).toBeUndefined();
	} finally {
		stat.mockRestore();
	}
});

test("a late worktree of a closed feature cannot finish the next feature's T01", () => {
	const t01 = startTaskWorktree(root, "T01");
	const old = readState(stateFilePath(t01.path));
	dropFeatureLocks(root, "F001");
	writeFileSync(
		stateFilePath(root),
		JSON.stringify({
			attempts: {},
			feature: {
				id: "F002",
				name: "Next",
				route: "feature",
				phase: "implement",
				tasks: [task("T01", ["src/b.js"])],
			},
		}),
	);
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	const planT01 = old.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	expect(mergeTaskWorktree(t01.path, old, planT01)).toContain(
		"no longer has an active lock for F001",
	);
	expect(git(root, "log", "-1", "--format=%s")).toBe("seed");
	expect(readState(stateFilePath(root)).feature?.tasks?.[0]?.done).toBe(false);
}, 30_000);

test("REQ-4 a failed merge record rolls back and retries with both tasks' shared docs", () => {
	const t01 = startTaskWorktree(root, "T01");
	const child = readState(stateFilePath(t01.path));
	const planned = child.feature?.tasks?.[0];
	if (!planned || !child.feature) throw new Error("missing T01");
	const plan = stagePath(child.feature, "plan");
	const catalog = "trume/component-catalog.md";
	for (const [dir, id] of [
		[root, "T02"],
		[t01.path, "T01"],
	] as const) {
		mkdirSync(dirname(join(dir, plan)), { recursive: true });
		writeFileSync(join(dir, catalog), `- ${id}\n`);
		writeFileSync(
			join(dir, plan),
			`## Tasks\n### T01 A\n- [${id === "T01" ? "x" : " "}] A\n### T02 B\n- [${id === "T02" ? "x" : " "}] B\n`,
		);
	}
	git(root, "add", "trume");
	git(root, "commit", "-qm", "finish T02");
	const before = git(root, "rev-parse", "HEAD");
	updateState(stateFilePath(root), (state) => {
		if (state.feature) delete state.feature.tasks;
	});
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");

	expect(mergeTaskWorktree(t01.path, child, planned)).toContain(
		"no longer tracks F001",
	);
	expect(git(root, "rev-parse", "HEAD")).toBe(before);
	expect(readLocks(root).T01?.merged).toBeUndefined();
	expect(
		readFileSync(join(root, ".trume", "audit.jsonl"), "utf8"),
	).not.toContain('"action":"worktree-merge"');
	updateState(stateFilePath(root), (state) => {
		if (state.feature) state.feature.tasks = child.feature?.tasks;
	});
	expect(mergeTaskWorktree(t01.path, child, planned)).toBeUndefined();
	expect(readFileSync(join(root, catalog), "utf8")).toBe("- T02\n- T01\n");
	expect(readFileSync(join(root, plan), "utf8")).toContain(
		"- [x] A\n### T02 B\n- [x] B",
	);
}, 30_000);

test("a failed task setup leaves no lock or worktree, so a retry starts clean", () => {
	// A tracked file where the worktree needs its .trume folder.
	const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
		cwd: root,
		input: "x",
		encoding: "utf8",
	}).trim();
	git(root, "update-index", "--add", "--cacheinfo", `100644,${blob},.trume`);
	git(root, "commit", "--quiet", "-m", "block");
	expect(() => startTaskWorktree(root, "T01")).toThrow();
	expect(readLocks(root).T01).toBeUndefined();
	expect(existsSync(join(temp, "app.F001-T01"))).toBe(false);
	git(root, "rm", "--cached", "--quiet", ".trume");
	git(root, "commit", "--quiet", "-m", "unblock");
	expect(startTaskWorktree(root, "T01").branch).toBe("trume/F001-T01");
}, 30_000);

test("E10: REQ-1 execution changes cannot start a reserved task twice", () => {
	const change = (execution: "single" | "multi", checkout = root) =>
		initProject(checkout, {
			mode: "idea",
			language: "English",
			force: false,
			reuseConfig: true,
			execution,
		});
	const { path } = startTaskWorktree(root, "T01");
	expect(() => change("single")).toThrow("execution");
	expect(() => change("single", path)).toThrow("execution");
	expect(readProjectConfig(root).execution).toBe("multi");
	// A direct project.yaml edit can still bypass init.
	for (const checkout of [path, root]) {
		const config = join(checkout, "trume/project.yaml");
		const original = readFileSync(config, "utf8");
		writeFileSync(config, original.replace("multi", "single"));
		expect(
			mergeTaskWorktree(
				path,
				readState(stateFilePath(path)),
				task("T01", ["src/a.js"]),
			),
		).toContain("execution: multi");
		if (checkout === path) writeFileSync(config, original);
	}
	expect(startNextTask(root, "parent")).toContain("execution: multi");
	expect(readState(stateFilePath(root)).task).toBeUndefined();
	dropFeatureLocks(root, "F001");
	expect(startNextTask(root, "parent")).toContain("starting task T01");
	for (const phase of ["test", "done", "blocked"] as const) {
		updateState(stateFilePath(root), (state) => {
			const entry = state.feature?.tasks?.[0];
			if (!entry || !state.task) throw new Error("missing task");
			state.task.phase = phase;
			if (phase === "blocked") {
				entry.blockedTask = state.task;
				delete state.task;
			}
		});
		expect(() => change("multi")).toThrow("execution");
	}
	expect(readProjectConfig(root).execution).toBe("single");
}, 30_000);

test("B13 REQ-1: single execution cannot reserve a task worktree", () => {
	writeFileSync(join(root, "trume/project.yaml"), "execution: single\n");
	git(root, "commit", "-qam", "single execution");
	expect(() => startTaskWorktree(root, "T01")).toThrow("execution: multi");
	expect(readLocks(root)).toEqual({});
	expect(git(root, "branch", "--list", "trume/F001-T01")).toBe("");
});

test("B12 REQ-1: worktree merge accepts CRLF copies of LF review documents", () => {
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("Expected a feature");
	const spec = stagePath(feature, "spec");
	git(root, "config", "core.autocrlf", "true");
	for (const file of [spec, stagePath(feature, "research")]) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), "Login\n");
	}
	git(root, "add", "trume");
	git(root, "commit", "-qm", "review documents");
	const { path } = startTaskWorktree(root, "T01");
	const child = readState(stateFilePath(path));
	const entry = child.feature?.tasks?.[0];
	if (!entry) throw new Error("Expected T01");
	expect(readFileSync(join(path, spec), "utf8")).toBe("Login\r\n");
	expect(mergeTaskWorktree(path, child, entry)).toBeUndefined();
}, 30_000);

test("refuses a worktree from the main branch, so tasks never merge into it", () => {
	git(root, "branch", "-m", "main");
	expect(() => startTaskWorktree(root, "T01")).toThrow("never into main");
	git(root, "switch", "--detach", "--quiet");
	expect(() => startTaskWorktree(root, "T01")).toThrow("must be on a branch");
	updateState(stateFilePath(root), (state) => {
		if (!state.feature) throw new Error("Expected a feature");
		state.feature.phase = "plan";
	});
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"No feature is at the Implement step",
	);
	expect(readLocks(root)).toEqual({});
});

test("the worktree keeps the chosen mockup for the task hints", () => {
	const state = readState(stateFilePath(root));
	writeFileSync(
		stateFilePath(root),
		JSON.stringify({
			...state,
			feature: { ...state.feature, design: { rejections: 0, selected: "B" } },
		}),
	);
	const t01 = startTaskWorktree(root, "T01");
	expect(readState(stateFilePath(t01.path)).feature?.design?.selected).toBe(
		"B",
	);
}, 30_000);

test("refuses a worktree while the main checkout has uncommitted changes", () => {
	updateState(stateFilePath(root), (state) => {
		const second = state.feature?.tasks?.[1];
		if (!second) throw new Error("Expected T02");
		second.depends = ["T01"];
	});
	expect(() => startTaskWorktree(root, "T02")).toThrow("waiting for T01");
	expect(startNextTask(root, "planning", true)).not.toContain("T01, T02");
	writeFileSync(join(root, "src", "a.js"), "dirty\n");
	expect(() => startTaskWorktree(root, "T01")).toThrow("Commit first");
	git(root, "restore", "src/a.js");
	updateState(stateFilePath(root), (state) => {
		const first = state.feature?.tasks?.[0];
		if (!first) throw new Error("Expected T01");
		first.done = true;
	});
	expect(startTaskWorktree(root, "T02").branch).toBe("trume/F001-T02");
});

test("never touches the user's merge, a switched branch or unmerged files", () => {
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planT01 = inside.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");

	// The user is resolving a conflict in the main checkout.
	git(root, "switch", "--quiet", "-c", "side");
	writeFileSync(join(root, "src", "b.js"), "side\n");
	git(root, "commit", "--quiet", "-am", "side");
	git(root, "switch", "--quiet", "feat");
	writeFileSync(join(root, "src", "b.js"), "feat\n");
	git(root, "commit", "--quiet", "-am", "feat");
	expect(() => git(root, "merge", "side")).toThrow();
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toContain(
		"merge in progress",
	);
	expect(existsSync(join(root, ".git", "MERGE_HEAD"))).toBe(true);
	git(root, "merge", "--abort");
	git(root, "switch", "--quiet", "side");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toContain(
		"the main checkout is on branch side",
	);
	git(root, "branch", "-m", "feat", "main");
	git(root, "switch", "--quiet", "main");
	const parent = inside.parent;
	if (!parent) throw new Error("Expected a parent branch");
	expect(
		mergeTaskWorktree(
			t01.path,
			{ ...inside, parent: { ...parent, branch: "main" } },
			planT01,
		),
	).toContain("main is the main branch");
	git(root, "branch", "-m", "feat");

	// The task worktree was switched to another branch.
	git(t01.path, "switch", "--quiet", "-c", "elsewhere");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toContain(
		"must be on trume/F001-T01",
	);
	git(t01.path, "switch", "--quiet", "trume/F001-T01");

	const lockFile = join(root, ".trume", "locks.json");
	const savedLocks = readFileSync(lockFile, "utf8");
	writeFileSync(lockFile, "{invalid");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeString();
	writeFileSync(lockFile, savedLocks);

	const realGit = gitCommands.git;
	const merge = spyOn(gitCommands, "git").mockImplementation((dir, args) =>
		args[0] === "merge" && args.includes("--no-ff")
			? { ok: false, out: "index cannot be written" }
			: realGit(dir, args),
	);
	try {
		expect(mergeTaskWorktree(t01.path, inside, planT01)).toContain(
			"git merge failed: index cannot be written",
		);
	} finally {
		merge.mockRestore();
	}

	// Merged, then a new file appears: cleanup keeps the worktree.
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeUndefined();
	writeFileSync(join(t01.path, "src", "late.js"), "late\n");
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(existsSync(join(t01.path, "src", "late.js"))).toBe(true);
	expect(left.join("\n")).toContain("not merged");

	// An ignored file may be the only copy; an ignored folder is build output.
	rmSync(join(t01.path, "src", "late.js"));
	writeFileSync(join(root, ".git", "info", "exclude"), ".env*\nbuild/\n");
	mkdirSync(join(t01.path, "build"));
	writeFileSync(join(t01.path, "build", "out.js"), "x\n");
	writeFileSync(join(t01.path, ".env.local"), "SECRET=1\n");
	expect(pruneMergedWorktrees(root)).toEqual([]);
	const merged = git(t01.path, "rev-parse", "HEAD");
	git(t01.path, "merge", "--ff-only", "feat");
	git(t01.path, "commit", "--allow-empty", "-qm", "unmerged work");
	updateState(stateFilePath(root), (state) => {
		for (const planTask of state.feature?.tasks ?? []) planTask.done = false;
	});
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"has commits that are not in feat",
	);
	git(t01.path, "reset", "--hard", merged);
	expect(existsSync(join(t01.path, ".env.local"))).toBe(true);
	rmSync(join(t01.path, ".env.local"));
	// Any other ignored folder may hold the only copy of its files.
	writeFileSync(
		join(root, ".git", "info", "exclude"),
		".env*\nbuild/\nlocal-data/\n.claude/skills/trume-*/\n.agents/skills/trume-*/\ntrume/vendor/\n",
	);
	mkdirSync(join(t01.path, "local-data"));
	writeFileSync(join(t01.path, "local-data", "db.sqlite"), "x\n");
	expect(pruneMergedWorktrees(root)).toEqual([]);
	expect(existsSync(join(t01.path, "local-data", "db.sqlite"))).toBe(true);
	rmSync(join(t01.path, "local-data"), { recursive: true });
	for (const asset of [
		".claude/skills/trume-tdd/SKILL.md",
		".agents/skills/trume-tdd/SKILL.md",
		"trume/vendor/trume.js",
	]) {
		mkdirSync(dirname(join(t01.path, asset)), { recursive: true });
		writeFileSync(join(t01.path, asset), "installed\n");
	}
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
	expect(existsSync(t01.path)).toBe(false);
}, 30_000);

test("cleanup keeps tracking a task branch that gained a commit after the merge", () => {
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planT01 = inside.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeUndefined();
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 2;\n");
	git(t01.path, "commit", "--quiet", "-am", "late");
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(left.join("\n")).toContain("left branch trume/F001-T01");
	expect(readLocks(root).T01?.merged).toBe(true);
	expect(git(root, "branch", "--list", "trume/F001-T01")).toContain(
		"trume/F001-T01",
	);

	// Without a recorded receiving branch, prune still checks ancestry before removing the worktree.
	rmSync(stateFilePath(t01.path));
	const noReceiving: string[] = [];
	expect(pruneMergedWorktrees(root, noReceiving)).toEqual([]);
	expect(existsSync(t01.path)).toBe(true);
	expect(noReceiving.join("\n")).toContain("left branch trume/F001-T01");

	// A worktree removal failure is reported rather than silently skipped.
	git(root, "merge", "--quiet", t01.branch);
	const realGit = gitCommands.git;
	const failRemove = spyOn(gitCommands, "git").mockImplementation(
		(dir, args) =>
			dir === root && args[0] === "worktree" && args[1] === "remove"
				? { ok: false, out: "worktree in use" }
				: realGit(dir, args),
	);
	try {
		const removeError: string[] = [];
		expect(pruneMergedWorktrees(root, removeError)).toEqual([]);
		expect(existsSync(t01.path)).toBe(true);
		expect(removeError.join("\n")).toContain("worktree in use");
	} finally {
		failRemove.mockRestore();
	}
}, 30_000);

test("Bug 9b: a reopened task follows the squash-merged parent but preserves later task commits", () => {
	const base = git(root, "rev-parse", "HEAD");
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planT01 = inside.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeUndefined();
	writeFileSync(join(root, ".git", "info", "exclude"), ".env*\n");
	writeFileSync(join(t01.path, ".env.local"), "SECRET=1\n");
	expect(pruneMergedWorktrees(root)).toEqual([]);
	writeFileSync(join(root, "src", "b.js"), "export const b = 1;\n");
	git(root, "commit", "--quiet", "-am", "later");
	updateState(stateFilePath(root), (state) => {
		for (const planTask of state.feature?.tasks ?? []) planTask.done = false;
	});
	git(t01.path, "switch", "-qc", "saved");
	expect(() => startTaskWorktree(root, "T01")).toThrow("is not on");
	git(t01.path, "switch", "--quiet", t01.branch);
	const mergedTip = git(t01.path, "rev-parse", "HEAD");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 2;\n");
	git(t01.path, "commit", "-qam", "worktree-only change");
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"has commits that are not in feat",
	);
	expect(readLocks(root).T01?.merged).toBe(true);
	git(t01.path, "reset", "--hard", mergedTip);
	const local = join(t01.path, "src", "b.js");
	writeFileSync(local, "export const b = 'local';\n");
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"Could not fast-forward",
	);
	expect(readFileSync(local, "utf8")).toBe("export const b = 'local';\n");
	git(t01.path, "restore", "--", "src/b.js");
	git(root, "switch", "-qc", "feat-v2", base);
	git(root, "merge", "--squash", "feat");
	git(root, "commit", "-qm", "squash feature");
	expect(startTaskWorktree(root, "T01").path).toBe(t01.path);
	expect(existsSync(join(t01.path, ".env.local"))).toBe(true);
	expect(git(t01.path, "rev-parse", "HEAD")).toBe(
		git(root, "rev-parse", "HEAD"),
	);
	expect(readLocks(root).T01?.merged).toBeUndefined();
	expect(readState(stateFilePath(t01.path)).task?.phase).toBe("test");

	rmSync(join(t01.path, ".env.local"));
	git(root, "worktree", "remove", "--force", t01.path);
	updateLocks(root, (locks) => {
		if (locks.T01) locks.T01.merged = true;
	});
	expect(startTaskWorktree(root, "T01").path).toBe(t01.path);
	expect(git(t01.path, "branch", "--show-current")).toBe(t01.branch);
}, 30_000);

test.if(process.platform === "win32")(
	"folders that differ only in case share files on Windows",
	() => {
		writeFileSync(
			stateFilePath(root),
			JSON.stringify({
				attempts: {},
				feature: {
					id: "F001",
					name: "Demo",
					route: "feature",
					phase: "implement",
					tasks: [task("T01", ["src/Auth/"]), task("T02", ["src/auth/a.js"])],
				},
			}),
		);
		startTaskWorktree(root, "T01");
		expect(() => startTaskWorktree(root, "T02")).toThrow("shares files");
	},
	30_000,
);

test("a worktree stuck in TEST or CODE waits for resume, and its commit leaves out generated agents", () => {
	const t01 = startTaskWorktree(root, "T01");
	const path = stateFilePath(t01.path);
	const state = readState(path);
	writeFileSync(
		path,
		JSON.stringify({
			...state,
			task: { ...state.task, phase: "blocked", blockedFrom: "code" },
		}),
	);
	const locks = join(root, ".trume", "locks.json");
	const validLocks = readFileSync(locks, "utf8");
	writeFileSync(locks, "{incomplete");
	expect(filesOfOtherTasks(t01.path, state)).toEqual({});
	writeFileSync(locks, validLocks);
	expect(blockedWorktrees(root).map(({ taskId }) => taskId)).toEqual(["T01"]);
	expect(statusReport(root)).toContain("Blocked workspace task T01 (REQ-1)");
	expect(resume(root, "T01")).toContain("T01");

	writeFileSync(path, JSON.stringify(state));
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	const planT01 = state.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	expect(mergeTaskWorktree(t01.path, state, planT01)).toBeUndefined();
	expect(git(root, "show", "--name-only", "--format=", "HEAD^2")).toBe(
		"src/a.js",
	);
}, 30_000);

test("resuming a blocked worktree respects the parallel limit", async () => {
	writeFileSync(
		join(root, "trume", "project.yaml"),
		'execution: multi\nmaxParallel: 1\ncommands:\n  test: node -e "process.exit(0)"\n',
	);
	git(root, "commit", "--quiet", "-am", "one slot");
	const t01 = startTaskWorktree(root, "T01");
	const path = stateFilePath(t01.path);
	const state = readState(path);
	writeFileSync(
		path,
		JSON.stringify({
			...state,
			task: { ...state.task, phase: "blocked", blockedFrom: "code" },
		}),
	);
	const t02 = startTaskWorktree(root, "T02");
	expect(() => startTaskWorktree(root, "T03")).toThrow(
		"The maximum of 1 parallel tasks is already running",
	);
	expect(startNextTask(root, "s1", true)).toContain(
		"no more tasks can start yet",
	);
	expect(startNextTask(root, "s1", true)).toContain("Blocked: T01");
	expect(() => resume(root, "T01")).toThrow("maximum of 1 parallel tasks");
	expect(() => resume(t01.path)).toThrow("maximum of 1 parallel tasks");
	const stop = {
		cli: "claude",
		sessionId: "s1",
		cwd: t01.path,
		kind: "stop",
		stopHookActive: false,
	} as const;
	const afterStop = await verifyStop(stop, t01.path);
	const phaseAfterStop = readState(path).task?.phase;
	updateState(path, (current) => {
		if (!current.task) throw new Error("Expected a task");
		current.task.phase = "blocked";
		current.task.blockedFrom = "code";
	});
	let reopenError: string | undefined;
	try {
		reopenTest(t01.path, "adjust tests");
	} catch (error) {
		reopenError = String(error);
	}
	expect([afterStop.type, phaseAfterStop, reopenError]).toEqual([
		"allow",
		"blocked",
		expect.stringContaining("maximum of 1 parallel tasks"),
	]);
	expect(readState(path).task?.phase).toBe("blocked");
	updateState(stateFilePath(t02.path), (state) => {
		if (!state.task) throw new Error("Expected a task");
		state.task.phase = "blocked";
		state.task.blockedFrom = "test";
	});
	expect(() => resume(root)).toThrow(
		"Choose which blocked task to resume: T01, T02",
	);
}, 30_000);

test.each(["false", "true"])(
	"worktrees keep checkout-specific characterization when a sibling merges (autocrlf %s)",
	(autocrlf) => {
		const source = "src/b.js";
		const shared = "shared.test.js";
		const original = `// trume-characterizes: ${source}`;
		git(root, "config", "core.autocrlf", autocrlf);
		writeFileSync(join(root, shared), `${original}\n`);
		const project = "trume/project.yaml";
		const config = readFileSync(join(root, project), "utf8");
		writeFileSync(join(root, project), `mode: inherit\n${config}`);
		git(root, "add", "--", shared, project);
		git(root, "commit", "-qm", "Track the shared characterization test");
		writeFileSync(
			join(root, inventoryFile),
			JSON.stringify({ [source]: hashFile(join(root, source)) }),
		);
		const proof = (checkout: string) => ({
			[source]: { [shared]: hashFile(join(checkout, shared)) },
		});
		updateState(stateFilePath(root), (state) => {
			state.characterized = proof(root);
			state.feature?.tasks?.[0]?.files.push(shared);
		});

		const first = startTaskWorktree(root, "T01").path;
		const second = startTaskWorktree(root, "T02").path;
		const needsProof = () =>
			characterizationGuard(
				second,
				readProjectConfig(second),
				readState(stateFilePath(second)),
			)(source);
		expect(needsProof()).toBe(false);
		writeFileSync(join(first, shared), `${original}\n// REQ-1\n`);
		const child = updateState(stateFilePath(first), (state) => {
			state.characterized = proof(first);
			return state;
		});
		const planned = child.feature?.tasks?.[0];
		if (!planned) throw new Error("Expected T01");
		expect(mergeTaskWorktree(first, child, planned)).toBeUndefined();
		expect(readFileSync(join(root, shared), "utf8").includes("\r\n")).toBe(
			autocrlf === "true",
		);
		expect(readState(stateFilePath(root)).characterized).toEqual(proof(root));
		expect(needsProof()).toBe(false);
		const sibling = readState(stateFilePath(second));
		const secondPlan = sibling.feature?.tasks?.[1];
		if (!secondPlan) throw new Error("Expected T02");
		writeFileSync(join(second, source), "export const b = 1;\n");
		expect(mergeTaskWorktree(second, sibling, secondPlan)).toBeUndefined();
		expect(readState(stateFilePath(root)).characterized).toEqual(proof(root));
	},
	30_000,
);

test("a kept worktree of a closed feature does not block the next feature's T01", () => {
	writeFileSync(join(root, ".gitignore"), ".trume/\n.env.local\n");
	git(root, "commit", "--quiet", "-am", "ignore env");
	const t01 = startTaskWorktree(root, "T01");
	writeFileSync(join(t01.path, ".env.local"), "SECRET=1\n");
	const state = readState(stateFilePath(t01.path));
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	const planT01 = state.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	expect(mergeTaskWorktree(t01.path, state, planT01)).toBeUndefined();
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(left).toEqual([expect.stringContaining("not merged")]);
	expect(existsSync(t01.path)).toBe(true);
	dropFeatureLocks(root, "F001");
	expect(readLocks(root).T01?.merged).toBe(true);

	const next = {
		id: "F002",
		name: "Next",
		route: "feature" as const,
		phase: "implement" as const,
		tasks: [task("T01", ["src/b.js"])],
	};
	writeFileSync(
		stateFilePath(root),
		JSON.stringify({ attempts: {}, feature: next }),
	);
	expect(multiTaskLine(root, next)).toContain("tasks ready now: T01");
	const fresh = startTaskWorktree(root, "T01");
	expect(fresh.branch).toBe("trume/F002-T01");
	const locks = readLocks(root);
	expect(locks.T01?.branch).toBe("trume/F002-T01");
	expect(locks["trume/F001-T01"]?.worktree).toBe(t01.path);
}, 30_000);

test("cleanup keeps a worktree whose agent file is the user's own", () => {
	// Git then lists the ignored folder, not the files in it.
	writeFileSync(join(root, ".gitignore"), ".trume/\n.claude/\n");
	git(root, "commit", "-qam", "ignore");
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planT01 = inside.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeUndefined();
	// A generated agent file is rebuilt in every worktree; a user's is not.
	const agent = join(t01.path, ".claude", "agents", "implementer.md");
	writeFileSync(agent, "# My implementer\n");
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(readFileSync(agent, "utf8")).toBe("# My implementer\n");
	expect(left.join("\n")).toContain("not merged");
	writeFileSync(agent, "trume-generated\n");
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
}, 30_000);

test("cleanup compares with the branch the task merged into, not its upstream", () => {
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planT01 = inside.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeUndefined();
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 2;\n");
	git(t01.path, "commit", "--quiet", "-am", "late");
	// git branch -d accepts a branch its upstream already contains.
	git(root, "branch", "backup", t01.branch);
	git(root, "branch", "--set-upstream-to=backup", t01.branch);
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(left.join("\n")).toContain(`left branch ${t01.branch}`);
	expect(existsSync(t01.path)).toBe(true);
	expect(git(root, "branch", "--list", t01.branch)).toContain(t01.branch);
}, 30_000);

test("init records the main branch in project.yaml and ignores git init.defaultBranch", () => {
	// A repo initialized on a custom branch without a remote protects that branch.
	const trunkRoot = join(temp, "trunk-app");
	mkdirSync(join(trunkRoot, "src"), { recursive: true });
	writeFileSync(join(trunkRoot, "src", "a.js"), "export {};\n");
	git(trunkRoot, "init", "--quiet", "-b", "trunk");
	initProject(trunkRoot, {
		mode: "idea",
		language: "English",
		force: false,
		execution: "multi",
	});
	const trunkYaml = readFileSync(
		join(trunkRoot, "trume", "project.yaml"),
		"utf8",
	);
	expect(trunkYaml).toContain("mainBranch: trunk");
	writeFileSync(join(trunkRoot, ".gitignore"), ".trume/\n");
	git(trunkRoot, "add", ".");
	git(trunkRoot, "commit", "--quiet", "-m", "seed");
	mkdirSync(join(trunkRoot, ".trume"), { recursive: true });
	writeFileSync(
		stateFilePath(trunkRoot),
		JSON.stringify({
			attempts: {},
			feature: {
				id: "F001",
				name: "Demo",
				route: "feature",
				phase: "implement",
				tasks: [task("T01", ["src/a.js"])],
			},
		}),
	);
	expect(() => startTaskWorktree(trunkRoot, "T01")).toThrow("never into trunk");
	git(trunkRoot, "switch", "--quiet", "-c", "main");
	expect(() => startTaskWorktree(trunkRoot, "T01")).toThrow("never into main");
	git(trunkRoot, "switch", "--quiet", "-c", "feat");
	expect(startTaskWorktree(trunkRoot, "T01").branch).toBe("trume/F001-T01");

	// init.defaultBranch does not turn a feature branch into a protected main.
	git(root, "config", "init.defaultBranch", "develop");
	git(root, "branch", "-m", "develop");
	expect(gitCommands.isDefaultBranch(root, "develop")).toBe(false);
	expect(gitCommands.isDefaultBranch(root, "main")).toBe(true);
	expect(startTaskWorktree(root, "T01").branch).toBe("trume/F001-T01");
}, 30_000);

test("a save after review fingerprint validation cannot close or merge under the old verdict", async () => {
	const featurePlan = readState(stateFilePath(root)).feature;
	if (!featurePlan) throw new Error("missing feature");
	const plan = stagePath(featurePlan, "plan");
	const planFile = join(root, plan);
	mkdirSync(dirname(planFile), { recursive: true });
	writeFileSync(planFile, "## Tasks\n\n### T01 A\n- [x] A\n");
	git(root, "add", plan);
	git(root, "commit", "-qm", "track plan");

	const t01 = startTaskWorktree(root, "T01");
	const config = readProjectConfig(t01.path);
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	updateState(stateFilePath(t01.path), (state) => {
		if (!state.task) throw new Error("missing task");
		state.task.phase = "review";
		state.task.reviewFingerprint = suiteFingerprint(t01.path, config, true);
	});
	const reviewer = {
		cli: "claude",
		sessionId: "review",
		cwd: t01.path,
		agentId: "reviewer-1",
		agentType: "reviewer",
	} as const;
	handleSubagentStart({ ...reviewer, kind: "subagent-start" }, t01.path);

	const realChanged = reviewDiff.reviewedCodeChanged;
	const changedSpy = spyOn(
		reviewDiff,
		"reviewedCodeChanged",
	).mockImplementationOnce((projectRoot, currentTask) => {
		const changed = realChanged(projectRoot, currentTask);
		// Simulate an edit landing right after fingerprint validation.
		writeFileSync(
			join(t01.path, "src", "a.js"),
			'export const a = "unreviewed";\n',
		);
		return changed;
	});
	try {
		handleSubagentStop(
			{
				...reviewer,
				kind: "subagent-stop",
				stopHookActive: false,
				lastMessage: "Reviewed: task F001-T01\nVERDICT: pass",
			},
			t01.path,
		);
	} finally {
		changedSpy.mockRestore();
	}

	// The unreviewed edit cannot close or merge under the old pass.
	if (readState(stateFilePath(t01.path)).task?.phase === "done") {
		expect(await featureTaskStop(t01.path, "review", config)).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("code changed"),
		});
	}
	expect(readState(stateFilePath(t01.path)).task?.phase).toBe("code");
	expect(readState(stateFilePath(root)).feature?.tasks?.[0]?.done).toBe(false);

	// A Git task must also reject a pass when productSnapshot cannot be captured.
	updateState(stateFilePath(t01.path), (state) => {
		if (!state.task) throw new Error("missing task");
		state.task.phase = "review";
		state.task.reviewFingerprint = suiteFingerprint(t01.path, config, true);
	});
	const secondReviewer = { ...reviewer, agentId: "reviewer-2" } as const;
	handleSubagentStart({ ...secondReviewer, kind: "subagent-start" }, t01.path);
	const snapshotSpy = spyOn(reviewDiff, "productSnapshot").mockReturnValueOnce(
		undefined,
	);
	try {
		expect(
			handleSubagentStop(
				{
					...secondReviewer,
					kind: "subagent-stop",
					stopHookActive: false,
					lastMessage: "Reviewed: task F001-T01\nVERDICT: pass",
				},
				t01.path,
			),
		).toMatchObject({
			type: "continue",
			reason: expect.stringContaining("code changed"),
		});
	} finally {
		snapshotSpy.mockRestore();
	}
	expect(readState(stateFilePath(t01.path)).task?.phase).toBe("code");
}, 30_000);

test("opens, merges and prunes a task worktree for a project nested inside a Git repo", () => {
	const mono = join(temp, "mono");
	const project = "apps/web[12]";
	const nested = join(mono, project);
	mkdirSync(join(nested, "trume"), { recursive: true });
	mkdirSync(join(nested, "src"), { recursive: true });
	writeFileSync(
		join(nested, "trume", "project.yaml"),
		'execution: multi\ncommands:\n  test: node -e "process.exit(0)"\n',
	);
	writeFileSync(join(nested, ".gitignore"), ".trume/\n");
	writeFileSync(join(nested, "src", "a.js"), "export {};\n");
	git(mono, "init", "--quiet", "-b", "feat");
	git(mono, "add", ".");
	git(mono, "commit", "--quiet", "-m", "seed nested");
	mkdirSync(join(nested, ".trume"), { recursive: true });
	writeFileSync(
		stateFilePath(nested),
		JSON.stringify({
			attempts: {},
			feature: {
				id: "F001",
				name: "Demo",
				route: "feature",
				phase: "implement",
				tasks: [task("T01", ["src/a.js"])],
			},
		}),
	);

	const t01 = startTaskWorktree(nested, "T01");
	expect(existsSync(join(t01.path, "trume", "project.yaml"))).toBe(true);
	const inside = readState(stateFilePath(t01.path));
	expect(inside.task).toMatchObject({
		id: "F001-T01",
		phase: "test",
		files: ["src/a.js"],
	});
	expect(inside.parent).toEqual({ root: nested, branch: "feat", task: "T01" });

	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	const planT01 = inside.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	const outside = join(t01.path, "..", "outside.txt");
	writeFileSync(outside, "unreviewed sibling file\n");
	git(t01.path, "add", "../outside.txt");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toContain(
		"outside the project",
	);
	git(t01.path, "reset", "--", "../outside.txt");
	rmSync(outside);
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeUndefined();
	expect(git(mono, "show", `HEAD:${project}/src/a.js`)).toBe(
		"export const a = 1;",
	);
	const outerFile = join(temp, "mono.F001-T01", "apps/web1/.trume");
	mkdirSync(dirname(outerFile), { recursive: true });
	writeFileSync(outerFile, "only copy\n");
	expect(pruneMergedWorktrees(nested)).toEqual([]);
	expect(readFileSync(outerFile, "utf8")).toBe("only copy\n");
	rmSync(outerFile);
	expect(pruneMergedWorktrees(nested)).toEqual(["T01"]);
	expect(existsSync(t01.path)).toBe(false);
	expect(existsSync(join(temp, "mono.F001-T01"))).toBe(false);
}, 30_000);

test("single-repo start and prune wait for the shared worktree lock", () => {
	const lock = spyOn(taskLocks, "withWorkspaceWorktrees").mockImplementation(
		() => {
			throw new Error("could not lock worktrees");
		},
	);
	try {
		expect(() => startTaskWorktree(root, "T01")).toThrow(
			"could not lock worktrees",
		);
		expect(readLocks(root)).toEqual({});
	} finally {
		lock.mockRestore();
	}
	const started = startTaskWorktree(root, "T01");
	const child = readState(stateFilePath(started.path));
	const planTask = child.feature?.tasks?.[0];
	if (!planTask) throw new Error("missing T01");
	expect(mergeTaskWorktree(started.path, child, planTask)).toBeUndefined();
	const pruneLock = spyOn(
		taskLocks,
		"withWorkspaceWorktrees",
	).mockImplementationOnce(() => {
		throw new Error("could not lock worktrees");
	});
	try {
		expect(() => pruneMergedWorktrees(root)).toThrow(
			"could not lock worktrees",
		);
		expect(existsSync(started.path)).toBe(true);
		expect(readLocks(root).T01?.merged).toBe(true);
	} finally {
		pruneLock.mockRestore();
	}
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
}, 30_000);

test("cleanup falls back to git branch -d when the merge target is unknown", () => {
	const merged = (id: "T01" | "T02", file: string) => {
		const started = startTaskWorktree(root, id);
		const inside = readState(stateFilePath(started.path));
		const planned = inside.feature?.tasks?.find((entry) => entry.id === id);
		if (!planned) throw new Error(`missing ${id}`);
		writeFileSync(join(started.path, "src", file), `export const ${id} = 1;\n`);
		expect(mergeTaskWorktree(started.path, inside, planned)).toBeUndefined();
		return started;
	};
	const t01 = merged("T01", "a.js");
	const t02 = merged("T02", "b.js");
	// An unreadable state and a receiving branch that no longer exists.
	writeFileSync(stateFilePath(t01.path), "{invalid");
	git(root, "branch", "-m", "feat", "other");
	expect(pruneMergedWorktrees(root)).toEqual(["T01", "T02"]);
	expect(existsSync(t01.path)).toBe(false);
	expect(existsSync(t02.path)).toBe(false);
}, 30_000);

test("cleanup keeps the lock of a branch with a late commit once its worktree is gone", () => {
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planT01 = inside.feature?.tasks?.[0];
	if (!planT01) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	expect(mergeTaskWorktree(t01.path, inside, planT01)).toBeUndefined();
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 2;\n");
	git(t01.path, "commit", "--quiet", "-am", "late");
	git(root, "worktree", "remove", "--force", t01.path);
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(left.join("\n")).toContain(`left branch ${t01.branch}`);
	expect(readLocks(root).T01?.merged).toBe(true);
}, 30_000);

test("REQ-1 work in a nested repository or submodule is never merged as a bare commit id or pruned", () => {
	const remote = join(temp, "lib.git");
	git(temp, "init", "-q", "--bare", "-b", "main", remote);
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planned = inside.feature?.tasks?.[0];
	if (!planned) throw new Error("missing T01");
	const merge = () => mergeTaskWorktree(t01.path, inside, planned);
	const created = join(t01.path, "created");
	const lib = join(t01.path, "lib");
	for (const repo of [created, lib]) {
		mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		writeFileSync(join(repo, "main.js"), "only copy\n");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "work");
	}
	expect(merge()).toContain("delete created/.git");
	rmSync(join(created, ".git"), { recursive: true, force: true });
	// The recorded commit id still hides the files from Git.
	expect(merge()).toContain("git rm --cached -f created");
	git(t01.path, "rm", "-q", "--cached", "-f", "created");
	expect(merge()).toContain("lib is a separate Git repository");
	expect(git(root, "log", "-1", "--format=%s")).toBe("seed");
	git(lib, "remote", "add", "origin", remote);
	git(lib, "push", "-q", "origin", "main");
	expect(merge()).toBeUndefined();
	expect(existsSync(join(root, "created/main.js"))).toBe(true);

	git(lib, "switch", "-qc", "late");
	git(lib, "commit", "-q", "--allow-empty", "-m", "late work");
	git(lib, "switch", "-q", "main");
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual([]);
	expect(left.join("\n")).toContain("not merged");
	git(lib, "push", "-q", "origin", "late");
	expect(pruneMergedWorktrees(root)).toEqual(["T01"]);
}, 30_000);

test("REQ-1 an emptied or deleted worktree folder does not block cleanup or a restart", () => {
	const t01 = startTaskWorktree(root, "T01");
	rmSync(t01.path, { recursive: true, force: true });
	// Another session may still be creating the folder of a new lock.
	expect(() => startTaskWorktree(root, "T01")).toThrow("already running");
	const old = new Date(Date.now() - 660_000);
	utimesSync(join(root, ".trume", "locks.json"), old, old);
	expect(startTaskWorktree(root, "T01")).toEqual(t01);
	const inside = readState(stateFilePath(t01.path));
	const planned = inside.feature?.tasks?.[0];
	if (!planned) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	expect(mergeTaskWorktree(t01.path, inside, planned)).toBeUndefined();
	// Windows leaves an empty folder when a terminal is still open in it.
	git(root, "worktree", "remove", "--force", t01.path);
	mkdirSync(t01.path);
	const left: string[] = [];
	expect(pruneMergedWorktrees(root, left)).toEqual(["T01"]);
	expect(left).toEqual([]);
	expect(existsSync(t01.path)).toBe(false);
	expect(git(root, "branch", "--list", t01.branch)).toBe("");
}, 30_000);

test.each([
	["was released", false],
	["stays open", true],
])(
	"REQ-1 prune finishes when Git could not delete a file that %s",
	(_name, open) => {
		const { path, branch } = startTaskWorktree(root, "T01");
		const inside = readState(stateFilePath(path));
		writeFileSync(join(path, "src", "a.js"), "export const a = 1;\n");
		expect(
			mergeTaskWorktree(path, inside, task("T01", ["src/a.js"])),
		).toBeUndefined();
		const run = gitCommands.git;
		// Windows: Git unregisters the worktree, then fails on the open file.
		const remove = spyOn(gitCommands, "git").mockImplementation((cwd, args) => {
			if (args[1] !== "remove") return run(cwd, args);
			rmSync(join(path, ".git"));
			run(cwd, ["worktree", "prune"]);
			return { ok: false, out: "failed to delete" };
		});
		const rm = fs.rmSync;
		const locked = spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if (open && target === path) throw new Error("EBUSY");
			rm(target, options);
		});
		const left: string[] = [];
		try {
			expect(pruneMergedWorktrees(root, left)).toEqual(["T01"]);
		} finally {
			remove.mockRestore();
			locked.mockRestore();
		}
		expect(left).toEqual(
			open ? [expect.stringContaining("delete the folder")] : [],
		);
		expect(existsSync(path)).toBe(open);
		expect(readLocks(root).T01).toBeUndefined();
		expect(git(root, "branch", "--list", branch)).toBe("");
	},
	30_000,
);

test("REQ-4 TC-1 refuses conflicting Test Plan rows outside the checklist", () => {
	git(root, "config", "core.autocrlf", "false");
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	const plan = stagePath(feature, "plan");
	mkdirSync(dirname(join(root, plan)), { recursive: true });
	writeFileSync(join(root, plan), layeredLoginPlan);
	git(root, "add", plan);
	git(root, "commit", "-qm", "plan");
	const { path } = startTaskWorktree(root, "T01");
	const parent = layeredLoginPlan.replace("first login", "parent input");
	writeFileSync(join(root, plan), parent);
	git(root, "commit", "-qam", "revise TC-1");
	writeFileSync(
		join(path, plan),
		layeredLoginPlan
			.replace("first login", "task input")
			.replaceAll("[ ]", "[x]"),
	);
	const child = readState(stateFilePath(path));
	expect(mergeTaskWorktree(path, child, task("T01", ["src/a.js"]))).toContain(
		"merge conflict",
	);
	expect(readFileSync(join(root, plan), "utf8")).toBe(parent);
	expect(readLocks(root).T01?.merged).toBeUndefined();
}, 30_000);

test("REQ-4 refuses a stale checklist tick over a revised parent task", () => {
	git(root, "config", "core.autocrlf", "false");
	const feature = readState(stateFilePath(root)).feature;
	if (!feature) throw new Error("missing feature");
	const plan = stagePath(feature, "plan");
	const base = "## Tasks\n### T01 A\n- [ ] check A\n- [ ] check B\n";
	mkdirSync(dirname(join(root, plan)), { recursive: true });
	writeFileSync(join(root, plan), base);
	git(root, "add", plan);
	git(root, "commit", "-qm", "plan");
	const { path } = startTaskWorktree(root, "T01");
	const child = readState(stateFilePath(path));
	const parent = base.replace("check A", "check revised A");
	writeFileSync(join(root, plan), parent);
	git(root, "commit", "-qam", "revise T01");
	writeFileSync(join(path, plan), base.replace("[ ] check A", "[x] check A"));
	const planned = task("T01", ["src/a.js"]);
	const merge = () => mergeTaskWorktree(path, child, planned);
	expect(merge()).toContain("merge conflict");
	expect(readFileSync(join(root, plan), "utf8")).toBe(parent);
	expect(readLocks(root).T01?.merged).toBeUndefined();

	writeFileSync(join(root, plan), base.replace("[ ] check B", "[x] check B"));
	git(root, "commit", "-qam", "tick the independent item");
	expect(merge()).toBeUndefined();
	expect(readFileSync(join(root, plan), "utf8")).toBe(
		base.replaceAll("[ ]", "[x]"),
	);
}, 30_000);

test("REQ-4 reopening a legacy merged lock preserves unmerged task commits", () => {
	const { path, branch } = startTaskWorktree(root, "T01");
	const child = readState(stateFilePath(path));
	writeFileSync(join(path, "src/a.js"), "delivered\n");
	const planned = task("T01", ["src/a.js"]);
	expect(mergeTaskWorktree(path, child, planned)).toBeUndefined();
	updateLocks(root, (locks) => {
		if (locks.T01) delete locks.T01.mergedHeads;
	});
	updateState(stateFilePath(root), (state) => {
		const first = state.feature?.tasks?.[0];
		if (first) first.done = false;
	});
	writeFileSync(join(path, "src/a.js"), "late change\n");
	git(path, "commit", "-qam", "after delivery");
	const tip = git(root, "rev-parse", branch);
	expect(() => startTaskWorktree(root, "T01")).toThrow(
		"has commits that are not in feat",
	);
	expect(git(root, "rev-parse", branch)).toBe(tip);
}, 30_000);

test("REQ-1 merges feedback from parallel tasks and the user's own agent file", () => {
	git(root, "config", "core.autocrlf", "false");
	const feedback = "trume/FEEDBACK.md";
	const agent = ".claude/agents/reviewer.md";
	fs.mkdirSync(dirname(join(root, agent)), { recursive: true });
	writeFileSync(join(root, feedback), "- first\n");
	writeFileSync(join(root, agent), "my reviewer\n");
	git(root, "add", "-A", "-f", "--", feedback, agent);
	git(root, "commit", "-qm", "notes");
	const t01 = startTaskWorktree(root, "T01");
	writeFileSync(join(t01.path, feedback), "- first\n- from the task\n");
	writeFileSync(join(t01.path, agent), "my better reviewer\n");
	writeFileSync(join(root, feedback), "- first\n- from the parent\n");
	git(root, "commit", "-qam", "parent note");
	const inside = readState(stateFilePath(t01.path));
	const planned = inside.feature?.tasks?.[0];
	if (!planned) throw new Error("missing T01");
	expect(mergeTaskWorktree(t01.path, inside, planned)).toBeUndefined();
	expect(readFileSync(join(root, feedback), "utf8")).toBe(
		"- first\n- from the parent\n- from the task\n",
	);
	expect(readFileSync(join(root, agent), "utf8")).toBe("my better reviewer\n");
}, 30_000);

test("REQ-1 a tag named like the main branch does not open it for task merges", () => {
	git(root, "switch", "-qC", "main");
	git(root, "tag", "main");
	expect(() => startTaskWorktree(root, "T01")).toThrow("never into");
});

test("REQ-1 a task merge never replaces a file that the main checkout ignores", () => {
	writeFileSync(join(root, ".gitignore"), ".trume/\nlocal.json\n");
	git(root, "commit", "-qam", "ignore");
	writeFileSync(join(root, "local.json"), "mine\n");
	const t01 = startTaskWorktree(root, "T01");
	writeFileSync(join(t01.path, ".gitignore"), ".trume/\n");
	writeFileSync(join(t01.path, "local.json"), "default\n");
	const inside = readState(stateFilePath(t01.path));
	const planned = inside.feature?.tasks?.[0];
	if (!planned) throw new Error("missing T01");
	expect(mergeTaskWorktree(t01.path, inside, planned)).toContain("local.json");
	expect(readFileSync(join(root, "local.json"), "utf8")).toBe("mine\n");
}, 30_000);

test("REQ-1 a file that the feature branch stopped tracking blocks no other task", () => {
	const file = join(root, "cache.json");
	writeFileSync(file, "old\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "cache");
	const t01 = startTaskWorktree(root, "T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	git(root, "rm", "-q", "--cached", "cache.json");
	writeFileSync(join(root, ".gitignore"), ".trume/\ncache.json\n");
	git(root, "commit", "-qam", "untrack");
	writeFileSync(file, "new\n");
	const inside = readState(stateFilePath(t01.path));
	const planned = inside.feature?.tasks?.[0];
	if (!planned) throw new Error("missing T01");
	expect(mergeTaskWorktree(t01.path, inside, planned)).toBeUndefined();
	expect(readFileSync(file, "utf8")).toBe("new\n");
}, 30_000);

test("REQ-1 a merge that was committed but not recorded is completed", () => {
	const t01 = startTaskWorktree(root, "T01");
	const inside = readState(stateFilePath(t01.path));
	const planned = inside.feature?.tasks?.[0];
	if (!planned) throw new Error("missing T01");
	writeFileSync(join(t01.path, "src", "a.js"), "export const a = 1;\n");
	git(t01.path, "commit", "-qam", "work");
	git(root, "merge", "-q", "--no-ff", "-m", "By hand", t01.branch);
	expect(mergeTaskWorktree(t01.path, inside, planned)).toContain(
		"integrated outside trume",
	);
	git(root, "commit", "-q", "--amend", "-m", "Merge T01 (F001) into feat");
	expect(mergeTaskWorktree(t01.path, inside, planned)).toBeUndefined();
	expect(readLocks(root).T01?.merged).toBe(true);
}, 30_000);

test("REQ-1 merging the feature branch keeps a sibling task's test and relocks it", () => {
	git(root, "config", "core.autocrlf", "false");
	const file = "test/base.test.js";
	mkdirSync(join(root, "test"));
	writeFileSync(join(root, file), "// base\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "test");
	const t01 = startTaskWorktree(root, "T01");
	const copy = join(t01.path, file);
	const old = hashFile(copy);
	updateState(stateFilePath(t01.path), (state) => {
		state.task = {
			id: "F001-T01",
			phase: "code",
			reqs: ["REQ-1"],
			baseTestSnapshots: { [file]: old },
			lockedTests: { [file]: old },
			reviewStatus: "pending",
		};
	});
	const lock = () => {
		acceptSyncedTests(t01.path);
		return readState(stateFilePath(t01.path)).task?.lockedTests[file];
	};
	writeFileSync(copy, "// weaker\n");
	expect(lock()).toBe(old);
	git(t01.path, "checkout", "-q", "--", file);
	const added = "test/new.test.js";
	writeFileSync(join(root, file), "// base\n// sibling\n");
	writeFileSync(join(root, added), "// new\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "sibling");
	for (const [command, allowed] of [
		["git merge main", false],
		[`cd .\nsed -i s/a/b/ ${file} && git merge feat`, false],
		["git add -A && git merge feat", false],
		["git merge feat", true],
		["git -C . merge -q feat --no-edit", true],
	] as const)
		expect(
			guard(
				claudeToEvent({
					...claudePreTool,
					agent_id: undefined,
					agent_type: undefined,
					cwd: t01.path,
					tool_name: "Bash",
					tool_input: { command },
				}),
				t01.path,
				{ state: readState(stateFilePath(t01.path)) },
			),
		).toMatchObject(
			allowed
				? { type: "allow" }
				: {
						type: "block",
						reason: expect.stringContaining("run git merge feat as a"),
					},
		);
	git(t01.path, "merge", "-q", "feat");
	// An edit made before the next Stop does not become the locked version.
	writeFileSync(join(t01.path, added), "// weak\n");
	expect(lock()).toBe(hashFile(join(root, file)));
	expect(readState(stateFilePath(t01.path)).task?.lockedTests[added]).toBe(
		hashFile(join(root, added)),
	);
}, 30_000);

test("REQ-1 a reattached worktree keeps its uncommitted red tests as new tests", () => {
	const old = "test/old.test.js";
	const added = "test/new.test.js";
	mkdirSync(join(root, "test"));
	writeFileSync(join(root, old), "// REQ-9\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "test");
	const { path } = startTaskWorktree(root, "T01");
	writeFileSync(join(path, old), "// REQ-9\n// REQ-1\n");
	writeFileSync(join(path, added), "// REQ-1\n");
	dropFeatureLocks(root, "F001");
	expect(startTaskWorktree(root, "T01").path).toBe(path);
	const { task } = readState(stateFilePath(path));
	expect(Object.keys(task?.baseTestSnapshots ?? {})).toEqual([old]);
	expect(task?.baseTestSnapshots[old]).not.toBe(hashFile(join(path, old)));
	expect(task?.baseTestReqs).toEqual({ [old]: { "REQ-9": 1 } });
}, 30_000);

test("REQ-1 files that came with the feature branch are not outside a task's scope", () => {
	const { path } = startTaskWorktree(root, "T01");
	writeFileSync(join(root, "src/b.js"), "export const b = 1;\n");
	git(root, "commit", "-qam", "sibling");
	git(path, "merge", "-q", "feat");
	const outside = () => {
		const { task } = readState(stateFilePath(path));
		if (!task) throw new Error("Expected T01");
		return filesOutsideScope(path, task, readProjectConfig(path).paths);
	};
	expect(outside()).not.toContain("src/b.js");
	writeFileSync(join(path, "src/b.js"), "export const b = 2;\n");
	git(path, "commit", "-qam", "own");
	expect(outside()).toContain("src/b.js");
}, 30_000);

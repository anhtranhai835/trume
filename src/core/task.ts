import { rmSync } from "node:fs";
import { join } from "node:path";
import { expireTaskOverrides } from "./gates.ts";
import { gitOutput } from "./git.ts";
import { plannedFile } from "./globs.ts";
import { runtimeEscalation, taskEscalation } from "./layout.ts";
import { subagentCall } from "./models.ts";
import {
	type InstallMode,
	type ProjectConfig,
	readProjectConfig,
} from "./project.ts";
import { ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos } from "./repos.ts";
import { skillName } from "./skill-names.ts";
import {
	adviceFilePath,
	type Feature,
	type RuntimeState,
	stateFilePath,
	type TaskState,
	updateState,
} from "./state.ts";
import { emptyTree, taskChanges } from "./task-changes.ts";
import { snapshotTestFiles, testIdCounts } from "./test-lock.ts";
import { workspaceRootFiles } from "./worktree-root.ts";

export function taskBaseline(
	projectRoot: string,
	config: ProjectConfig,
	files: string[] = [],
	previous?: TaskState["baseChanges"],
) {
	const baseChanges = files.length
		? taskChanges(projectRoot, files, config.paths)
		: undefined;
	// A parked task still owns its pending edits, even new files absent at start.
	if (baseChanges && previous) {
		for (const path of Object.keys(baseChanges))
			if (plannedFile(path, files)) delete baseChanges[path];
		for (const [path, hash] of Object.entries(previous))
			if (plannedFile(path, files)) baseChanges[path] = hash;
	}
	const baseCommits = Object.fromEntries(
		projectRepos(projectRoot, config).flatMap((repo) => {
			const head = gitOutput(repo.dir, ["rev-parse", "--verify", "HEAD"])
				?.toString("utf8")
				.trim();
			if (head) return [[repo.key, head]];
			// A repo without commits: the first commit made in CODE is reviewed in full.
			return gitOutput(repo.dir, ["rev-parse", "--git-dir"])
				? [[repo.key, emptyTree]]
				: [];
		}),
	);
	return {
		...(baseChanges && { baseChanges }),
		...(Object.keys(baseCommits).length && { baseCommits }),
	};
}

// Everything a new task records from the checkout; nothing is saved yet.
export function newTask(
	projectRoot: string,
	options: { id: string; reqs?: string[]; files?: string[] },
): TaskState {
	const id = options.id.trim();
	if (!id) throw new Error("The task id must not be empty.");
	const reqs = (options.reqs ?? []).map((req) => req.trim()).filter(Boolean);
	const files = options.files?.filter(Boolean) ?? [];
	const config = readProjectConfig(projectRoot);
	const baseTestSnapshots = snapshotTestFiles(
		projectRoot,
		config.paths.tests,
		config.paths.ignore,
	);
	const baseTestReqs = testIdCounts(
		projectRoot,
		Object.keys(baseTestSnapshots),
	);
	return {
		id,
		phase: "test",
		reqs,
		...(files.length && { files }),
		...taskBaseline(projectRoot, config, files),
		...(config.repos &&
			config.execution === "single" && {
				baseRootFiles: workspaceRootFiles(
					projectRoot,
					config,
					projectRepos(projectRoot, config),
					files,
				),
			}),
		baseTestSnapshots,
		baseTestReqs,
		testScope: { tests: config.paths.tests, ignore: config.paths.ignore },
		lockedTests: {},
		reviewStatus: "pending",
		reviewAttempts: 0,
	};
}

// Make `task` the open task of `state`. An unfinished task blocks it; an open
// TEST step with no locked tests is replaced unless `replaceTest` is false.
export function openTask(
	projectRoot: string,
	state: RuntimeState,
	task: TaskState,
	replaceTest = true,
): void {
	const open = state.task;
	if (
		open &&
		open.phase !== "done" &&
		(open.phase !== "test" ||
			!replaceTest ||
			Object.keys(open.lockedTests).length)
	)
		throw unfinishedTaskError(open);
	rmSync(adviceFilePath(projectRoot), { force: true });
	rmSync(join(projectRoot, taskEscalation(state.feature, state.task?.id)), {
		force: true,
	});
	rmSync(join(projectRoot, taskEscalation(state.feature, task.id)), {
		force: true,
	});
	state.task = task;
	expireTaskOverrides(projectRoot, state);
	state.attempts = {};
	delete state.lastPassFingerprint;
}

export function unfinishedTaskError(task: TaskState): Error {
	return new Error(
		`Task ${task.id} is still at step ${task.phase.toUpperCase()}. Finish it first.`,
	);
}

export function startTask(
	projectRoot: string,
	options: { id: string; reqs?: string[]; files?: string[] },
): TaskState {
	const task = newTask(projectRoot, options);
	ensureRuntimeDir(projectRoot);
	return updateState(stateFilePath(projectRoot), (state) => {
		openTask(projectRoot, state, task);
		return task;
	});
}

// Drops the open task with its runtime leftovers (escalation, debugger advice,
// retry counters): a leftover escalation.md would let every later Stop pass
// without running the tests. Only a paused feature keeps its task's escalation.
export function discardTask(
	projectRoot: string,
	state: RuntimeState,
	preserveEscalation = false,
): void {
	const escalation = taskEscalation(state.feature, state.task?.id);
	if (!preserveEscalation || escalation === runtimeEscalation)
		rmSync(join(projectRoot, escalation), { force: true });
	rmSync(adviceFilePath(projectRoot), { force: true });
	delete state.task;
	state.attempts = {};
}

export function taskTestIds(feature: Feature | undefined, task: TaskState) {
	if (feature?.layeredPlan)
		return feature.tasks?.find(({ id }) => task.id === `${feature.id}-${id}`)
			?.tests;
}

export function taskContextLine(
	task: TaskState | undefined,
	options?: {
		feature?: Feature;
		install?: InstallMode;
		mainImplements?: boolean;
		execution?: ProjectConfig["execution"];
		debugger?: boolean;
	},
): string | undefined {
	if (!task) return undefined;
	// Never start plain-text hook context with "[" or "{": Codex tries to parse
	// stdout starting with those characters as JSON and fails the hook.
	if (task.phase === "test") {
		const reqPart = task.reqs.length ? ` (${task.reqs.join(", ")})` : "";
		const tests = taskTestIds(options?.feature, task);
		const cases = tests?.length
			? ` Mention ${tests.join(", ")} in the test files.`
			: "";
		const owner =
			options?.execution === "multi"
				? `call ${subagentCall("tester")} to `
				: "";
		return `trume: task ${task.id}${reqPart} is at step TEST (skill ${skillName("tdd", options?.install)}) — ${owner}write or edit only test files.${cases} Cover each planned Edge case with a REQ assertion and verify red before product code.`;
	}
	if (task.phase === "code") {
		const locked = Object.keys(task.lockedTests);
		const lockedPart = locked.length ? ` (${locked.join(", ")})` : "";
		const reviewHint =
			task.reviewStatus === "failed" && task.lastReviewFile
				? ` The last review failed. Read ${task.lastReviewFile}.${options?.debugger === false ? "" : ` Call ${subagentCall("debugger")} for the cause before fixing it.`} Next,`
				: "";
		const work = options?.mainImplements
			? "change product code until every test passes"
			: `hand it to ${subagentCall("implementer")} to change product code until every test passes`;
		return `trume: task ${task.id} is at step CODE — tests are locked${lockedPart}.${reviewHint} ${work}.`;
	}
	if (task.phase === "refactor") {
		if (task.refactorFinished)
			return `trume: task ${task.id} is at step REFACTOR — code-simplifier finished. Stop to verify the full suite and locked tests before REVIEW.`;
		return `trume: task ${task.id} is at step REFACTOR — tests stay locked. Call ${subagentCall("code-simplifier")} to simplify only this task's product changes without changing behavior. Read .trume/review-diff.patch. A no-op is fine. Stop will recheck the full suite before REVIEW.`;
	}
	if (task.phase === "review") {
		return `trume: task ${task.id} is at step REVIEW — files are frozen. Call ${subagentCall("reviewer")} to review the code and return Reviewed: task ${task.id} and a VERDICT.`;
	}
	return undefined;
}

// What the open task needs next, in the words of this project's settings.
export const taskStepLine = (
	{ task, feature }: Pick<RuntimeState, "task" | "feature">,
	config: Pick<ProjectConfig, "install" | "execution" | "debugger">,
): string | undefined =>
	taskContextLine(task, {
		feature,
		mainImplements: config.execution === "single",
		install: config.install,
		execution: config.execution,
		debugger: config.debugger,
	});

export function formatTaskStatus(task: TaskState | undefined): string {
	if (!task) return "No trume task is open.";
	const lines = [`Task: ${task.id}`, `Current step: ${task.phase}`];
	if (task.reqs.length) lines.push(`Requirements: ${task.reqs.join(", ")}`);
	const locked = Object.keys(task.lockedTests);
	if (locked.length) {
		lines.push(`Locked test files (${locked.length}): ${locked.join(", ")}`);
	}
	if (task.reviewStatus) {
		const attemptsPart = task.reviewAttempts
			? ` (attempt ${task.reviewAttempts})`
			: "";
		lines.push(`Review: ${task.reviewStatus}${attemptsPart}`);
	}
	if (task.lastReviewFile) {
		lines.push(`Latest review record: ${task.lastReviewFile}`);
	}
	if (task.reopenLog?.length) {
		lines.push(`Test unlocks: ${task.reopenLog.length}`);
	}
	return lines.join("\n");
}

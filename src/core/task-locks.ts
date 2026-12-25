import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { plannedFilesOverlap } from "./globs.ts";
import { trumeCommand } from "./install-paths.ts";
import { readProjectConfig } from "./project.ts";
import { ensureRuntimeDir } from "./raw-log.ts";
import {
	type Feature,
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
	withFileLock,
	writeAtomic,
} from "./state.ts";

const locksSchema = z.record(
	z.string(),
	z.strictObject({
		files: z.array(z.string()),
		worktree: z.string().min(1),
		branch: z.string().min(1),
		merged: z.boolean().optional(),
		mergedHeads: z.record(z.string(), z.string()).optional(),
	}),
);

export type Locks = z.infer<typeof locksSchema>;

function blockedReview(lock: Locks[string], taskId: string) {
	if (lock.merged) return undefined;
	const state = readState(stateFilePath(lock.worktree));
	if (state.parent?.task !== taskId) return undefined;
	// Stuck in TEST, CODE, REFACTOR or REVIEW: every blocked worktree waits for resume.
	return state.task?.phase === "blocked" ? state.task : undefined;
}

// Tasks that take a parallel slot: a blocked one waits for resume.
export function runningLocks(locks: Locks) {
	return Object.entries(locks).filter(
		([id, lock]) => !lock.merged && !blockedReview(lock, id),
	);
}

export const runningTaskCount = (root: string) =>
	runningLocks(readLocks(root)).length;

// Blocked tasks give up their parallel slot but still reserve their files.
export const hasWorktreeReservations = (root: string) =>
	Object.values(readLocks(root)).some((lock) => !lock.merged);

// Starting a worktree and reactivating a blocked one share the same parent lock.
export function withTaskParentLock<T>(root: string, action: () => T): T {
	const { parent } = readState(stateFilePath(root));
	return parent ? updateState(stateFilePath(parent.root), action) : action();
}

export function parallelResumeProblem(state: RuntimeState): string | undefined {
	if (!state.parent || state.task?.phase !== "blocked") return undefined;
	const { root, task } = state.parent;
	const { maxParallel } = readProjectConfig(root);
	if (runningTaskCount(root) >= maxParallel)
		return `The maximum of ${maxParallel} parallel tasks is already running. Resume ${task} after one finishes.`;
}

export function blockedWorktrees(
	root: string,
	onIssue?: (file: string, missingTaskId?: string) => void,
) {
	let locks: Locks;
	try {
		locks = readLocks(root);
	} catch (error) {
		if (!onIssue) throw error;
		onIssue(locksFile);
		return [];
	}
	return Object.entries(locks).flatMap(([taskId, lock]) => {
		const file = stateFilePath(lock.worktree);
		if (onIssue && !lock.merged && !existsSync(file)) {
			onIssue(file, taskId);
			return [];
		}
		try {
			const task = blockedReview(lock, taskId);
			return task ? [{ taskId, worktree: lock.worktree, reqs: task.reqs }] : [];
		} catch (error) {
			if (!onIssue) throw error;
			onIssue(file);
			return [];
		}
	});
}

const locksFile = ".trume/locks.json";
const locksPath = (root: string) => join(root, locksFile);
// A lock is saved before git adds its worktree, and git gets ten minutes (git.ts).
const worktreeGraceMs = 600_000;

export function readLocks(root: string): Locks {
	if (!existsSync(locksPath(root))) return {};
	const locks = locksSchema.parse(
		JSON.parse(readFileSync(locksPath(root), "utf8")),
	);
	const feature = readState(stateFilePath(root)).feature;
	for (const task of feature?.tasks ?? []) {
		const lock = locks[task.id];
		if (
			task.done &&
			lock &&
			feature &&
			lock.branch === branchFor(feature, task.id)
		)
			lock.merged = true;
	}
	// A folder that somebody deleted holds no work: its task can start again.
	const lost = Object.entries(locks).filter(
		([, lock]) => !lock.merged && !existsSync(lock.worktree),
	);
	if (
		lost.length &&
		Date.now() - statSync(locksPath(root)).mtimeMs > worktreeGraceMs
	)
		for (const [taskId] of lost) delete locks[taskId];
	return locks;
}

// Read, check and write locks.json under the main checkout's state lock, so
// two sessions starting or merging tasks at once cannot drop each other's
// entries. Keep `change` fast: other hooks wait for that lock.
export function updateLocks<T>(root: string, change: (locks: Locks) => T): T {
	ensureRuntimeDir(root);
	return updateState(stateFilePath(root), () => {
		const locks = readLocks(root);
		const result = change(locks);
		writeAtomic(locksPath(root), `${JSON.stringify(locks, null, 2)}\n`);
		return result;
	});
}

export const branchFor = (feature: Feature, taskId: string) =>
	`trume/${feature.id}-${taskId}`;

// A workspace-wide merge can leave several Git indexes open at once.
export function withWorkspaceWorktrees<T>(root: string, operation: () => T): T {
	return withFileLock(
		join(root, ".trume", "worktrees"),
		"workspace task worktrees",
		operation,
		10_000,
	);
}

// Files another running task owns (path -> task id), as seen from this
// checkout: a worktree reads its parent's locks and skips its own task.
export function filesOfOtherTasks(
	projectRoot: string,
	state: RuntimeState,
): Record<string, string> {
	const root = state.parent?.root ?? projectRoot;
	let locks: Locks;
	try {
		locks = readLocks(root);
	} catch {
		return {};
	}
	const owners: Record<string, string> = {};
	for (const [taskId, lock] of Object.entries(locks)) {
		if (lock.merged || taskId === state.parent?.task) continue;
		for (const file of lock.files) owners[file] = taskId;
	}
	return owners;
}

// A closed feature's unmerged tasks no longer own files in the main checkout.
export function dropFeatureLocks(root: string, featureId: string): void {
	if (!existsSync(locksPath(root))) return;
	updateLocks(root, (locks) => {
		for (const [taskId, lock] of Object.entries(locks)) {
			if (lock.branch.startsWith(`trume/${featureId}-`) && !lock.merged)
				delete locks[taskId];
		}
	});
}

// SessionStart in the main checkout with execution: multi: which tasks can be
// opened in their own worktree now, and which are running. `hold` offers none.
export function multiTaskLine(
	root: string,
	feature: Feature,
	hold = false,
): string | undefined {
	const locks = readLocks(root);
	const config = readProjectConfig(root);
	const workspace = Boolean(config.repos);
	const tasks = feature.tasks ?? [];
	const done = new Set(
		tasks.filter((task) => task.done).map((task) => task.id),
	);
	const active = Object.entries(locks).filter(([, lock]) => !lock.merged);
	const blocked = active.filter(([id, lock]) => blockedReview(lock, id));
	const running = active.filter(
		([id]) => !blocked.some(([blockedId]) => blockedId === id),
	);
	// Skip a task whose files a running or already suggested task holds:
	// starting it would be refused.
	const taken = active.flatMap(([, lock]) => lock.files);
	const ready = tasks
		.filter(
			(task) =>
				!task.done &&
				// A merged lock is an earlier feature's kept worktree, not a run.
				(!locks[task.id] || locks[task.id]?.merged) &&
				task.depends.every((dep) => done.has(dep)),
		)
		.filter((task) => {
			if (
				task.files.some((file) =>
					taken.some((other) => plannedFilesOverlap(file, other)),
				)
			)
				return false;
			taken.push(...task.files);
			return true;
		})
		.slice(0, hold ? 0 : Math.max(0, config.maxParallel - running.length));
	const runningPart = running.length
		? ` Running: ${running.map(([id, lock]) => `${id} (${lock.worktree})`).join(", ")}.`
		: "";
	const blockedPart = blocked
		.map(
			([id, lock]) =>
				"Blocked: " +
				id +
				" (" +
				lock.worktree +
				"). Ask for direction in plain words, then run trume resume " +
				id +
				" in the user's answer turn.",
		)
		.join(" ");
	if (!ready.length)
		return running.length || blocked.length
			? `trume (execution: multi): no more tasks can start yet.${runningPart} ${blockedPart}`
			: undefined;
	const command = `${trumeCommand()} task worktree`;
	const target = workspace ? "the workspace feature branches" : "this branch";
	return `trume (execution: multi): tasks ready now: ${ready.map((task) => task.id).join(", ")}. Commit the current changes, then for each task run \`${command} <Txx>\`. Use the task workspace for TEST with the tester → CODE with the implementer → REFACTOR with code-simplifier → REVIEW with the independent reviewer. Only tasks with satisfied dependencies can start, up to maxParallel. Each passed task merges into ${target}. The orchestrator coordinates and handles blockers in plain words.${runningPart} ${blockedPart}`;
}

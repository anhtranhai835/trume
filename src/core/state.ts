import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	linkSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runtimeState } from "./layout.ts";

export const maxAttempts = 3;
export const maxReviewFailures = 2;

const userPromptSchema = z.strictObject({
	sessionId: z.string(),
	at: z.iso.datetime(),
	text: z.string().max(601),
	prompt: z.string().max(300).optional(),
	// The last question the user answered in this turn.
	answeredAt: z.iso.datetime().optional(),
	// Pull requests the user confirmed to merge in this turn.
	merge: z.array(z.string()).nullable().optional(),
});
export type UserPrompt = z.infer<typeof userPromptSchema>;
const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);
const testReqsSchema = z.record(z.string(), z.array(z.string().min(1)));
const gateOverride = z
	.strictObject({
		at: z.iso.datetime(),
		by: z.enum(["prompt", "cli"]),
		until: z.iso.datetime().optional(),
		task: z.string().min(1).optional(),
	})
	.optional();

// A map keyed by session ID. Validate entries so every session ID is
// preserved, including __proto__.
const sessionMap = <T extends z.ZodType>(value: T) =>
	z.preprocess(
		(input) =>
			typeof input === "object" && input !== null && !Array.isArray(input)
				? Object.entries(input)
				: null,
		z
			.array(z.tuple([z.string(), value]))
			.transform(
				(entries) => Object.fromEntries(entries) as Record<string, z.infer<T>>,
			),
	);

const taskSchema = z.strictObject({
	id: z.string().min(1),
	phase: z.enum(["test", "code", "refactor", "review", "done", "blocked"]),
	// Phase a blocked task returns to once the user deletes escalation.md.
	blockedFrom: z.enum(["test", "code", "refactor", "review"]).optional(),
	reqs: z.array(z.string().min(1)),
	// Files the plan gives this task, and the files already changed (path ->
	// hash, or "deleted") when it started: writes outside them get a warning.
	files: z.array(z.string().min(1)).optional(),
	baseChanges: z.record(z.string(), z.string()).optional(),
	baseRootFiles: z.record(z.string(), fingerprintSchema).optional(),
	// Repo key -> commit when the task started: REVIEW diffs against it, so
	// commits made during CODE stay in the reviewed diff.
	baseCommits: z.record(z.string(), z.string()).optional(),
	// Unrelated work committed while parked is already present at resume.
	resumeCommits: z.record(z.string(), z.string()).optional(),
	baseTestSnapshots: z.record(z.string(), fingerprintSchema),
	testScope: z
		.strictObject({ tests: z.array(z.string()), ignore: z.array(z.string()) })
		.optional(),
	reopenedTestSnapshots: z.record(z.string(), fingerprintSchema).optional(),
	baseTestReqs: z
		.record(z.string(), z.record(z.string(), z.number().int().positive()))
		.optional(),
	testReqs: testReqsSchema.optional(),
	characterizationSnapshots: z.record(z.string(), fingerprintSchema).optional(),
	lockedTests: z.record(z.string(), fingerprintSchema),
	reviewStatus: z.enum(["pending", "approved", "failed"]).optional(),
	// The checkout the reviewer was given: a pass covers only this version.
	// Null means CODE prepared the review outside Git.
	reviewFingerprint: fingerprintSchema.nullable().optional(),
	reviewContract: fingerprintSchema.optional(),
	// The product code given to the reviewer, retained through completion.
	reviewedProduct: fingerprintSchema.optional(),
	// A task-specific retry can finish without repeating the review subject.
	reviewerRuns: sessionMap(
		z.union([z.literal(true), z.literal("task-verdict")]),
	).optional(),
	reviewAttempts: z.number().int().nonnegative().optional(),
	lastReviewFile: z.string().min(1).optional(),
	codeVerifiedBy: z
		.strictObject({
			agentId: z.string().min(1),
			agentType: z.string().min(1),
			model: z.string().min(1),
			at: z.iso.datetime(),
		})
		.optional(),
	implementerRejectedReason: z.string().min(1).optional(),
	refactorFinished: z.boolean().optional(),
	refactorRejectedReason: z.string().min(1).optional(),
	reviewRejectedReason: z.string().min(1).optional(),
	activeSubagent: z
		.strictObject({
			agentId: z.string().min(1),
			agentType: z.string().min(1),
			role: z.enum(["implementer", "code-simplifier", "reviewer"]),
			startedAt: z.iso.datetime(),
			waited: z.boolean(),
		})
		.optional(),
	reopenLog: z
		.array(
			z.strictObject({
				at: z.iso.datetime(),
				reason: z.string().min(1),
			}),
		)
		.optional(),
	// Paths owned before parking, including edits outside the plan.
	parkedFiles: z.array(z.string()).optional(),
});

const savedTaskSchema = z.preprocess((value) => {
	if (value && typeof value === "object") {
		const task = value as Record<string, unknown>;
		if (task.phase === "simplify") task.phase = "code";
		if (task.blockedFrom === "simplify") task.blockedFrom = "code";
		// Beta.2 entered REVIEW without preparing a fingerprint and review diff.
		if (
			task.reviewFingerprint === undefined &&
			(task.phase === "review" || task.blockedFrom === "review")
		) {
			if (task.phase === "review") task.phase = "code";
			if (task.blockedFrom === "review") task.blockedFrom = "code";
			delete task.activeSubagent;
			delete task.reviewerRuns;
		}
		delete task.simplifySnapshot;
		delete task.simplifyBackup;
		delete task.simplifierFinished;
		const agent = task.activeSubagent;
		if (
			agent &&
			typeof agent === "object" &&
			"role" in agent &&
			agent.role === "simplifier"
		)
			delete task.activeSubagent;
	}
	return value;
}, taskSchema);

const stateSchema = z.strictObject({
	mergedWorktreeDocs: z.record(z.string(), fingerprintSchema).optional(),
	workspaceRootCopies: z.record(z.string(), fingerprintSchema).optional(),
	// Only in paused feature state. These paths keep the task's original test base.
	pausedTestChanges: z.array(z.string()).optional(),
	pausedBlockedTestChanges: z
		.record(z.string(), z.array(z.string()))
		.optional(),
	retainedWorkspaces: z.array(z.string()).optional(),
	userPrompts: sessionMap(userPromptSchema).optional(),
	promptCommands: sessionMap(z.array(z.string())).optional(),
	// Pull requests the agent tried to merge and now has to ask the user about.
	pendingMerges: sessionMap(z.array(z.string())).optional(),
	inputDigestSession: z.string().optional(),
	documentReviews: z.record(z.string(), fingerprintSchema).optional(),
	documentReviewRuns: sessionMap(
		z.record(z.string(), fingerprintSchema),
	).optional(),
	// Debugger run -> the task open when it started, so a late diagnosis is
	// not filed under the next task.
	debuggerRuns: sessionMap(z.string().min(1)).optional(),
	// agy subagent conversation -> its agent type; agy's later events omit it.
	agentTypes: sessionMap(z.string().min(1)).optional(),
	lastPassFingerprint: fingerprintSchema.optional(),
	retryVerification: z.literal(true).optional(),
	// Workspace: the last green fingerprint of each repo, so Stop reruns only
	// the repos that changed.
	repoPasses: z.record(z.string(), fingerprintSchema).optional(),
	baselineApproval: fingerprintSchema.optional(),
	baselineAsked: fingerprintSchema.optional(),
	characterized: z
		.record(z.string(), z.record(z.string(), fingerprintSchema))
		.optional(),
	characterizationAsked: fingerprintSchema.optional(),
	// The workspace branch warning the agent already got.
	repoWarned: fingerprintSchema.optional(),
	// Linked test -> the test and covered-source version it passed on, so a
	// run cut short by the timeout keeps the tests that already passed.
	characterizationPasses: z.record(z.string(), fingerprintSchema).optional(),
	// Each timestamp represents one failed attempt for this session.
	attempts: sessionMap(z.array(z.iso.datetime()).max(maxAttempts - 1)).default(
		{},
	),
	// Workspace fingerprint when each session started; a session that changed
	// nothing does not run the tests.
	baselines: sessionMap(fingerprintSchema).optional(),
	checkoutBaselines: sessionMap(
		z.strictObject({
			head: z
				.string()
				.regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
				.nullable(),
			files: sessionMap(z.string()),
		}),
	).optional(),
	skillSessionsSeen: z.array(z.string()).max(200).optional(),
	// The workflow step each session was told about and a pending `trume next`.
	// Older states also hold context-size fields, which are dropped.
	sessions: sessionMap(
		z.object({
			workflowStep: z.string().optional(),
			workflowStarted: z.boolean().optional(),
			nextInvocationAt: z.number().int().nonnegative().optional(),
			// When the session was last allowed a command that needs its user.
			commandsAllowedAt: z.number().int().nonnegative().optional(),
		}),
	).optional(),
	// Gates the user opened (run at shadow level) until a deadline or until
	// the named task is done. Drop retired overrides on read.
	overrides: z
		.object({
			verify: gateOverride,
			tdd: gateOverride,
			lock: gateOverride,
			system: gateOverride,
		})
		.optional(),
	// The feature or quick fix currently tracked by trume.
	feature: z
		.strictObject({
			id: z.string().min(1),
			name: z.string().min(1),
			route: z.enum(["feature", "fix"]),
			phase: z.enum([
				"research",
				"brainstorm",
				"grill",
				"spec",
				"design",
				"plan",
				"implement",
				"evaluate",
				"closed",
			]),
			dir: z.string().min(1).optional(),
			grillFirst: z.literal(true).optional(),
			initialInputFiles: z.array(z.string()).optional(),
			migrationUnits: z.array(z.string().min(1)).min(1).optional(),
			legacyVersion: fingerprintSchema.optional(),
			// Workspace root files its merged tasks delivered, by hash.
			deliveredFiles: z.record(z.string(), fingerprintSchema).optional(),
			// Workspace repos this feature changed: its branch there and the
			// last commit trume saw, to spot a rewritten history.
			repos: z
				.record(
					z.string(),
					z.strictObject({
						branch: z.string().min(1),
						lastCommit: z.string(),
						// HEAD when a task recorded an unchanged repo; absent when
						// the repo was recorded because it already had changes.
						base: z.string().optional(),
					}),
				)
				.optional(),
			// Approved doc -> fingerprint of the approved content.
			approvals: z.record(z.string(), fingerprintSchema).optional(),
			// Retained even when a spec edit invalidates its approval.
			specRevision: z
				.strictObject({
					hash: fingerprintSchema,
					rows: z.array(z.string()),
				})
				.optional(),
			legacySpec: z.literal(true).optional(),
			// Features opened before layered plans keep their original document format.
			layeredPlan: z.literal(true).optional(),
			revisionRequired: z.literal(true).optional(),
			// Last problem state the agent was reminded of (asked once).
			reminded: fingerprintSchema.optional(),
			// Evidence version the agent was already asked to get approved.
			approvalAsked: fingerprintSchema.optional(),
			// When the user was asked to approve the plan, the design or the cutover.
			// A chat approval must come from a turn or an answer after this request.
			planAskedAt: z.iso.datetime().optional(),
			nativePlanReview: z
				.strictObject({
					sessionId: z.string(),
					toolUseId: z.string(),
					specVersion: fingerprintSchema,
				})
				.optional(),
			// The plan version that predates a change to the approved design.
			planToRevise: fingerprintSchema.optional(),
			planSpecVersion: fingerprintSchema.optional(),
			design: z
				.strictObject({
					rejections: z.number().int().min(0).max(maxAttempts),
					rejectedOptions: z.array(fingerprintSchema).optional(),
					selected: z.enum(["A", "B", "C"]).optional(),
				})
				.optional(),
			// Added REQ IDs by locked test file. Absent on legacy features.
			testReqs: testReqsSchema.optional(),
			// Tasks parsed from the validated feature plan.
			tasks: z
				.array(
					z.strictObject({
						id: z.string().min(1),
						title: z.string(),
						reqs: z.array(z.string().min(1)),
						files: z.array(z.string().min(1)),
						depends: z.array(z.string().min(1)),
						tests: z.array(z.string()).optional(),
						path: z.string().optional(),
						interfaces: z.string().optional(),
						testCaseVersion: fingerprintSchema.optional(),
						checkItems: z.array(z.string()).optional(),
						done: z.boolean(),
						// The last completed run, reusable in TEST while reopened.
						testReqs: testReqsSchema.optional(),
						blockedTask: savedTaskSchema.optional(),
					}),
				)
				.optional(),
			// Session that finished the last step; the next task starts in
			// another one (one task per session).
			lastSession: z.string().optional(),
		})
		.optional(),
	// Set in a task worktree (execution: multi): the main checkout, its
	// feature branch and the plan task this worktree runs.
	parent: z
		.strictObject({
			root: z.string().min(1),
			branch: z.string().min(1),
			task: z.string().min(1),
		})
		.optional(),
	task: savedTaskSchema.optional(),
});

export type TaskState = z.infer<typeof taskSchema>;
export type TaskPhase = TaskState["phase"];
export type RuntimeState = z.infer<typeof stateSchema>;
export type Feature = NonNullable<RuntimeState["feature"]>;
export type SessionState = NonNullable<RuntimeState["sessions"]>[string];

// A task that passed review but that Stop has not closed yet: its plan task
// is still open. Stop marks the plan task done and leaves state.task as is.
export function isClosingTask(
	task: TaskState | undefined,
	feature:
		| Pick<NonNullable<RuntimeState["feature"]>, "id" | "tasks">
		| undefined,
): boolean {
	return Boolean(
		task?.phase === "done" &&
			feature?.tasks?.some(
				(planTask) =>
					task.id === `${feature.id}-${planTask.id}` && !planTask.done,
			),
	);
}

export type TaskChanges = {
	[K in keyof TaskState]?: TaskState[K] | undefined;
};

// Copy a task with `changes` applied; a key set to undefined is removed.
// Every phase change ends the tracked subagent run, so activeSubagent is
// always cleared unless `changes` sets it.
export function withTask(task: TaskState, changes: TaskChanges): TaskState {
	const next: Record<string, unknown> = {
		...task,
		activeSubagent: undefined,
		reviewerRuns:
			changes.phase === undefined || changes.phase === task.phase
				? task.reviewerRuns
				: undefined,
		...changes,
	};
	for (const key of Object.keys(next)) {
		if (next[key] === undefined) delete next[key];
	}
	return next as TaskState;
}

// Latest read-only debugger report, read by the next fix attempt.
export function adviceFilePath(projectRoot: string): string {
	return join(projectRoot, ".trume", "advice.md");
}

// Blocked by failed reviews: it waits for `trume resume`. reviewStatus alone
// is not enough: a task that failed one review keeps "failed" through CODE,
// where a failing suite can block it too.
export function isReviewBlocked(task: TaskState | undefined): boolean {
	return (
		task?.phase === "blocked" &&
		task.reviewStatus === "failed" &&
		(task.reviewAttempts ?? 0) >= maxReviewFailures
	);
}

// Put a blocked task back in the phase it stopped in, with fresh retry
// counters. Tasks blocked before blockedFrom existed stay blocked.
export function resumeBlocked(state: RuntimeState): boolean {
	const task = state.task;
	if (task?.phase !== "blocked" || !task.blockedFrom) return false;
	state.task = withTask(task, {
		phase: task.blockedFrom,
		blockedFrom: undefined,
		reviewAttempts: 0,
	});
	state.attempts = {};
	return true;
}

// Per-session maps keep the newest 20 entries; `key` becomes the newest.
export function withNewest<T>(
	map: Record<string, T> | undefined,
	key: string,
	value: T,
): Record<string, T> {
	const others = Object.entries(map ?? {}).filter(([id]) => id !== key);
	return Object.fromEntries([...others.slice(-19), [key, value]]);
}

export function stateFilePath(projectRoot: string): string {
	return join(projectRoot, runtimeState);
}

export function readState(path: string): RuntimeState {
	try {
		const data: unknown = JSON.parse(readFileSync(path, "utf8"));
		// Older installs saved the fingerprint of the handoff they last loaded.
		if (data && typeof data === "object" && "handoffLoaded" in data)
			delete data.handoffLoaded;
		return stateSchema.parse(data);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { attempts: {} };
		throw new Error(".trume/state.json cannot be read or has invalid data", {
			cause: error,
		});
	}
}

const busyCodes = ["EPERM", "EBUSY", "EACCES"];

// Windows refuses to rename over a file another process (a parallel hook, an
// indexer) has open for a moment: retry briefly before failing.
function renameWithRetry(from: string, to: string): void {
	const delay = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; ; attempt++) {
		try {
			renameSync(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (attempt >= 20 || !busyCodes.includes(code)) {
				throw error;
			}
			Atomics.wait(delay, 0, 0, 25);
		}
	}
}

export function writeAtomic(
	path: string,
	content: string | Uint8Array,
	createOnly = false,
	restoreMode?: number,
): void {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, content, { encoding: "utf8", flag: "wx" });
		// Keep the replaced file's permissions, such as a user's 0600.
		const mode = restoreMode ?? statSync(path, { throwIfNoEntry: false })?.mode;
		if (mode !== undefined && process.platform !== "win32")
			chmodSync(temp, mode & 0o7777);
		// A hard link publishes the complete file without replacing a new target.
		if (createOnly) linkSync(temp, path);
		else renameWithRetry(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

// A killed hook leaves its lock behind, empty if it died before it wrote its
// name. Nothing holds a lock for an hour: by then a live process with that pid
// is another one. Until then, a lock of another machine waits for trume doctor.
function ownerIsGone(lock: string): boolean {
	try {
		const [host, pid] = readFileSync(lock, "utf8").split("\n");
		const age = Date.now() - statSync(lock).mtimeMs;
		if (age > (host ? 3_600_000 : 5_000)) return true;
		if (host !== hostname() || !Number(pid)) return false;
		process.kill(Number(pid), 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
	return false;
}

export function withFileLock<T>(
	path: string,
	label: string,
	operation: () => T,
	// A Stop in a large project holds the state lock for several seconds.
	waitMs = 20_000,
): T {
	const lock = `${path}.lock`;
	const delay = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + waitMs;
	let handle: number;
	for (;;) {
		try {
			handle = openSync(lock, "wx");
			writeSync(handle, `${hostname()}\n${process.pid}`);
			break;
		} catch (error) {
			// Windows reports a lock file that is being deleted as busy.
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (code !== "EEXIST" && !busyCodes.includes(code)) throw error;
			// ponytail: two waiters can race here in the instant after a crash;
			// take the lock over by rename if that ever happens.
			if (code === "EEXIST" && ownerIsGone(lock)) {
				rmSync(lock, { force: true });
				continue;
			}
			if (Date.now() >= deadline)
				throw new Error(`could not lock ${label}`, { cause: error });
			Atomics.wait(delay, 0, 0, 10);
		}
	}
	try {
		return operation();
	} finally {
		closeSync(handle);
		unlinkSync(lock);
	}
}

export function updateState<T>(
	path: string,
	update: (state: RuntimeState) => T,
): T {
	return withFileLock(path, ".trume/state.json", () => {
		const state = readState(path);
		const before = JSON.stringify(state);
		const result = update(state);
		const after = JSON.stringify(state);
		if (after !== before || !existsSync(path)) writeAtomic(path, `${after}\n`);
		return result;
	});
}

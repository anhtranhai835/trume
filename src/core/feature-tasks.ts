import { join } from "node:path";
import { hookClis } from "../hooks/types.ts";
import { agentClashes, clashMessage } from "../install/agents.ts";
import { backlogCloseLine, remindOnce, setFeature } from "./feature.ts";
import { readDoc, specStillApproved } from "./feature-documents.ts";
import {
	awaitingCutover,
	cutoverApprovalVersion,
	cutoverEvidence,
	type Evaluation,
	evaluationProblems,
	evaluationReportProblems,
	markBacklog,
	readEvaluation,
	shippedRepos,
	specChangeProblem,
	staleDeliveryRows,
	writeEvaluation,
} from "./feature-evaluation.ts";
import { plannedFilesOverlap } from "./globs.ts";
import { matchesHash } from "./hash.ts";
import { stagePath, taskEscalation } from "./layout.ts";
import { agentFilePath, reviewAgain } from "./models.ts";
import {
	checklistProblems,
	finishedScope,
	parsePlan,
	planTestCases,
	sameTaskScope,
	sectionBodies,
	specReqs,
	testCaseChange,
	testCaseVersion,
} from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { newRepoWarning, syncRepoBranches } from "./repos.ts";
import { productSnapshot, reviewContractChanged } from "./review-diff.ts";
import { skillName } from "./skill-names.ts";
import {
	type Feature,
	isReviewBlocked,
	type RuntimeState,
	readState,
	stateFilePath,
	type TaskState,
	updateState,
	withTask,
	writeAtomic,
} from "./state.ts";
import { newTask, openTask } from "./task.ts";
import { parkTask } from "./task-changes.ts";
import {
	hasWorktreeReservations,
	multiTaskLine,
	readLocks,
} from "./task-locks.ts";
import {
	acceptSyncedTests,
	carryFinishedTests,
	changedLockedTests,
	featureTestReqs,
	verifyLockedTestHashes,
} from "./test-lock.ts";
import { evaluationFingerprint, suiteFingerprint } from "./test-runner.ts";
import { specReviewVersion } from "./user-turn.ts";
import type { StopDecision } from "./workflow.ts";
import { mergeTaskWorktree } from "./worktree-merge.ts";
import { pruneMergedWorktrees } from "./worktree-prune.ts";

// One task per session: hand off, then the next task starts in a new one.
export const advanceTask =
	"Run trume next yourself and continue with the next ready task.";

// The plan has tasks that differ from the approved ones. Ticks do not count,
// nor does a new scope of the blocked task: it goes on when the user resumes it.
function planTasksChanged(
	projectRoot: string,
	feature: Feature,
	blocked?: TaskState,
): boolean {
	const content = readDoc(projectRoot, feature, "plan");
	if (matchesHash(content, feature.approvals?.plan ?? "")) return false;
	const before = feature.tasks ?? [];
	const { tasks } = parsePlan(
		content,
		specReqs(readDoc(projectRoot, feature, "spec")),
		feature.layeredPlan,
	);
	return (
		tasks.length > 0 &&
		!(
			tasks.every(({ id }) => before.some((old) => old.id === id)) &&
			before
				.filter(({ done }) => !done)
				.every((old) =>
					tasks.some(
						(now) =>
							now.id === old.id &&
							(blocked?.id === `${feature.id}-${old.id}` ||
								sameTaskScope(old, now)),
					),
				)
		)
	);
}

// Other work can go on while a blocked task waits in the plan for direction.
function parkBlocked(
	projectRoot: string,
	feature: Feature,
	blocked: TaskState,
) {
	return {
		tasks: feature.tasks?.map((task) =>
			blocked.id === `${feature.id}-${task.id}`
				? { ...task, blockedTask: parkTask(projectRoot, blocked) }
				: task,
		),
		release: (latest: RuntimeState) => {
			if (latest.task?.id !== blocked.id || latest.task.phase !== "blocked")
				throw new Error(
					"The blocked task changed. Read trume status and retry.",
				);
			delete latest.task;
		},
	};
}

// A plan that the user revised between tasks needs approval like the first one.
// Finished tasks keep their result; reopen-test revises those. Stop reports a
// blocked task first; only trume next leaves it for the new tasks.
function revisedPlan(
	projectRoot: string,
	leaveBlocked = false,
): StopDecision | undefined {
	const { feature, task, parent } = readState(stateFilePath(projectRoot));
	const blocked = leaveBlocked && isReviewBlocked(task) ? task : undefined;
	if (
		parent ||
		!feature?.approvals?.plan ||
		(feature.phase !== "implement" && feature.phase !== "evaluate") ||
		(task &&
			!blocked &&
			(task.phase !== "done" ||
				feature.tasks?.some(
					({ id, done }) => !done && task.id === `${feature.id}-${id}`,
				))) ||
		hasWorktreeReservations(projectRoot) ||
		!planTasksChanged(projectRoot, feature, blocked)
	)
		return undefined;
	const spec = readDoc(projectRoot, feature, "spec");
	// Evaluate refuses to approve a spec whose new REQs have no tests yet, so an
	// edited spec goes back to its own step first.
	const phase = specStillApproved(projectRoot, feature, spec) ? "plan" : "spec";
	const { plan: _, ...approvals } = feature.approvals ?? {};
	const parked = blocked && parkBlocked(projectRoot, feature, blocked);
	const saved = setFeature(
		projectRoot,
		{
			...feature,
			...(parked && { tasks: parked.tasks }),
			phase,
			approvals,
			approvalAsked: undefined,
			planSpecVersion: specReviewVersion(projectRoot, feature),
		},
		feature,
		parked?.release,
	);
	if (!saved) return undefined;
	const next =
		phase === "plan"
			? "Run trume next to check the plan and ask the user to approve it."
			: `The spec changed too. Run the independent reviewer on ${stagePath(feature, "spec")}. On a pass, run trume approve ${feature.id} spec, then trume next.`;
	return {
		type: "continue",
		reason: `trume: the tasks in ${stagePath(feature, "plan")} changed, so ${feature.id} is back at ${phase.toUpperCase()}. Finished tasks stay done.\nNext: ${next}`,
	};
}

// Tests written from an edited spec wait for its review, like the first ones.
function specChange(projectRoot: string, feature: Feature): string | undefined {
	const problem = specChangeProblem(projectRoot, feature);
	return (
		problem &&
		`trume: IMPLEMENT — ${problem}.\nNext: Do that before the next task, then run trume next. Give a new requirement a task in ${stagePath(feature, "plan")}.`
	);
}

// Start the next plan task whose dependencies are done, in a session other
// than the one that finished the previous step unless the user forces it.
export function startNextTask(
	projectRoot: string,
	sessionId: string,
	force = false,
): string | undefined {
	const revised = revisedPlan(projectRoot, true);
	if (revised?.type === "continue") return revised.reason;
	const state = readState(stateFilePath(projectRoot));
	const feature = state.feature;
	if (state.parent) return undefined;
	// The last merged workspace task may leave files the user should see.
	if (
		feature?.route === "feature" &&
		(feature.phase === "evaluate" || feature.phase === "closed")
	) {
		const config = readProjectConfig(projectRoot);
		if (!config.repos || config.execution !== "multi") return undefined;
		const left: string[] = [];
		pruneMergedWorktrees(projectRoot, left);
		return left.join("\n") || undefined;
	}
	if (feature?.route !== "feature" || feature.phase !== "implement") {
		return undefined;
	}
	const blocked = isReviewBlocked(state.task) ? state.task : undefined;
	if (state.task && state.task.phase !== "done" && !blocked) return undefined;
	// A task worktree runs only its own task; the main checkout in multi mode
	// opens one worktree per task instead of running tasks in place.
	const config = readProjectConfig(projectRoot);
	if (config.execution === "multi") {
		const left: string[] = [];
		pruneMergedWorktrees(projectRoot, left);
		// revisedPlan() waits while a worktree is open. Until then the saved tasks
		// are the old plan's, so none of them starts.
		const changed = Boolean(
			feature.approvals?.plan && planTasksChanged(projectRoot, feature),
		);
		const line =
			specChange(projectRoot, feature) ??
			multiTaskLine(projectRoot, feature, changed);
		const waits =
			changed &&
			`trume: the tasks in ${stagePath(feature, "plan")} changed. The new plan needs the user's approval, which trume asks for once every open worktree is merged. Finish those tasks first.`;
		return [...left, waits, line].filter(Boolean).join("\n") || undefined;
	}
	if (hasWorktreeReservations(projectRoot))
		return "trume: restore execution: multi and finish the reserved worktrees before starting a task here.";
	if (!force && sessionId === feature.lastSession) return undefined;
	const tasks = feature.tasks ?? [];
	if (
		state.task?.phase === "done" &&
		tasks.some(
			(task) => !task.done && state.task?.id === `${feature.id}-${task.id}`,
		)
	)
		return "trume: finish the reviewed task checklist and run trume next again, or let Stop record the task.";
	const done = new Set(tasks.filter((task) => task.done).map((t) => t.id));
	const next = tasks.find(
		(task) =>
			!task.done &&
			!task.blockedTask &&
			blocked?.id !== `${feature.id}-${task.id}` &&
			!task.files.some((file) =>
				[
					...(blocked?.files ?? []),
					...tasks.flatMap((other) => other.blockedTask?.files ?? []),
				].some((other) => plannedFilesOverlap(file, other)),
			) &&
			task.depends.every((dep) => done.has(dep)),
	);
	if (!next) return undefined;
	const changed = specChange(projectRoot, feature);
	if (changed) return changed;
	// This session loaded its agents when it started; files written now only
	// reach the next session.
	const optional = hookClis.flatMap((cli) => [
		agentFilePath(cli, "designer"),
		agentFilePath(cli, "docs-manager"),
	]);
	const clashes = agentClashes(projectRoot).filter(
		(path) => !optional.includes(path),
	);
	if (clashes.length) {
		return `trume: cannot start task ${next.id}: ${clashMessage(clashes)} Tell the user, then stop.`;
	}
	if (blocked) {
		const parked = parkBlocked(projectRoot, feature, blocked);
		if (
			!setFeature(
				projectRoot,
				{ ...feature, tasks: parked.tasks },
				feature,
				parked.release,
			)
		)
			return undefined;
		feature.tasks = parked.tasks;
	}
	const task = newTask(projectRoot, {
		id: `${feature.id}-${next.id}`,
		reqs: next.reqs,
		files: next.files,
	});
	// One save checks the feature, opens the task and records the session:
	// another session may have started a task or closed or paused the feature
	// (trume done) meanwhile, and what it saved stays.
	const nextFeature = { ...feature, lastSession: sessionId };
	if (
		!setFeature(projectRoot, nextFeature, feature, (latest) => {
			openTask(projectRoot, latest, task, false);
			// Opening a task can refresh the locks of parked tasks.
			nextFeature.tasks = latest.feature?.tasks;
		})
	)
		return "trume: the feature changed while its next task was starting. Run trume status.";
	const inherit =
		config.mode === "inherit"
			? " First pin the current behavior of any inherited task files that lack verified characterization and stop to record the passing tests."
			: "";
	const ids = [...next.reqs, ...(next.tests ?? [])];
	return `trume: starting task ${next.id} (${next.title}) of ${feature.id}: ${next.reqs.join(", ")}; planned files: ${next.files.join(", ")}. TEST step.${inherit} Write tests that mention ${ids.join(", ")} and assert each planned Edge outcome. Verify red, then stop.`;
}

// Stop during implement/evaluate: a finished task needs its checklist, then
// hands off; after the last task the feature is evaluated and closed.
export async function featureTaskStop(
	projectRoot: string,
	sessionId: string,
	config: ProjectConfig,
	explicit = false,
	syncBranches = syncRepoBranches,
): Promise<StopDecision | undefined> {
	acceptSyncedTests(projectRoot);
	const revised = revisedPlan(projectRoot);
	if (revised) return revised;
	const state = readState(stateFilePath(projectRoot));
	let feature = state.feature;
	if (feature?.route !== "feature") return undefined;

	if (feature.phase === "implement") {
		const prefix = `${feature.id}-`;
		const taskId = state.task?.id.startsWith(prefix)
			? state.task.id.slice(prefix.length)
			: undefined;
		const planTask = feature.tasks?.find((task) => task.id === taskId);
		if (state.task && isReviewBlocked(state.task)) {
			const path = taskEscalation(feature, state.task.id);
			return remindOnce(
				projectRoot,
				feature,
				"review-blocked:" +
					state.task.id +
					":" +
					(state.task.lastReviewFile ?? ""),
				"trume: two failed reviews blocked " +
					state.task.id +
					". Read " +
					path +
					" and report the failing requirements (" +
					state.task.reqs.join(", ") +
					") in plain words. Run trume next for independent work. When the user gives direction, run trume resume yourself in that turn.",
			);
		}
		if (
			state.task?.phase !== "done" ||
			!planTask ||
			(planTask.done &&
				(!state.parent || readLocks(state.parent.root)[planTask.id]?.merged))
		) {
			return undefined;
		}
		// The reviewed tests must still be the locked ones before the task lands.
		const tampered = verifyLockedTestHashes(
			projectRoot,
			state.task.lockedTests,
		);
		if (tampered.length) {
			return remindOnce(
				projectRoot,
				feature,
				`locked:${planTask.id}:${tampered.join(",")}`,
				`trume: IMPLEMENT — task ${planTask.id} passed review, but locked test files changed afterwards: ${tampered.join(", ")}.\nNext: Restore the locked version, then stop again.`,
				explicit,
			);
		}
		// The pass covers the code the reviewer was given; later edits are new work.
		const approved = state.task.reviewedProduct;
		const changedContract = reviewContractChanged(
			projectRoot,
			feature,
			state.task,
			config,
		);
		if (
			changedContract ||
			(approved !== undefined &&
				productSnapshot(projectRoot, state.task) !== approved)
		) {
			const reviewedId = state.task.id;
			const changed = changedContract
				? "the spec or test configuration"
				: "the code";
			updateState(stateFilePath(projectRoot), (latest) => {
				if (latest.task?.id === reviewedId && latest.task.phase === "done")
					latest.task = withTask(latest.task, {
						phase: "code",
						codeVerifiedBy: undefined,
						reviewStatus: "pending",
						reviewAttempts: 0,
						reviewFingerprint: undefined,
						reviewContract: undefined,
						reviewedProduct: undefined,
						reviewRejectedReason: `${changed} changed after the review passed`,
					});
			});
			return {
				type: "continue",
				reason: `trume: IMPLEMENT — task ${planTask.id} passed review, but ${changed} changed afterwards, so the pass does not cover it.\nNext: ${reviewAgain(config.execution)}`,
			};
		}
		const planText = readDoc(projectRoot, feature, "plan");
		const cases = planTestCases(planText);
		const change = testCaseChange(planTask, cases);
		if (change)
			return remindOnce(
				projectRoot,
				feature,
				`cases:${planTask.id}:${testCaseVersion(cases, planTask.id)}`,
				`trume: ${change}`,
				explicit,
			);
		const problems = checklistProblems(
			planText,
			planTask.id,
			planTask.checkItems,
		);
		if (problems.length) {
			return remindOnce(
				projectRoot,
				feature,
				`checklist:${planTask.id}:${planText}`,
				`trume: IMPLEMENT — task ${planTask.id} passed review but its checklist in ${stagePath(feature, "plan")} is not done: ${problems.join("; ")}.\nNext: Tick [x] the items that are done, or write "— changed: reason" / "— skipped: reason", then stop.`,
				explicit,
			);
		}
		const evidence = state.task.testReqs;
		const tasks = (feature.tasks ?? []).map((task) =>
			task.id === planTask.id
				? {
						...task,
						...finishedScope(planText, task),
						done: true,
						testReqs: evidence,
					}
				: { ...task },
		);
		if (state.parent) {
			const target = config.repos
				? "the workspace feature branches"
				: `branch ${state.parent.branch}`;
			const failure = mergeTaskWorktree(
				projectRoot,
				state,
				planTask,
				sessionId,
			);
			if (failure) {
				const sync = config.repos
					? "run git merge with its feature branch in each task repository and copy its changed documents under trume/ here"
					: `commit them there and run git merge ${state.parent.branch} in this worktree`;
				return remindOnce(
					projectRoot,
					feature,
					`merge:${planTask.id}:${failure}`,
					`trume: IMPLEMENT — task ${planTask.id} passed review but could not be merged into ${target}: ${failure}.\nNext: Fix the reported issue and stop to retry. To take changes from the main checkout, ${sync}. Resolve any code conflicts in the task worktree and repeat verification and review before merging.`,
					explicit,
				);
			}
			return {
				type: "continue",
				reason: `trume: task ${planTask.id} is committed and merged into ${target} (${state.parent.root}). Report back to the orchestrator in the main checkout so it can start the next tasks or evaluate the feature.`,
			};
		}
		const remaining = tasks.find((task) => !task.done);
		const testReqs = featureTestReqs(feature, state.task);
		const completedTests = changedLockedTests(state.task);
		for (const task of tasks) {
			if (task.blockedTask)
				task.blockedTask = carryFinishedTests(
					projectRoot,
					task.blockedTask,
					completedTests,
				);
		}
		const next: Feature = {
			...feature,
			tasks,
			...(testReqs !== undefined && { testReqs }),
			lastSession: sessionId,
			phase: remaining ? "implement" : "evaluate",
		};
		if (!setFeature(projectRoot, next, feature)) return undefined;
		feature = next;
		if (remaining) {
			return {
				type: "continue",
				reason: `trume: task ${planTask.id} is done. ${advanceTask}`,
			};
		}
	}
	if (feature.phase !== "evaluate") return undefined;
	// Every task is merged: drop the task worktrees (multi mode) first.
	const left: string[] = [];
	if (!state.parent) pruneMergedWorktrees(projectRoot, left);
	let repoNote: string | undefined;
	try {
		const evaluated = await evaluationProblems(projectRoot, feature, config);
		config = readProjectConfig(projectRoot);
		if (config.repos && !state.parent) {
			const before = suiteFingerprint(projectRoot, config);
			const live = readState(stateFilePath(projectRoot)).feature;
			repoNote =
				live?.id === feature.id && live.phase === "evaluate"
					? syncBranches(projectRoot)
					: undefined;
			const current = readState(stateFilePath(projectRoot)).feature;
			// Use fresh branch records without adopting concurrent spec or task changes.
			if (
				current &&
				JSON.stringify({ ...current, repos: undefined }) ===
					JSON.stringify({ ...feature, repos: undefined })
			)
				feature = current;
			if (before !== suiteFingerprint(projectRoot, config))
				evaluated.problems.push(
					"files changed while reconciling workspace branches; rerun evaluation on the current checkout",
				);
		}
		const decision = evaluateFeature(
			projectRoot,
			feature,
			config,
			explicit,
			left,
			evaluated,
			repoNote,
		);
		if (
			!repoNote ||
			(!newRepoWarning(projectRoot, repoNote) &&
				!explicit &&
				decision.type === "allow")
		)
			return decision;
		return {
			type: "continue",
			reason: [decision.type === "continue" && decision.reason, repoNote]
				.filter(Boolean)
				.join("\n\n"),
		};
	} catch (error) {
		if (!repoNote) throw error;
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`${message}\n\n${repoNote}`, { cause: error });
	}
}

function evaluateFeature(
	projectRoot: string,
	feature: Feature,
	config: ProjectConfig,
	explicit: boolean,
	left: string[],
	evaluated: Evaluation,
	repoNote?: string,
): StopDecision {
	const cleanup = left.length ? `\n${left.join("\n")}` : "";

	const { problems } = evaluated;
	const evaluation = stagePath(feature, "evaluation");
	const stillCurrent = () =>
		evaluated.fingerprint ===
		evaluationFingerprint(
			projectRoot,
			readProjectConfig(projectRoot),
			evaluation,
		);
	if (!problems.length && !stillCurrent())
		problems.push(
			"the test inputs changed after verification; rerun evaluation",
		);
	const cutover = feature.migrationUnits
		? cutoverEvidence(projectRoot, feature)
		: undefined;
	if (cutover) problems.push(...cutover.problems);
	const approvalVersion =
		cutover &&
		cutoverApprovalVersion(
			cutover.version,
			readEvaluation(projectRoot, feature),
		);
	const approvedByUser =
		approvalVersion !== undefined &&
		feature.approvals?.cutover === approvalVersion;
	// approvals.migrationCutover: false lets a passing evaluation cut over,
	// unless a unit cites a deviation from the legacy behavior.
	const needsCutoverApproval =
		cutover &&
		(config.migrationCutover !== false || cutover.deviations) &&
		!approvedByUser;
	const cutoverStatus = cutover
		? problems.length
			? "Blocked by evaluation"
			: needsCutoverApproval
				? awaitingCutover
				: !approvedByUser
					? "Approved by configuration (approvals.migrationCutover: false)"
					: "Approved by user"
		: undefined;
	// An evaluation that outlived this feature cannot replace its report.
	const evaluatedFeature = feature;
	const report = updateState(stateFilePath(projectRoot), (latest) => {
		if (JSON.stringify(latest.feature) !== JSON.stringify(evaluatedFeature))
			return undefined;
		const report = writeEvaluation(
			projectRoot,
			evaluatedFeature,
			evaluated,
			cutoverStatus,
		);
		if (problems.length && cutover && latest.feature?.approvalAsked) {
			delete latest.feature.approvalAsked;
			feature = latest.feature;
		}
		return report;
	});
	if (report === undefined) return { type: "allow" };
	const clearCutoverRequest = () => {
		if (!cutover || !feature.approvalAsked) return true;
		const next = { ...feature, approvalAsked: undefined };
		if (!setFeature(projectRoot, next, feature)) return false;
		feature = next;
		return true;
	};
	if (problems.length) {
		const repair = [...evaluated.requirements.values()].some(
			(files) => !files.length,
		)
			? " Restore the recorded evidence. Replacement tests must go through TEST and review on a reopened task."
			: "";
		return remindOnce(
			projectRoot,
			feature,
			`evaluate:${problems.join("\n")}${cleanup}`,
			`trume: EVALUATE — the evaluation of ${feature.id} does not pass: ${problems.join("; ")}.\nNext:${repair} Fix the listed problems and run the checks again, then stop.${cleanup}`,
			explicit,
		);
	}
	const closeProblems = [
		...evaluationReportProblems(
			report,
			config.repos && {
				repos: Object.keys(config.repos),
				shipped: shippedRepos(projectRoot, config, feature),
			},
		),
		...staleDeliveryRows(projectRoot, config, report),
	];
	if (closeProblems.length) {
		if (!clearCutoverRequest()) return { type: "allow" };
		return remindOnce(
			projectRoot,
			feature,
			// A new attempt at the table that is still wrong gets an answer.
			`ship:${closeProblems.join(",")}:${sectionBodies(report).get("Delivery")}`,
			`trume: EVALUATE — verification passed and the delivery record is incomplete. ${closeProblems.join(". ")}.\nNext: Use ${skillName("ship", config.install)} and record the commit, branch, PR and green CI in ## Delivery of ${stagePath(feature, "evaluation")}, then stop to continue evaluation.`,
			explicit,
		);
	}
	if (!stillCurrent() || readEvaluation(projectRoot, feature) !== report) {
		if (!clearCutoverRequest()) return { type: "allow" };
		return {
			type: "continue",
			reason:
				"trume: the test inputs or delivery report changed after verification. Rerun evaluation.",
		};
	}
	if (cutover && needsCutoverApproval) {
		const requested = cutoverApprovalVersion(cutover.version, report);
		if (feature.approvalAsked === requested && !explicit)
			return { type: "allow" };
		if (
			!setFeature(
				projectRoot,
				{
					...feature,
					approvalAsked: requested,
					planAskedAt:
						feature.approvalAsked === requested
							? feature.planAskedAt
							: new Date().toISOString(),
				},
				feature,
			)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: EVALUATE — ${feature.id} passed evaluation and needs a cutover decision. Evidence: ${cutover.targets.join(", ")}.\nNext: Review parity, deviations and rollback with the user. Ask in plain words whether to proceed. When they say yes, run trume approve ${feature.id} cutover yourself and relay its notice.`,
		};
	}
	if (repoNote) {
		return remindOnce(
			projectRoot,
			feature,
			`repos:${repoNote}`,
			`trume: EVALUATE — workspace branch reconciliation reported a warning, so ${feature.id} cannot close on this Stop.\nNext: Resolve or verify the warning below, then stop again to close ${feature.id}.${cleanup}`,
			explicit,
		);
	}
	const passed = report.replace(
		/^verdict: delivery pending$/m,
		"verdict: pass",
	);
	const closeReport = `${passed.trimEnd()}\n\n${backlogCloseLine(projectRoot, feature.id)}\n`;
	// The tests ran for a while: close only the feature that was evaluated.
	if (
		!setFeature(projectRoot, { ...feature, phase: "closed" }, feature, () => {
			writeAtomic(join(projectRoot, evaluation), closeReport);
			markBacklog(projectRoot, feature.id);
		})
	)
		return { type: "allow" };
	appendTaskAudit(projectRoot, {
		action: "feature-close",
		taskId: feature.id,
		reason: cutover
			? `${feature.id} passed migration evaluation and ${approvedByUser ? "the user" : "configuration"} approved cutover`
			: `${feature.id} passed evaluation and closed`,
		targets: [evaluation, ...(cutover?.targets ?? [])],
	});
	return {
		type: "continue",
		reason: `trume: ${feature.id} is closed.\nNext: Give the user the same report as ${evaluation} in your final message.${cleanup}\n\n${closeReport}`,
	};
}

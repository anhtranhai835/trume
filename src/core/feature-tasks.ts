import { join } from "node:path";
import { agentClashes, clashMessage } from "../install/agents.ts";
import {
	awaitingCutover,
	backlogCloseLine,
	remindOnce,
	setFeature,
} from "./feature.ts";
import { readDoc } from "./feature-documents.ts";
import {
	cutoverEvidence,
	evaluationProblems,
	evaluationReportProblems,
	markBacklog,
	shippedRepos,
	staleDeliveryRows,
	writeEvaluation,
} from "./feature-evaluation.ts";
import type { StopDecision } from "./feature-stop.ts";
import { plannedFilesOverlap } from "./globs.ts";
import { stagePath, taskEscalation } from "./layout.ts";
import { agentFilePath } from "./models.ts";
import { checklistProblems } from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { skillName } from "./skill-names.ts";
import {
	type Feature,
	isReviewBlocked,
	readState,
	stateFilePath,
	updateState,
	writeAtomic,
} from "./state.ts";
import { discardTask, startTask } from "./task.ts";
import { multiTaskLine } from "./task-locks.ts";
import { featureTestFiles, verifyLockedTestHashes } from "./test-lock.ts";
import { mergeTaskWorktree } from "./worktree-merge.ts";
import { pruneMergedWorktrees } from "./worktree-prune.ts";

// One task per session: hand off, then the next task starts in a new one.
export const advanceTask =
	"Run trume next yourself and continue with the next ready task.";

// Start the next plan task whose dependencies are done, in a session other
// than the one that finished the previous step unless the user forces it.
export function startNextTask(
	projectRoot: string,
	sessionId: string,
	force = false,
): string | undefined {
	const state = readState(stateFilePath(projectRoot));
	const feature = state.feature;
	if (state.parent) return undefined;
	// The last merged workspace task may leave files the user should see.
	if (
		feature?.route === "feature" &&
		(feature.phase === "evaluate" || feature.phase === "closed")
	) {
		const config = readProjectConfig(projectRoot);
		if (config.repos && config.execution === "multi") {
			const left: string[] = [];
			pruneMergedWorktrees(projectRoot, left);
			return left.join("\n") || undefined;
		}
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
		return multiTaskLine(projectRoot, feature);
	}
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
	// This session loaded its agents when it started; files written now only
	// reach the next session.
	const clashes = agentClashes(projectRoot).filter(
		(path) =>
			path !== agentFilePath("claude", "designer") &&
			path !== agentFilePath("codex", "designer"),
	);
	if (clashes.length) {
		return `trume: cannot start task ${next.id}: ${clashMessage(clashes)} Tell the user, then stop.`;
	}
	if (blocked) {
		const parked = tasks.map((task) =>
			blocked.id === `${feature.id}-${task.id}`
				? { ...task, blockedTask: blocked }
				: task,
		);
		if (
			!setFeature(
				projectRoot,
				{ ...feature, tasks: parked },
				feature,
				(latest) => {
					if (latest.task?.id !== blocked.id || latest.task.phase !== "blocked")
						throw new Error(
							"The blocked task changed. Read trume status and retry.",
						);
					delete latest.task;
				},
			)
		)
			return undefined;
		feature.tasks = parked;
	}
	const id = `${feature.id}-${next.id}`;
	startTask(projectRoot, { id, reqs: next.reqs, files: next.files });
	// Preserve the last finished task's evidence when resuming older state.
	const testFiles = featureTestFiles(
		feature,
		state.task?.phase === "done" ? state.task : undefined,
	);
	// Another session may have closed or paused the feature meanwhile (trume
	// done): never write the old feature back, and drop the task just opened.
	if (
		!setFeature(
			projectRoot,
			{ ...feature, lastSession: sessionId, testFiles },
			feature,
		)
	) {
		updateState(stateFilePath(projectRoot), (latest) => {
			if (latest.task?.id === id) discardTask(projectRoot, latest);
		});
		return "trume: the feature changed while its next task was starting. Run trume status.";
	}
	const inherit =
		config.mode === "inherit"
			? " First pin the current behavior of any inherited task files that lack verified characterization and stop to record the passing tests."
			: "";
	return `trume: starting task ${next.id} (${next.title}) of ${feature.id}: ${next.reqs.join(", ")}; planned files: ${next.files.join(", ")}. TEST step.${inherit} Write tests that mention ${next.reqs.join(", ")}, run them red, then stop.`;
}

// Stop during implement/evaluate: a finished task needs its checklist, then
// hands off; after the last task the feature is evaluated and closed.
export async function featureTaskStop(
	projectRoot: string,
	sessionId: string,
	config: ProjectConfig,
): Promise<StopDecision | undefined> {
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
		if (state.task?.phase !== "done" || !planTask || planTask.done) {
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
			);
		}
		const planText = readDoc(projectRoot, feature, "plan");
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
			);
		}
		const tasks = (feature.tasks ?? []).map((task) =>
			task.id === planTask.id ? { ...task, done: true } : task,
		);
		if (state.parent) {
			const target = config.repos
				? "the workspace feature branches"
				: `branch ${state.parent.branch}`;
			const failure = mergeTaskWorktree(projectRoot, state, planTask);
			if (failure) {
				return remindOnce(
					projectRoot,
					feature,
					`merge:${planTask.id}:${failure}`,
					`trume: IMPLEMENT — task ${planTask.id} passed review but could not be merged into ${target}: ${failure}.\nNext: Resolve the conflict in ${state.parent.root} and stop to retry. Ask in plain words if the resolution needs a product decision.`,
				);
			}
			setFeature(projectRoot, { ...feature, tasks, lastSession: sessionId });
			return {
				type: "continue",
				reason: `trume: task ${planTask.id} is committed and merged into ${target} (${state.parent.root}). Report back to the orchestrator in the main checkout so it can start the next tasks or evaluate the feature.`,
			};
		}
		const remaining = tasks.find((task) => !task.done);
		const next: Feature = {
			...feature,
			tasks,
			testFiles: featureTestFiles(feature, state.task),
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
	const cleanup = left.length ? `\n${left.join("\n")}` : "";

	const evaluation = await evaluationProblems(projectRoot, feature, config);
	const { problems } = evaluation;
	const cutover = feature.migrationUnits
		? cutoverEvidence(projectRoot, feature)
		: undefined;
	if (cutover) problems.push(...cutover.problems);
	// approvals.migrationCutover: false lets a passing evaluation cut over,
	// unless a unit cites a deviation from the legacy behavior.
	const needsCutoverApproval =
		cutover &&
		(config.migrationCutover !== false || cutover.deviations) &&
		feature.approvals?.cutover !== cutover.version;
	const cutoverStatus = cutover
		? problems.length
			? "Blocked by evaluation"
			: needsCutoverApproval
				? awaitingCutover
				: config.migrationCutover === false &&
						feature.approvals?.cutover !== cutover.version
					? "Approved by configuration (approvals.migrationCutover: false)"
					: "Approved by user"
		: undefined;
	const report = writeEvaluation(
		projectRoot,
		feature,
		evaluation,
		cutoverStatus,
	);
	if (problems.length) {
		const decision = remindOnce(
			projectRoot,
			feature,
			`evaluate:${problems.join("\n")}`,
			`trume: EVALUATE — the evaluation of ${feature.id} does not pass: ${problems.join("; ")}.\nNext: Fix the listed problems and run the checks again, then stop.${cleanup}`,
		);
		return decision.type === "allow" && cleanup
			? { type: "continue", reason: left.join("\n") }
			: decision;
	}
	if (cutover && needsCutoverApproval) {
		if (feature.approvalAsked === cutover.version) return { type: "allow" };
		if (
			!setFeature(
				projectRoot,
				{ ...feature, approvalAsked: cutover.version },
				feature,
			)
		)
			return { type: "allow" };
		return {
			type: "continue",
			reason: `trume: EVALUATE — ${feature.id} passed evaluation and needs a cutover decision. Evidence: ${cutover.targets.join(", ")}.\nNext: Review parity, deviations and rollback with the user. Ask in plain words whether to proceed. When they say yes, run trume approve ${feature.id} cutover yourself and relay its notice.`,
		};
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
		// Not delivered yet: a fresh clone must not read this report as closed.
		writeAtomic(
			join(projectRoot, stagePath(feature, "evaluation")),
			report.replace(/^verdict: pass$/m, "verdict: delivery pending"),
		);
		return remindOnce(
			projectRoot,
			feature,
			`ship:${closeProblems.join(",")}`,
			`trume: EVALUATE — verification passed and the delivery record is incomplete. ${closeProblems.join(". ")}.\nNext: Use ${skillName("ship", config.install)} and record the commit, branch, PR and green CI in ## Delivery of ${stagePath(feature, "evaluation")}, then stop to close the feature.`,
		);
	}
	const evaluation = stagePath(feature, "evaluation");
	const closeReport = `${report.trimEnd()}\n\n${backlogCloseLine(projectRoot, feature.id)}\n`;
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
			? `${feature.id} passed migration evaluation and the user approved cutover`
			: `${feature.id} passed evaluation and closed`,
		targets: [evaluation, ...(cutover?.targets ?? [])],
	});
	return {
		type: "continue",
		reason: `trume: ${feature.id} is closed.\nNext: Give the user the same report as ${evaluation} in your final message.${cleanup}\n\n${closeReport}`,
	};
}

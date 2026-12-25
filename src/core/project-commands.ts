// User-facing status and diagnostics, plus resume to record user direction.
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	agentClashes,
	clashMessage,
	missingAgentFiles,
} from "../install/agents.ts";
import { overlayAsset, skillIds } from "../overlays/overlay-assets.ts";
import {
	duplicateLegacyOverlays,
	savedOverlay,
} from "../overlays/overlay-store.ts";
import { baselineContext } from "./baseline.ts";
import { nextFeatureLine } from "./feature.ts";
import { featureContextLine } from "./feature-documents.ts";
import { readSkillLessons, skillLessonReport } from "./feedback.ts";
import { currentLevels, gates } from "./gates.ts";
import { inputChangeLine, unmappedHeadings } from "./inputs.ts";
import { taskEscalation } from "./layout.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { compareOverlay, skillSignalReport } from "./skill-signals.ts";
import {
	isClosingTask,
	maxAttempts,
	type RuntimeState,
	readState,
	resumeBlocked,
	stateFilePath,
	updateState,
} from "./state.ts";
import { formatTaskStatus, taskBaseline, taskStepLine } from "./task.ts";
import { parkTask } from "./task-changes.ts";
import {
	blockedWorktrees,
	parallelResumeProblem,
	withTaskParentLock,
} from "./task-locks.ts";
import {
	carryFinishedTests,
	changedLockedTests,
	parkedTests,
} from "./test-lock.ts";

// No state update takes this long, so an older lock was left by a dead hook.
export const staleLockMs = 60_000;
// The worktree lock is held while one git command runs, for up to ten minutes.
export const staleWorktreeLockMs = 600_000;

export function resume(projectRoot: string, givenId?: string): string {
	const before = readState(stateFilePath(projectRoot));
	// Escalations name the full id (F001-T01); plan tasks and locks use T01.
	const taskId = givenId?.replace(/^F\d+-/i, "");
	const featureId = /^(F\d+)-/i.exec(givenId ?? "")?.[1]?.toUpperCase();
	if (featureId && featureId !== before.feature?.id)
		throw new Error(`No blocked task ${givenId}`);
	if (before.parent)
		return withTaskParentLock(projectRoot, () =>
			resumeHere(projectRoot, taskId),
		);
	if (readProjectConfig(projectRoot).execution === "multi") {
		const candidates = blockedWorktrees(projectRoot).filter(
			(task) => !taskId || task.taskId === taskId,
		);
		if (candidates.length > 1)
			throw new Error(
				"Choose which blocked task to resume: " +
					candidates.map(({ taskId }) => taskId).join(", "),
			);
		if (candidates[0]) return resume(candidates[0].worktree);
	}
	return resumeHere(projectRoot, taskId);
}

function resumeHere(projectRoot: string, taskId?: string): string {
	ensureRuntimeDir(projectRoot);
	const result = updateState(stateFilePath(projectRoot), (state) => {
		const feature = state.feature;
		const current = state.task;
		// Task state ids are "F001-T01"; the user may name "T01".
		const named = (id: string) =>
			!taskId || id === taskId || id === `${feature?.id}-${taskId}`;
		// Checked on the state this update changes: a task may have just ended.
		if (
			taskId &&
			!(current && named(current.id)) &&
			!feature?.tasks?.some((task) => task.id === taskId && task.blockedTask)
		)
			throw new Error(`No blocked task ${taskId}`);
		const blocked = feature?.tasks?.filter(
			(task) => task.blockedTask && (!taskId || task.id === taskId),
		);
		if (current && blocked?.length && !(taskId && named(current.id))) {
			const waiting = blocked.map((task) => task.id).join(", ");
			if (isClosingTask(current, feature))
				throw new Error(
					`Task ${current.id} passed review but is not closed yet. Stop once to close it, then resume ${waiting}.`,
				);
			if (current.phase !== "done" && current.phase !== "blocked")
				throw new Error(
					`Task ${current.id} is in progress; resume ${waiting} after it finishes.`,
				);
		}
		const slotProblem = parallelResumeProblem(state);
		if (slotProblem) throw new Error(slotProblem);
		// Another blocked task holds the slot: park it so the named one resumes.
		if (
			current?.phase === "blocked" &&
			!named(current.id) &&
			feature?.tasks?.some((task) => current.id === `${feature.id}-${task.id}`)
		) {
			feature.tasks = feature.tasks.map((task) =>
				current.id === `${feature.id}-${task.id}`
					? { ...task, blockedTask: parkTask(projectRoot, current) }
					: task,
			);
			delete state.task;
		}
		// A plan or spec that changed is approved before its tasks go on.
		const waiting =
			feature?.phase === "implement"
				? undefined
				: blocked?.map((task) => task.id).join(", ");
		if (
			!waiting &&
			(!state.task || state.task.phase === "done") &&
			feature?.tasks
		) {
			const parked = feature.tasks.find(
				(task) => task.blockedTask && (!taskId || task.id === taskId),
			);
			if (parked?.blockedTask) {
				const baseline = taskBaseline(
					projectRoot,
					readProjectConfig(projectRoot),
					[
						...(parked.blockedTask.files ?? []),
						...(parked.blockedTask.parkedFiles ?? []),
					],
					parked.blockedTask.baseChanges,
				);
				const restored = {
					...parked.blockedTask,
					baseChanges: baseline.baseChanges,
					resumeCommits: baseline.baseCommits,
				};
				delete parked.blockedTask;
				const completedTests =
					current?.phase === "done" ? changedLockedTests(current) : undefined;
				if (restored.blockedFrom === "test") {
					state.task = carryFinishedTests(
						projectRoot,
						{ ...restored, lockedTests: {} },
						completedTests ?? {},
					);
				} else {
					// Tests that tasks edited or added while this one waited stay locked
					// at their newer hashes; a test only this parked task locked stays
					// locked too. A blocked task that was just parked passes on only the
					// tests it inherited, never its own red ones.
					const inherited =
						current?.phase === "blocked"
							? Object.fromEntries(
									Object.entries(current.lockedTests).filter(
										([file, hash]) => current.baseTestSnapshots[file] === hash,
									),
								)
							: undefined;
					// An older test that a waiting task edited is locked by that task.
					const own = changedLockedTests(restored);
					for (const file of Object.keys(parkedTests(feature.tasks)))
						if (!Object.hasOwn(own, file)) delete restored.lockedTests[file];
					state.task = carryFinishedTests(
						projectRoot,
						restored,
						completedTests ?? inherited ?? {},
					);
				}
			}
		}
		const escalationFile = taskEscalation(state.feature, state.task?.id);
		const escalation = join(projectRoot, escalationFile);
		const hadEscalation = existsSync(escalation);
		if (hadEscalation) rmSync(escalation, { force: true });
		const hadAttempts = Object.keys(state.attempts).length > 0;
		const characterizationReset = state.characterizationAsked !== undefined;
		delete state.characterizationAsked;
		const resumed = resumeBlocked(state);
		if (
			!resumed &&
			(hadEscalation || hadAttempts) &&
			(!state.task || state.task.phase === "done")
		)
			state.retryVerification = true;
		const designResumed =
			feature?.phase === "design" && feature.design?.rejections === maxAttempts;
		if (designResumed && feature.design) feature.design.rejections = 0;
		state.attempts = {};
		return {
			resumed,
			designResumed,
			characterizationReset,
			hadEscalation,
			escalationFile,
			hadAttempts,
			task: state.task,
			waiting,
			featureId: feature?.id,
		};
	});
	if (
		!result.hadEscalation &&
		!result.resumed &&
		!result.designResumed &&
		!result.characterizationReset &&
		!result.hadAttempts
	) {
		return result.waiting
			? `trume: ${result.waiting} can go on once ${result.featureId} is back at IMPLEMENT. Run trume next for the current step.`
			: "trume: nothing is stuck.";
	}
	const taskPart = result.resumed
		? `task ${result.task?.id} is back at step ${result.task?.phase}`
		: result.designResumed
			? "Design can start a new round"
			: "retry counters cleared";
	appendTaskAudit(projectRoot, {
		action: "resume",
		taskId: result.task?.id ?? "-",
		reason: `resumed after user direction: ${taskPart}`,
		targets: result.hadEscalation ? [result.escalationFile] : [],
	});
	return `trume: unstuck, ${taskPart}.`;
}

// Escalations of the active task and of tasks parked while blocked.
function stuckFiles(
	projectRoot: string,
	state: Pick<RuntimeState, "feature" | "task">,
): string[] {
	const files = new Set([taskEscalation(state.feature, state.task?.id)]);
	for (const task of state.feature?.tasks ?? [])
		if (task.blockedTask)
			files.add(taskEscalation(state.feature, task.blockedTask.id));
	return [...files].filter((file) => existsSync(join(projectRoot, file)));
}

export function stuckNotes(
	projectRoot: string,
	state: Pick<RuntimeState, "feature" | "task">,
): string[] {
	return stuckFiles(projectRoot, state).map(
		(file) =>
			`Stuck: read ${file}, ask for direction in plain words, then run trume resume in the turn the user answers.`,
	);
}

function skillReviewLines(
	projectRoot: string,
	skillSignals: ProjectConfig["skillSignals"],
	readOnly = false,
): string[] {
	const appliedAt = (skill: string): string | undefined => {
		try {
			return savedOverlay(projectRoot, overlayAsset("skill", skill), {
				readOnly,
			})?.appliedAt;
		} catch {
			// Keep signals and lessons available to doctor when runtime state is broken.
			return undefined;
		}
	};
	return [
		...skillSignalReport(projectRoot, skillSignals, appliedAt),
		...skillLessonReport(readSkillLessons(projectRoot), appliedAt),
	];
}

export function statusReport(projectRoot: string): string {
	const config = readProjectConfig(projectRoot);
	const levels = currentLevels(projectRoot, config);
	const state = readState(stateFilePath(projectRoot));
	const lines = [formatTaskStatus(state.task)];
	const step = taskStepLine(state, config);
	if (step) lines.push(step);
	const feature = featureContextLine(
		state.feature,
		config.install,
		projectRoot,
	);
	if (feature) lines.push(feature);
	if (!state.feature || state.feature.phase === "closed") {
		const baseline = baselineContext(projectRoot, state);
		const next = baseline ?? nextFeatureLine(projectRoot, state.feature?.id);
		if (next) lines.push(next);
	}
	for (const task of state.feature?.tasks ?? []) {
		if (task.blockedTask)
			lines.push(`Blocked task ${task.id} (${task.reqs.join(", ")}).`);
	}
	if (config.execution === "multi" && !state.parent)
		for (const task of blockedWorktrees(projectRoot))
			lines.push(
				"Blocked workspace task " +
					task.taskId +
					" (" +
					task.reqs.join(", ") +
					"): " +
					task.worktree,
			);
	const input = inputChangeLine(projectRoot);
	if (input) lines.push(input);
	const unmapped = unmappedHeadings(projectRoot, config.mode === "docs");
	if (unmapped.length)
		lines.push(`Unmapped input headings: ${unmapped.join(", ")}.`);
	lines.push("", "Gate levels:");
	for (const gate of gates) {
		const override =
			levels[gate] === "shadow" ? state.overrides?.[gate] : undefined;
		const until = override
			? ` (opened by the user ${override.until ? `until ${override.until}` : `until ${override.task} is done`})`
			: "";
		lines.push(`  ${gate}: ${levels[gate]}${until}`);
	}
	for (const line of stuckNotes(projectRoot, state)) lines.push("", line);
	const retries = Object.entries(state.attempts);
	if (retries.length) {
		lines.push(
			"",
			`Retry counters: ${retries.map(([id, times]) => `${id.slice(0, 8)}=${times.length}`).join(", ")}`,
		);
	}
	const signals = skillReviewLines(projectRoot, config.skillSignals);
	if (signals.length) lines.push("", ...signals);
	for (const id of skillIds) {
		let appliedAt: string | undefined;
		try {
			appliedAt = savedOverlay(
				projectRoot,
				overlayAsset("skill", id),
			)?.appliedAt;
		} catch (error) {
			lines.push(`Overlay skill ${id}: ${(error as Error).message}`);
		}
		if (!appliedAt) continue;
		const { result, before, after } = compareOverlay(
			projectRoot,
			id,
			appliedAt,
			config.skillSignals.minSessions,
		);
		const rate = ({ signals, sessions }: typeof before) =>
			(sessions ? signals / sessions : 0).toFixed(2);
		lines.push(
			`Overlay skill ${id}: ${result} (${rate(before)} → ${rate(after)} signals/session over ${before.sessions} → ${after.sessions} sessions).`,
		);
	}
	return lines.join("\n");
}

export function doctor(projectRoot: string): { ok: boolean; lines: string[] } {
	const lines: string[] = [];
	const check = (ok: boolean, good: string, bad: string) => {
		lines.push(ok ? `✓ ${good}` : `✗ ${bad}`);
		return ok;
	};
	let ok = true;

	let config: ReturnType<typeof readProjectConfig> | undefined;
	try {
		config = readProjectConfig(projectRoot);
	} catch (error) {
		lines.push(`✗ ${error instanceof Error ? error.message : String(error)}`);
		ok = false;
	}
	if (config) lines.push("✓ trume/project.yaml is valid");

	let stuck = stuckFiles(projectRoot, {});
	let state: RuntimeState | undefined;
	let overlayOwner: string | undefined;
	try {
		state = readState(stateFilePath(projectRoot));
		stuck = stuckFiles(projectRoot, state);
		overlayOwner = state.parent?.root ?? projectRoot;
		lines.push("✓ .trume/state.json is valid");
	} catch {
		ok = false;
		lines.push(
			"✗ .trume/state.json is broken; fix the file or delete it so trume makes a new one (task state is lost).",
		);
	}
	if (overlayOwner) {
		try {
			for (const path of duplicateLegacyOverlays(overlayOwner))
				lines.push(
					`… A repository overlay supersedes this legacy copy; delete ${path}.`,
				);
		} catch (error) {
			lines.push(`✗ ${error instanceof Error ? error.message : String(error)}`);
			ok = false;
		}
	}

	if (config) {
		const missing = missingAgentFiles(projectRoot);
		ok =
			check(
				missing.length === 0,
				"Native agent files are present",
				`Agent files are missing (${missing.join(", ")}); run trume init.`,
			) && ok;
		const clashes = agentClashes(projectRoot);
		ok =
			check(
				clashes.length === 0,
				"No agent file name clashes",
				clashMessage(clashes),
			) && ok;
	}

	// A hook holds the state lock for one quick update, so only an old lock is
	// evidence that its holder died.
	// The workspace task lock is held while task worktrees are created or merged.
	for (const [file, name] of [
		[".trume/state.json.lock", "state"],
		[".trume/worktrees.lock", "task worktree"],
	] as const) {
		const lock = statSync(join(projectRoot, file), { throwIfNoEntry: false });
		const staleMs = name === "state" ? staleLockMs : staleWorktreeLockMs;
		if (lock && Date.now() - lock.mtimeMs < staleMs)
			lines.push(
				`… ${name === "state" ? "State is" : "Task worktrees are"} busy: another trume command is updating them; run trume doctor again.`,
			);
		else
			ok =
				check(
					!lock,
					`No stale ${name} lock`,
					`${file} is left over; if no trume command is running, delete it.`,
				) && ok;
	}
	const stuckLines: string[] = [];
	if (stuck.length)
		stuckLines.push(
			`${stuck.join(", ")} exists; fix what it says, then run trume resume.`,
		);
	if (config?.execution === "multi" && !state?.parent) {
		const blocked = blockedWorktrees(projectRoot, (file, missingTaskId) => {
			stuckLines.push(
				missingTaskId
					? `Task ${missingTaskId} is missing ${file}. If the task is no longer running, remove the ${missingTaskId} entry from .trume/locks.json.`
					: `${file} is broken; fix the file.`,
			);
		});
		for (const task of blocked)
			stuckLines.push(
				`Task ${task.taskId} is blocked in ${task.worktree}; read its escalation there, then run trume resume ${task.taskId}.`,
			);
	}
	if (state) {
		const blockedIds = new Set<string>();
		if (state.task?.phase === "blocked") blockedIds.add(state.task.id);
		for (const task of state.feature?.tasks ?? [])
			if (task.blockedTask) blockedIds.add(task.blockedTask.id);
		for (const id of blockedIds)
			stuckLines.push(`Task ${id} is blocked; run trume resume ${id}.`);
	}
	if (stuckLines.length) {
		for (const line of stuckLines) lines.push(`✗ ${line}`);
		ok = false;
	} else lines.push("✓ No stuck task");
	if (config)
		lines.push(...skillReviewLines(projectRoot, config.skillSignals, true));
	return { ok, lines };
}

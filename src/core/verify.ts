import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { HookDecision, HookEvent } from "../hooks/event.ts";
import { refreshCharacterizationProofs } from "./characterize.ts";
import { designReference } from "./design.ts";
import { readDoc, specStillApproved } from "./feature-documents.ts";
import { testCaseEvidence, testCaseProblems } from "./feature-evaluation.ts";
import { workspaceTestProblem } from "./foundation.ts";
import { gitOutput } from "./git.ts";
import { stagePath, taskEscalation } from "./layout.ts";
import { type AgentRole, subagentCall } from "./models.ts";
import { specReqs } from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { repoOf } from "./repos.ts";
import {
	productSnapshot,
	reviewContract,
	writeReviewDiff,
} from "./review-diff.ts";
import { skillName } from "./skill-names.ts";
import { skillSignalContext } from "./skill-signals.ts";
import {
	adviceFilePath,
	isClosingTask,
	isReviewBlocked,
	maxAttempts,
	type RuntimeState,
	readState,
	resumeBlocked,
	stateFilePath,
	updateState,
	withNewest,
	withTask,
	writeAtomic,
} from "./state.ts";
import { taskContextLine, taskTestIds } from "./task.ts";
import { filesOutsideScope, taskPaths } from "./task-changes.ts";
import { parallelResumeProblem, withTaskParentLock } from "./task-locks.ts";
import {
	acceptSyncedTests,
	classifyRedRun,
	fileMatches,
	findChangedTestFiles,
	inTestScope,
	parkedTests,
	refreshTestScope,
	snapshotTestFiles,
	testReqCounts,
	testRequirements,
	unknownTestRequirements,
	verifyLockedTestHashes,
} from "./test-lock.ts";
import {
	type CheckoutBaseline,
	checkoutChanges,
	fullSuiteCheck,
	inGitCheckout,
	runSuite,
	stopSuite,
	suiteFingerprint,
	testedRun,
	testLabel,
	trimFailureLog,
} from "./test-runner.ts";

const allow = { type: "allow" } as const;

const changedWhileTesting = {
	type: "continue",
	reason:
		"trume: VERIFY — files kept changing while the tests ran, so no green run covers the current code.\nNext: Let writes finish before stopping again. Ignore generated test artifacts where appropriate.",
} as const;

const activeSubagentGraceMs = 120_000;

type VerifyDecision = Extract<HookDecision, { type: "allow" | "continue" }>;

// A Stop that fires while the expected subagent is still running (Claude can
// move an Agent call to the background) is let through once within the grace
// period. A CODE or REFACTOR run stays registered so its completion still counts after
// the grace turn. Reviewers have a separate registration for their verdicts.
function waitOnceForSubagent(state: RuntimeState, role: AgentRole): boolean {
	const sub = state.task?.activeSubagent;
	if (!state.task || !sub) return false;
	const startedAt = Date.parse(sub.startedAt);
	if (
		sub.role === role &&
		!sub.waited &&
		Date.now() - startedAt < activeSubagentGraceMs
	) {
		state.task = withTask(state.task, {
			activeSubagent: { ...sub, waited: true },
		});
		return true;
	}
	if (sub.role !== role || role === "reviewer")
		state.task = withTask(state.task, {});
	return false;
}

function failurePreview(projectRoot: string, output: string): string {
	const path = ".trume/last-test.log";
	const preview = trimFailureLog(output);
	try {
		ensureRuntimeDir(projectRoot);
		writeAtomic(join(projectRoot, path), output);
		return `${preview}\nFull test output: ${path}.`;
	} catch (error) {
		if (typeof (error as NodeJS.ErrnoException)?.errno !== "number")
			throw error;
		return `${preview}\nCould not save the full test output to ${path}.`;
	}
}

// Keep the original baseline on resume and compaction. Capture checkout files
// from the start even when the stack Grill will configure the tests later.
export function recordSessionBaseline(
	event: Extract<HookEvent, { kind: "session-start" }>,
	projectRoot: string,
): void {
	if (event.source === "resume" || event.source === "compact") return;
	const config = readProjectConfig(projectRoot);
	const statePath = stateFilePath(projectRoot);
	const { sessionId } = event;
	const state = readState(statePath);
	// The same fingerprint Stop compares, so workspaces (per-repo commands,
	// no git checkout at the root) record a usable baseline too.
	const baseline =
		testLabel(projectRoot, config) !== undefined &&
		!Object.hasOwn(state.baselines ?? {}, sessionId)
			? suiteFingerprint(projectRoot, config)
			: undefined;
	let checkout: CheckoutBaseline | undefined;
	if (
		!config.repos &&
		!Object.hasOwn(state.checkoutBaselines ?? {}, sessionId)
	) {
		const head =
			gitOutput(projectRoot, ["rev-parse", "--verify", "HEAD"])
				?.toString()
				.trim() ?? null;
		try {
			const files = checkoutChanges(projectRoot, config, head);
			if (files) checkout = { head, files };
		} catch {
			// A checkout that cannot be read does not provide a baseline.
		}
	}
	if (baseline === undefined && !checkout) return;
	ensureRuntimeDir(projectRoot);
	updateState(statePath, (state) => {
		const baselines = state.baselines ?? {};
		if (baseline !== undefined && !Object.hasOwn(baselines, sessionId))
			state.baselines = withNewest(baselines, sessionId, baseline);
		if (checkout && !Object.hasOwn(state.checkoutBaselines ?? {}, sessionId))
			state.checkoutBaselines = withNewest(
				state.checkoutBaselines,
				sessionId,
				checkout,
			);
	});
}

function recordVerifyFailure(
	projectRoot: string,
	state: RuntimeState,
	escalationPath: string,
	sessionId: string,
	heading: string,
	commandLabel: string,
	details: string,
	reasonForAttempt: (count: number) => string,
	debuggerHint?: string,
): VerifyDecision {
	const previous = Object.hasOwn(state.attempts, sessionId)
		? state.attempts[sessionId]
		: undefined;
	const attempts = [...(previous ?? []), new Date().toISOString()];
	const count = attempts.length;
	const signal = skillSignalContext(state, sessionId);
	if (signal.skill) {
		const escalated = count === maxAttempts;
		appendTaskAudit(projectRoot, {
			action: escalated ? "escalation" : "verify-retry",
			taskId: state.task?.id ?? state.feature?.id ?? "-",
			reason: escalated
				? "verification escalated"
				: "verification needs a retry",
			targets: [],
			...signal,
		});
	}
	if (count === maxAttempts) {
		mkdirSync(dirname(escalationPath), { recursive: true });
		writeAtomic(
			escalationPath,
			[
				heading,
				"",
				`Test command: ${commandLabel}`,
				"",
				...attempts.map((time, index) => `${index + 1}. ${time}`),
				"",
				"Last log",
				"",
				...details.split("\n").map((line) => `    ${line}`),
				"",
				"Fix it by hand or write down instructions, then delete this file to continue.",
				"",
			].join("\n"),
		);
		delete state.attempts[sessionId];
		if (
			state.task &&
			(state.task.phase === "test" ||
				state.task.phase === "code" ||
				state.task.phase === "refactor" ||
				state.task.phase === "review")
		) {
			state.task = withTask(state.task, {
				phase: "blocked",
				blockedFrom: state.task.phase,
			});
		}
		// The agent wrote its answer before this Stop, so it does not know yet
		// that the last attempt failed. The next Stop goes through.
		const report = relative(projectRoot, escalationPath).replaceAll("\\", "/");
		return {
			type: "continue",
			reason: `trume: the checks still fail after ${maxAttempts} attempts, so trume stops retrying. Details: ${report}.\nNext: Tell the user in plain words what fails and what you tried, then ask for direction. When they answer, run trume resume in that turn.`,
		};
	}

	state.attempts = { ...state.attempts, [sessionId]: attempts };
	const guidance =
		count === 1
			? ""
			: `\nUse skill ${skillName("debug", readProjectConfig(projectRoot).install)}: find the root cause before fixing; do not guess.`;
	const diagnosis =
		debuggerHint && count === maxAttempts - 1 ? `\n${debuggerHint}` : "";
	return {
		type: "continue",
		reason: `${reasonForAttempt(count)}${guidance}${diagnosis}`,
	};
}

function debuggerHint(
	config: ProjectConfig,
	forImplementer = false,
): string | undefined {
	if (!config.debugger) return undefined;
	const handoff = forImplementer
		? ", then pass the diagnosis to the implementer"
		: "";
	return `Before the last fix attempt, call ${subagentCall("debugger")} with the failure log and what was tried. The diagnosis is saved to .trume/advice.md${handoff}.`;
}

export async function verifyStop(
	event: Extract<HookEvent, { kind: "stop" }>,
	projectRoot: string,
	enforce = true,
): Promise<VerifyDecision> {
	// A shadowed tdd gate blocks nothing and needs no red run, but the task still
	// moves on, or it could never be done.
	const recordFailure = enforce
		? recordVerifyFailure.bind(undefined, projectRoot)
		: () => allow;
	const config = readProjectConfig(projectRoot);
	const test = testLabel(projectRoot, config);
	const statePath = stateFilePath(projectRoot);
	acceptSyncedTests(projectRoot);
	let current = readState(statePath);
	const single = config.execution === "single";
	const escalationPath = join(
		projectRoot,
		taskEscalation(current.feature, current.task?.id),
	);
	if (existsSync(escalationPath)) return allow;
	if (current.task?.phase === "blocked") {
		// escalation.md is gone: the user handled it, so resume where the task
		// stopped with fresh retry counters. Tasks blocked before blockedFrom
		// existed stay blocked until `trume task start` or `reopen-test`.
		if (!current.task.blockedFrom || isReviewBlocked(current.task))
			return allow;
		current = withTaskParentLock(projectRoot, () =>
			updateState(statePath, (state) => {
				if (!parallelResumeProblem(state)) resumeBlocked(state);
				return state;
			}),
		);
		if (current.task?.phase === "blocked") return allow;
	}
	if (current.task?.phase === "test" && test !== undefined) {
		const { tests, ignore } = config.paths;
		const scope = { tests, ignore };
		if (JSON.stringify(current.task.testScope) !== JSON.stringify(scope)) {
			const taskId = current.task.id;
			ensureRuntimeDir(projectRoot);
			const refreshed = updateState(statePath, (state) => {
				if (state.task?.phase !== "test" || state.task.id !== taskId) return;
				state.task = refreshTestScope(projectRoot, state.task, scope);
				return state;
			});
			if (!refreshed) return allow;
			current = refreshed;
		}
	}
	const activeTask = current.task;
	const uiReference = designReference(current.feature);
	if (activeTask && activeTask.phase !== "done") {
		const problem = workspaceTestProblem(config);
		if (problem && enforce)
			return { type: "continue", reason: `trume: ${problem}` };
	}

	if (activeTask?.phase === "test") {
		ensureRuntimeDir(projectRoot);
		if (test === undefined) {
			const details = "trume/project.yaml does not set commands.test";
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					"(not set)",
					details,
					(count) =>
						`trume: TEST step could not be verified (attempt ${count}/${maxAttempts}): ${details}.\nNext: Set the test command with trume config test and run the new tests.`,
				);
			});
		}

		const changed = findChangedTestFiles(
			projectRoot,
			activeTask.baseTestSnapshots,
			config.paths.tests,
			config.paths.ignore,
		);
		const reopened = activeTask.reopenedTestSnapshots;
		const redPaths = changed
			.map(({ path }) => path)
			.filter((path) => {
				const hash = reopened?.[path];
				return !hash || !fileMatches(join(projectRoot, path), hash);
			});
		// CODE locks what it finds here, so a parked task's test must be intact.
		const tampered = verifyLockedTestHashes(
			projectRoot,
			parkedTests(current.feature?.tasks),
		);
		if (tampered.length) {
			const details = `locked test files were changed without permission: ${tampered.join(", ")}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: TEST — found ${details} (attempt ${count}/${maxAttempts}).\nNext: Restore the locked version before going on.`,
				);
			});
		}
		// An existing test is edited or added to here, never removed: a deleted
		// file would drop out of every lock below.
		const baselinePaths = Object.keys(activeTask.baseTestSnapshots);
		const removed = baselinePaths.filter(
			(path) => !existsSync(join(projectRoot, path)),
		);
		if (removed.length && enforce) {
			const details = `existing test files were deleted: ${removed.join(", ")}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: TEST step does not pass (attempt ${count}/${maxAttempts}): ${details}.\nNext: Restore them. The TEST step may add or edit tests, not delete existing ones.`,
				);
			});
		}
		// Without the gate, written code is enough to move on.
		const written =
			!enforce &&
			taskPaths(projectRoot, activeTask).some(
				(path) => !path.startsWith("trume/"),
			);
		if (redPaths.length === 0 && !written) {
			// Every changed test is as reopen-test left it.
			const [details, next] = changed.length
				? [
						`the reopened tests are unchanged (${changed.map(({ path }) => path).join(", ")})`,
						"Edit them for the reason that reopened them and run them red.",
					]
				: [
						`no new or edited test file matches paths.tests (${config.paths.tests.join(", ")})`,
						"Add the requirement tests under paths.tests and run them red.",
					];
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: task ${activeTask.id} is at step TEST but ${details} (attempt ${count}/${maxAttempts}).\nNext: ${next}`,
				);
			});
		}

		const changedPaths = changed.map(({ path }) => path);
		const feature = current.feature;
		const featureTask =
			feature?.route === "feature" &&
			activeTask.id.startsWith(`${feature.id}-`);
		// In parallel execution the parent records test evidence from merged tasks.
		const owner =
			featureTask && current.parent
				? readState(stateFilePath(current.parent.root)).feature
				: feature;
		const ownsTask =
			featureTask && owner?.route === "feature" && owner.id === feature.id;
		const recorded = ownsTask ? owner.testReqs : undefined;
		const previous = ownsTask
			? owner.tasks?.find(({ id }) => activeTask.id === `${owner.id}-${id}`)
					?.testReqs
			: undefined;
		const added = new Map<string, string[]>();
		const legacy = new Set<string>();
		const baseline = activeTask.baseTestReqs;
		for (const [path, counts] of Object.entries(
			testReqCounts(projectRoot, changedPaths),
		)) {
			// Beta.2 saved file hashes without REQ counts. Its TEST check
			// required the task's REQs to appear in the changed tests.
			const ids = baseline
				? Object.keys(counts).filter(
						(id) =>
							(counts[id] ?? 0) > (baseline[path]?.[id] ?? 0) ||
							previous?.[path]?.includes(id) ||
							(activeTask.reqs.includes(id) && recorded?.[path]?.includes(id)),
					)
				: activeTask.reqs.filter((id) => Object.hasOwn(counts, id));
			if (ids.length) added.set(path, ids);
			// Legacy features did not record which task introduced a marker.
			if (ownsTask && recorded === undefined)
				for (const id of Object.keys(counts)) legacy.add(id);
		}
		const references = testRequirements(added);
		const missingReqs = activeTask.reqs.filter(
			(id) => !references.has(id) && !legacy.has(id),
		);
		const unknownReqs =
			baseline && featureTask
				? unknownTestRequirements(
						references,
						specReqs(readDoc(projectRoot, feature, "spec")),
					)
				: [];
		const tests = taskTestIds(feature, activeTask);
		let caseProblems: string[] = [];
		if (feature && tests?.length) {
			const evidence = testCaseEvidence(
				projectRoot,
				feature,
				changedPaths,
				tests,
				// Test case IDs restart in each plan, so an earlier feature's TC-2
				// in the same file is not this task's.
				(file, id, count, req = "") =>
					!baseline ||
					count > (baseline[file]?.[id] ?? 0) ||
					Boolean(
						previous?.[file]?.includes(req) || recorded?.[file]?.includes(req),
					),
			);
			for (const [file, ids] of evidence.byFile)
				added.set(file, [...new Set([...(added.get(file) ?? []), ...ids])]);
			caseProblems = testCaseProblems(evidence, testRequirements(added));
		}
		if (
			enforce &&
			(missingReqs.length || unknownReqs.length || caseProblems.length)
		) {
			const details = [
				...(missingReqs.length
					? [
							`the new tests do not mention these requirement ids: ${missingReqs.join(", ")}`,
						]
					: []),
				...unknownReqs,
				...caseProblems,
			].join("; ");
			const next = unknownReqs.length
				? "Match the new tests to the REQ IDs defined in the feature spec and run the tests red."
				: "Name the missing IDs in the test files and run the tests red.";
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: TEST step does not pass (attempt ${count}/${maxAttempts}): ${details}.\nNext: ${next}`,
				);
			});
		}

		const contract = reviewContract(projectRoot, current.feature, config);
		const result = await runSuite(projectRoot, config);
		const red = classifyRedRun(
			result,
			redPaths,
			(path) => repoOf(projectRoot, config, path).repo?.key,
		);
		if (!red.ok && enforce) {
			const log = failurePreview(projectRoot, result.output);
			const details = `${red.reason}\n${log}`;
			return updateState(statePath, (state) => {
				if (existsSync(escalationPath)) return allow;
				// Another session may have moved the task while the tests ran.
				if (state.task?.phase !== "test" || state.task.id !== activeTask.id)
					return allow;
				// A run that already passes is not red; only failing runs count.
				const hint = result.passed ? undefined : debuggerHint(config);
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} stuck in TEST after 3 attempts`,
					test,
					details,
					(count) =>
						`trume: TEST step does not pass (attempt ${count}/${maxAttempts}): ${red.reason}\nNext: Run tests that fail for the missing behavior. Use the output below to fix setup or test errors.\n${log}`,
					hint,
				);
			});
		}

		// Lock the versions that ran red; a save during the run means they did not.
		// Older tests (earlier tasks) stay locked too, so CODE cannot weaken a
		// test it broke.
		const lockedTests = {
			...Object.fromEntries(
				Object.entries(activeTask.baseTestSnapshots).filter(
					([path]) =>
						!removed.includes(path) &&
						inTestScope(path, config.paths.tests, config.paths.ignore),
				),
			),
			...Object.fromEntries(changed.map(({ path, hash }) => [path, hash])),
		};
		return updateState(statePath, (state): VerifyDecision => {
			if (existsSync(escalationPath)) return allow;
			if (state.task?.phase !== "test" || state.task.id !== activeTask.id)
				return allow;
			if (
				contract !==
				reviewContract(
					projectRoot,
					state.feature,
					readProjectConfig(projectRoot),
				)
			)
				return {
					type: "continue",
					reason:
						"trume: TEST — the spec or test configuration changed while the tests ran. Rerun the current tests red before locking them.",
				};
			const latestTests = snapshotTestFiles(
				projectRoot,
				config.paths.tests,
				config.paths.ignore,
			);
			const lockedKeys = Object.keys(lockedTests);
			if (
				lockedKeys.length !== Object.keys(latestTests).length ||
				baselinePaths.some(
					(path) =>
						!removed.includes(path) &&
						!Object.hasOwn(latestTests, path) &&
						!existsSync(join(projectRoot, path)),
				) ||
				lockedKeys.some((path) => !Object.hasOwn(latestTests, path)) ||
				verifyLockedTestHashes(projectRoot, lockedTests).length
			)
				return {
					type: "continue",
					reason:
						"trume: TEST — test files kept changing while the tests ran. Let writes finish and run the tests red again before locking them.",
				};
			state.task = withTask(state.task, {
				phase: "code",
				lockedTests,
				reopenedTestSnapshots: undefined,
				testReqs: Object.fromEntries(added),
				reviewStatus: "pending",
				reviewAttempts: 0,
				codeVerifiedBy: undefined,
				implementerRejectedReason: undefined,
				reviewRejectedReason: undefined,
			});
			delete state.attempts[event.sessionId];
			delete state.lastPassFingerprint;
			return {
				type: "continue",
				reason: `trume: ${red.ok ? "the new tests fail as expected" : "no red run was needed"}; locked ${changedPaths.length} test files (${changedPaths.join(", ")}). Next: CODE step — ${single ? "write product code until every test passes" : `call ${subagentCall("implementer")} to write product code until every test passes`} (locked test files may not be edited).${uiReference}`,
			};
		});
	}

	if (activeTask?.phase === "code" || activeTask?.phase === "refactor") {
		const refactoring = activeTask.phase === "refactor";
		const step = activeTask.phase.toUpperCase();
		const heading = `# trume — Task ${activeTask.id} stuck in ${step} after 3 attempts`;
		const currentCodeTask = (state: RuntimeState) => {
			const task = state.task;
			if (
				task?.phase === activeTask.phase &&
				task.id === activeTask.id &&
				task.reopenLog?.length === activeTask.reopenLog?.length
			)
				return task;
		};
		const tamperedBefore = verifyLockedTestHashes(
			projectRoot,
			activeTask.lockedTests,
		);
		if (tamperedBefore.length > 0) {
			ensureRuntimeDir(projectRoot);
			return updateState(statePath, (state) => {
				const task = currentCodeTask(state);
				if (!task || existsSync(escalationPath)) return allow;
				const tampered = verifyLockedTestHashes(projectRoot, task.lockedTests);
				if (!tampered.length) return allow;
				const details = `locked test files were changed without permission: ${tampered.join(", ")}`;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					heading,
					test ?? "(not set)",
					details,
					(count) =>
						`trume: ${step} — found ${details} (attempt ${count}/${maxAttempts}).\nNext: Restore the locked version before going on.`,
				);
			});
		}
		const role = refactoring ? "code-simplifier" : "implementer";
		const editor = subagentCall(role);
		const finished = (task: typeof activeTask) =>
			refactoring
				? task.refactorFinished
				: single || !enforce || task.codeVerifiedBy;
		if (!finished(activeTask)) {
			ensureRuntimeDir(projectRoot);
			const rejected = refactoring
				? activeTask.refactorRejectedReason
				: activeTask.implementerRejectedReason;
			const reasonDetail =
				rejected ?? `the ${step} step must be done by ${editor}`;
			return updateState(statePath, (state) => {
				const task = currentCodeTask(state);
				if (
					!task ||
					existsSync(escalationPath) ||
					finished(task) ||
					waitOnceForSubagent(state, role)
				)
					return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					heading,
					test ?? "(not set)",
					reasonDetail,
					(count) =>
						`trume: ${step} step does not pass (attempt ${count}/${maxAttempts}): ${reasonDetail}.\nNext: ${taskContextLine(activeTask, { debugger: config.debugger })}`,
				);
			});
		}
		if (test === undefined) {
			ensureRuntimeDir(projectRoot);
			const details = "trume/project.yaml does not set commands.test";
			return updateState(statePath, (state) => {
				if (!currentCodeTask(state) || existsSync(escalationPath)) return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					heading,
					"(not set)",
					details,
					(count) =>
						`trume: ${step} step could not be verified (attempt ${count}/${maxAttempts}): ${details}.\nNext: Set the test command with trume config test and run the suite.`,
				);
			});
		}
		const contract = reviewContract(projectRoot, current.feature, config);
		const { result, after, stable } = await testedRun(() =>
			fullSuiteCheck(projectRoot, config, false),
		);
		ensureRuntimeDir(projectRoot);
		// A green run without a fingerprint ties no code to the review.
		const untraceable =
			result.passed &&
			after === undefined &&
			inGitCheckout(projectRoot, config);
		return updateState(statePath, (state): VerifyDecision => {
			const task = currentCodeTask(state);
			if (!task || existsSync(escalationPath) || !finished(task)) return allow;
			if (
				contract !==
				reviewContract(
					projectRoot,
					state.feature,
					readProjectConfig(projectRoot),
				)
			)
				return changedWhileTesting;
			const tamperedAfter = verifyLockedTestHashes(
				projectRoot,
				task.lockedTests,
			);
			if (tamperedAfter.length > 0) {
				const details = `locked test files were changed without permission: ${tamperedAfter.join(", ")}`;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					heading,
					test,
					details,
					(count) =>
						`trume: found ${details} (attempt ${count}/${maxAttempts}). Restore the locked version before going on.`,
				);
			}
			if (!stable || untraceable) {
				const reason = untraceable
					? "trume: VERIFY — Git could not list the checkout's files, so the green run cannot be tied to the current code.\nNext: Fix what stops git status and git ls-files, then stop again."
					: changedWhileTesting.reason;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					heading,
					test,
					reason,
					(count) => `${reason} (attempt ${count}/${maxAttempts})`,
				);
			}
			if (result.passed) {
				const outside = refactoring
					? filesOutsideScope(projectRoot, task, config.paths)
					: [];
				const scopeWarning = outside.length
					? ` Warning: files outside the Files of task ${activeTask.id} were changed: ${outside.join(", ")}. Give this list to the reviewer; add any required file to the task's Files in ${state.feature?.route === "feature" ? stagePath(state.feature, "plan") : "the plan"}.`
					: "";
				if (outside.length) {
					appendTaskAudit(projectRoot, {
						action: "scope-warning",
						...skillSignalContext(state, event.sessionId),
						taskId: activeTask.id,
						reason: "files outside the task's plan Files",
						targets: outside,
					});
				}
				// The green run, the review diff and the review fingerprint must
				// describe one checkout: recheck after each step that reads it.
				const moved = () =>
					recordFailure(
						state,
						escalationPath,
						event.sessionId,
						heading,
						test,
						changedWhileTesting.reason,
						(count) =>
							`${changedWhileTesting.reason} (attempt ${count}/${maxAttempts})`,
					);
				const tested = () => suiteFingerprint(projectRoot, config) === after;
				const reviewFingerprint = suiteFingerprint(projectRoot, config, true);
				if (!tested()) return moved();
				if (config.mode === "inherit")
					refreshCharacterizationProofs(projectRoot, state, task);
				// Per-repository suites omit shared product files from their fingerprint.
				const reviewedProduct =
					refactoring && config.repos
						? productSnapshot(projectRoot, task)
						: undefined;
				const diffProblem = writeReviewDiff(projectRoot, task);
				if (diffProblem) {
					const reason = `trume: VERIFY — the review diff is incomplete (${diffProblem}).\nNext: Fix the Git problem or split the change, then stop again.`;
					return recordFailure(
						state,
						escalationPath,
						event.sessionId,
						heading,
						test,
						reason,
						(count) => `${reason} (attempt ${count}/${maxAttempts})`,
					);
				}
				if (
					!tested() ||
					suiteFingerprint(projectRoot, config, true) !== reviewFingerprint
				)
					return moved();
				// REFACTOR leaves the findings to code-simplifier, and one more failed
				// review blocks the task: say once that nothing was fixed yet.
				if (
					enforce &&
					!refactoring &&
					task.reviewStatus === "failed" &&
					task.reviewAttempts &&
					task.reviewedProduct !== undefined &&
					task.reviewedProduct === productSnapshot(projectRoot, task) &&
					!state.attempts[event.sessionId]
				) {
					const reason = `the product code has not changed since the failed review in ${task.lastReviewFile}`;
					return recordFailure(
						state,
						escalationPath,
						event.sessionId,
						heading,
						test,
						reason,
						(count) =>
							`trume: CODE — ${reason} (attempt ${count}/${maxAttempts}).\nNext: Fix the findings in product code before the next review.`,
					);
				}
				delete state.attempts[event.sessionId];
				rmSync(adviceFilePath(projectRoot), { force: true });
				if (!refactoring) {
					state.task = withTask(task, {
						phase: "refactor",
						refactorFinished: undefined,
						refactorRejectedReason: undefined,
					});
					return {
						type: "continue",
						reason: `${taskContextLine(state.task)} CODE is green and every test passes.`,
					};
				}
				if (after === undefined) delete state.lastPassFingerprint;
				else state.lastPassFingerprint = after;
				state.task = withTask(task, {
					phase: "review",
					refactorFinished: undefined,
					reviewStatus: "pending",
					reviewRejectedReason: undefined,
					reviewFingerprint: reviewFingerprint ?? null,
					reviewedProduct,
					reviewContract: contract,
				});
				return {
					type: "continue",
					reason: `trume: every test passes. Next: call ${subagentCall("reviewer")} to review the code and return Reviewed: task ${activeTask.id} followed by VERDICT: pass or VERDICT: fail.${uiReference}${scopeWarning}`,
				};
			}
			state.task = withTask(
				task,
				refactoring
					? { refactorFinished: undefined }
					: { codeVerifiedBy: undefined },
			);
			const { feature } = state;
			const retry = refactoring
				? "Call code-simplifier to undo or correct its change and rerun the suite. Keep tests locked."
				: feature?.approvals?.spec && !specStillApproved(projectRoot, feature)
					? `${stagePath(feature, "spec")} changed since its approval. If a requirement of this task changed, get the spec reviewed and approved, then ask the user to run trume task reopen-test --reason "<why>" in their terminal. Otherwise fix the product code.`
					: "Fix the cause in product code and rerun the suite.";
			const log = failurePreview(projectRoot, result.output);
			const details = result.problem ? `${result.problem}\n${log}` : log;
			return recordFailure(
				state,
				escalationPath,
				event.sessionId,
				heading,
				test,
				details,
				(count) =>
					`trume: ${step} — tests do not pass yet (attempt ${count}/${maxAttempts}): ${test}\nNext: ${retry}\n${details}`,
				debuggerHint(config, !single && !refactoring),
			);
		});
	}

	if (activeTask?.phase === "review") {
		ensureRuntimeDir(projectRoot);
		const reviewer = subagentCall("reviewer");
		const details =
			activeTask.reviewRejectedReason ??
			`no valid review result from ${reviewer} yet`;
		return updateState(statePath, (state) => {
			if (
				existsSync(escalationPath) ||
				state.task?.phase !== "review" ||
				state.task.id !== activeTask.id
			)
				return allow;
			if (waitOnceForSubagent(state, "reviewer")) return allow;
			return recordFailure(
				state,
				escalationPath,
				event.sessionId,
				`# trume — Task ${activeTask.id} stuck in REVIEW after 3 attempts`,
				test ?? "(review)",
				details,
				(count) =>
					`trume: REVIEW step is not complete (attempt ${count}/${maxAttempts}): ${details}.\nNext: Call ${reviewer} for Reviewed: task ${activeTask.id} and a VERDICT: pass or VERDICT: fail.`,
			);
		});
	}

	// Same rule as Guard: a reviewed task holds its locks until Stop closes its
	// plan task; after that the tests are free to change.
	if (activeTask && isClosingTask(activeTask, current.feature)) {
		const tamperedDone = verifyLockedTestHashes(
			projectRoot,
			activeTask.lockedTests,
		);
		if (tamperedDone.length > 0) {
			ensureRuntimeDir(projectRoot);
			const details = `locked test files were changed without permission: ${tamperedDone.join(", ")}`;
			return updateState(statePath, (state) => {
				if (
					existsSync(escalationPath) ||
					state.task?.id !== activeTask.id ||
					!isClosingTask(state.task, state.feature)
				)
					return allow;
				return recordFailure(
					state,
					escalationPath,
					event.sessionId,
					`# trume — Task ${activeTask.id} had its tests changed after it was done`,
					test ?? "(not set)",
					details,
					(count) =>
						`trume: DONE — found ${details} (attempt ${count}/${maxAttempts}).\nNext: Restore the locked version.`,
				);
			});
		}
	}

	if (test === undefined) return allow;
	// Code that is back at the last green run counts as passing again.
	const greenAgain = () => {
		if (!Object.hasOwn(current.attempts, event.sessionId)) return allow;
		return updateState(statePath, (state) => {
			delete state.attempts[event.sessionId];
			rmSync(adviceFilePath(projectRoot), { force: true });
			return allow;
		});
	};
	const before = suiteFingerprint(projectRoot, config);
	const baseline = Object.hasOwn(current.baselines ?? {}, event.sessionId)
		? current.baselines?.[event.sessionId]
		: undefined;
	if (!current.retryVerification && before !== undefined) {
		if (before === current.lastPassFingerprint) return greenAgain();
		if (before === baseline) return allow;
	}

	const packageBaseline = Object.hasOwn(
		current.checkoutBaselines ?? {},
		event.sessionId,
	)
		? current.checkoutBaselines?.[event.sessionId]
		: undefined;
	const task = JSON.stringify(current.task);
	const feature = JSON.stringify(current.feature);
	const canSave = (state: RuntimeState) =>
		!existsSync(escalationPath) &&
		JSON.stringify(state.task) === task &&
		JSON.stringify(state.feature) === feature;
	const check = () =>
		current.retryVerification
			? fullSuiteCheck(projectRoot, config, false, canSave)
			: stopSuite(projectRoot, config, packageBaseline, canSave);
	const scoped = config.packages ? check() : undefined;
	if (
		!current.retryVerification &&
		scoped?.fingerprint !== undefined &&
		scoped.fingerprint === current.lastPassFingerprint
	)
		return greenAgain();
	const { result, after, stable, label } = await testedRun(check, scoped);
	const checkedTest = label ?? test;
	ensureRuntimeDir(projectRoot);
	return updateState(statePath, (state): VerifyDecision => {
		if (!canSave(state)) return allow;
		const { sessionId } = event;
		// Files that never settle count against the same retry limit.
		if (!stable)
			return recordFailure(
				state,
				escalationPath,
				sessionId,
				"# trume — Files kept changing while the tests ran after 3 attempts",
				checkedTest,
				changedWhileTesting.reason,
				(count) =>
					`${changedWhileTesting.reason} (attempt ${count}/${maxAttempts})`,
			);
		if (result.passed) {
			delete state.retryVerification;
			if (after === undefined) delete state.lastPassFingerprint;
			else state.lastPassFingerprint = after;
			delete state.attempts[sessionId];
			rmSync(adviceFilePath(projectRoot), { force: true });
			return allow;
		}
		const log = failurePreview(projectRoot, result.output);
		const details = result.problem ? `${result.problem}\n${log}` : log;
		return recordFailure(
			state,
			escalationPath,
			sessionId,
			"# trume — Tests still failing after 3 attempts",
			checkedTest,
			details,
			(count) =>
				`trume: VERIFY — tests do not pass yet (attempt ${count}/${maxAttempts}): ${checkedTest}\nNext: Find and fix the cause in the output below, then rerun the tests.\n${details}`,
			debuggerHint(config),
		);
	});
}

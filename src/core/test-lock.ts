import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { readDoc, specStillApproved } from "./feature-documents.ts";
import { matchesAnyGlob } from "./globs.ts";
import { sha256 } from "./hash.ts";
import { taskEscalation } from "./layout.ts";
import {
	edgeCaseProblems,
	parsePlan,
	planTestCases,
	sameTaskScope,
	specReqs,
	taskRevision,
} from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { repoOf } from "./repos.ts";
import { skillSignalContext } from "./skill-signals.ts";
import {
	adviceFilePath,
	type Feature,
	isClosingTask,
	type RuntimeState,
	readState,
	stateFilePath,
	type TaskState,
	updateState,
} from "./state.ts";
import { snapshotFiles } from "./task-changes.ts";
import { parallelResumeProblem, withTaskParentLock } from "./task-locks.ts";
import type { SuiteResult } from "./test-runner.ts";
import { specReviewVersion } from "./user-turn.ts";

// Only an error line counts: a test named "rejects SyntaxError" or an
// assertion message quoting one is a normal failure.
const syntaxErrorPattern =
	/^\s*(?:error:\s*)?(?:(?:SyntaxError|IndentationError|TabError|ParseError)\b|Unterminated string|Unexpected token)|^\s*error:\s*Expected ["'`][^"'`]+["'`] but found/im;

export function hashFile(absolutePath: string): string {
	return sha256(readFileSync(absolutePath));
}

export function inTestScope(
	path: string,
	testGlobs: readonly string[],
	ignoreGlobs: readonly string[],
): boolean {
	return !matchesAnyGlob(path, ignoreGlobs) && matchesAnyGlob(path, testGlobs);
}

export function snapshotTestFiles(
	projectRoot: string,
	testGlobs: readonly string[],
	ignoreGlobs: readonly string[],
): Record<string, string> {
	return snapshotFiles(projectRoot, (path) =>
		inTestScope(path, testGlobs, ignoreGlobs),
	);
}

export function findChangedTestFiles(
	projectRoot: string,
	baseSnapshots: Record<string, string>,
	testGlobs: readonly string[],
	ignoreGlobs: readonly string[],
): { path: string; hash: string }[] {
	const current = snapshotTestFiles(projectRoot, testGlobs, ignoreGlobs);
	const changed: { path: string; hash: string }[] = [];
	for (const [path, hash] of Object.entries(current)) {
		if (!Object.hasOwn(baseSnapshots, path) || baseSnapshots[path] !== hash) {
			changed.push({ path, hash });
		}
	}
	return changed;
}

// A task also locks unchanged baseline tests. They belong to its baseline
// and may include pending edits from tasks parked in TEST.
export function changedLockedTests({
	lockedTests,
	baseTestSnapshots,
}: TaskState): Record<string, string> {
	return Object.fromEntries(
		Object.entries(lockedTests).filter(
			([file, hash]) => hash !== baseTestSnapshots[file],
		),
	);
}

function testReferenceCounts(
	projectRoot: string,
	files: readonly string[],
	pattern: RegExp,
): Record<string, Record<string, number>> {
	const byFile: [string, Record<string, number>][] = [];
	for (const file of files) {
		const path = join(projectRoot, file);
		if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
		const text = readFileSync(path, "utf8");
		const ids = text.match(pattern);
		if (!ids) continue;
		const counts: Record<string, number> = {};
		for (const id of ids) counts[id] = (counts[id] ?? 0) + 1;
		byFile.push([file, counts]);
	}
	return Object.fromEntries(byFile);
}

export function testReqCounts(projectRoot: string, files: readonly string[]) {
	return testReferenceCounts(
		projectRoot,
		files,
		/(?<![A-Za-z0-9_-])REQ-\d+(?![A-Za-z0-9_-])/g,
	);
}

export function testCaseCounts(projectRoot: string, files: readonly string[]) {
	return testReferenceCounts(
		projectRoot,
		files,
		/(?<![A-Za-z0-9_-])TC-\d+(?![A-Za-z0-9_-])/g,
	);
}

export function carryTestBaseline(
	root: string,
	task: TaskState,
	completedTests: Record<string, string>,
): TaskState {
	const files = Object.keys(completedTests);
	const refresh = (
		base: TaskState["baseTestReqs"],
		count: typeof testReqCounts,
	) => {
		if (!base) return undefined;
		const next = { ...base };
		for (const file of files) delete next[file];
		return Object.assign(next, count(root, files));
	};
	return {
		...task,
		baseTestSnapshots: { ...task.baseTestSnapshots, ...completedTests },
		baseTestReqs: refresh(task.baseTestReqs, testReqCounts),
		baseTestCases: refresh(task.baseTestCases, testCaseCounts),
	};
}

// Files newly included by the configured globs need a baseline before they
// can provide evidence. Keep the original hashes for files already in scope.
export function refreshTestScope(
	root: string,
	task: TaskState,
	paths: NonNullable<TaskState["testScope"]>,
): TaskState {
	const { testScope } = task;
	if (!testScope) return { ...task, testScope: paths };
	const included = Object.fromEntries(
		Object.entries(snapshotTestFiles(root, paths.tests, paths.ignore)).filter(
			([file]) =>
				!Object.hasOwn(task.baseTestSnapshots, file) &&
				!inTestScope(file, testScope.tests, testScope.ignore),
		),
	);
	return { ...carryTestBaseline(root, task, included), testScope: paths };
}

export function recordTestPaths(feature: Feature, files: string[]): void {
	if (!feature.layeredPlan || !feature.testReqs) return;
	for (const file of files)
		if (!Object.hasOwn(feature.testReqs, file)) feature.testReqs[file] = [];
	feature.testPathsRecorded = true;
}

export function featureTestEvidence(
	root: string,
	feature: Feature,
	...tasks: (TaskState | undefined)[]
): Pick<Feature, "testReqs" | "testCases"> {
	if (feature.testReqs === undefined) return {};
	const reqs = new Map(Object.entries(feature.testReqs));
	const cases = new Map(Object.entries(feature.testCases ?? {}));
	let plan: ReturnType<typeof planTestCases> | undefined;
	for (const task of tasks) {
		if (
			!task ||
			!feature.tasks?.some(({ id }) => task.id === `${feature.id}-${id}`)
		)
			continue;
		// Before the first ownership list replaces legacy evidence, retain
		// completed cases already present in this task's test baseline.
		const taskCases = { ...task.testCases };
		for (const file of Object.keys(taskCases)) {
			const owned = feature.testReqs[file];
			if (cases.has(file) || !owned?.length) continue;
			if (!task.baseTestCases) {
				// An older task cannot replace unknown ownership with an empty list.
				delete taskCases[file];
				continue;
			}
			const baseline = task.baseTestCases[file];
			if (!baseline) continue;
			plan ??= planTestCases(readDoc(root, feature, "plan"));
			cases.set(
				file,
				plan
					.filter(
						({ id, req, task }) =>
							baseline[id] &&
							owned.includes(req) &&
							feature.tasks?.some((entry) => entry.done && entry.id === task),
					)
					.map(({ id }) => id),
			);
		}
		for (const [byFile, markers] of [
			[reqs, task.testReqs],
			[cases, taskCases],
		] as const)
			for (const [file, ids] of Object.entries(markers ?? {}))
				byFile.set(file, [...new Set([...(byFile.get(file) ?? []), ...ids])]);
	}
	return {
		testReqs: Object.fromEntries(reqs),
		...(cases.size && { testCases: Object.fromEntries(cases) }),
	};
}

export function testRequirements(
	byFile: Iterable<readonly [string, readonly string[]]>,
): Map<string, string[]> {
	const references = new Map<string, string[]>();
	for (const [file, ids] of byFile) {
		for (const id of ids) {
			const paths = references.get(id);
			if (paths) paths.push(file);
			else references.set(id, [file]);
		}
	}
	return references;
}

export function unknownTestRequirements(
	references: ReadonlyMap<string, string[]>,
	reqs: readonly string[],
): string[] {
	const known = new Set(reqs);
	const problems: string[] = [];
	for (const [id, files] of references) {
		if (!known.has(id))
			problems.push(
				`${id} is not defined in the spec (mentioned in ${files.join(", ")})`,
			);
	}
	return problems;
}

export const rootTestProblem = (file: string) =>
	`${file} is outside the configured repositories. Set a root commands.test in trume/project.yaml or move the test into a repository.`;

export function testRunnerProblem(
	root: string,
	config: ProjectConfig,
	file: string,
): string | undefined {
	if (!config.repos || config.commands.test) return undefined;
	const { repo } = repoOf(root, config, file);
	if (!repo) return rootTestProblem(file);
	if (!repo.commands.test)
		return `${file} has no configured test runner in ${repo.key}.`;
}

export function classifyRedRun(
	result: SuiteResult,
	newTests: readonly string[] = [],
	repoForTest?: (file: string) => string | undefined,
): { ok: true } | { ok: false; reason: string } {
	if (result.problem) return { ok: false, reason: result.problem };
	if (result.passed) {
		return {
			ok: false,
			reason:
				"the tests already pass — the Test step needs new tests that fail (red) before code is written",
		};
	}
	const plain = stripVTControlCharacters(result.output);
	if (syntaxErrorPattern.test(plain)) {
		return {
			ok: false,
			reason:
				"the tests have a syntax error — fix the test syntax before they are locked",
		};
	}
	// ponytail: runners name the failing file (or its basename) in the output;
	// a red suite that names none of the new tests failed somewhere else.
	// A silent single runner gives nothing to judge and can still count as red.
	// Separate repo runs must have evidence in the test's own repo output.
	// A line that reports the new test as passing does not make it red.
	const { repoResults } = result;
	const passLine = /^\s*(?:\(pass\)|pass\b|ok\b|✓|√|✔)|\bpassed\b/;
	const fileHeading = /^(.+\.[a-z]\w*):\s*$/;
	// The path written before a name must fit the test's own path, so
	// "api/login.test.ts" does not count for "web/login.test.ts".
	const matchesPath = (path: string, reported: string) => {
		const name = reported.replaceAll("\\", "/").replace(/^\.\//, "");
		return `/${path}`.endsWith(`/${name}`) || name.endsWith(`/${path}`);
	};
	const namesPath = (line: string, path: string, name: string) => {
		for (
			let at = line.indexOf(name);
			at >= 0;
			at = line.indexOf(name, at + 1)
		) {
			if (/^(?:[\w-]|\.\w)/.test(line.slice(at + name.length))) continue;
			const before = line.slice(0, at);
			const prefix = /[^\s'"`()[\]:]*$/.exec(before)?.[0] ?? "";
			if (matchesPath(path, prefix + name)) return true;
		}
		return false;
	};
	const named = newTests.some((test) => {
		const repoRun = repoResults?.get(repoForTest?.(test) ?? "");
		if (repoResults && repoRun?.passed !== false) return false;
		const path = test.toLowerCase();
		const output = repoRun ? stripVTControlCharacters(repoRun.output) : plain;
		const lines = output.toLowerCase().split(/\r?\n/);
		const file = path.split("/").pop() ?? "";
		const stem = file.replace(/\.[^.]+$/, "");
		const pathStem = path.slice(0, path.length - file.length) + stem;
		const namesTest = (line: string) =>
			namesPath(line, path, file) ||
			(stem.length > 2 && namesPath(line, pathStem, stem));
		let section: boolean | undefined;
		return lines.some((line) => {
			const result = /^\s*(fail|pass)(?:ed)?\s+/.exec(line);
			if (result) return result[1] === "fail" && namesTest(line);
			const bun = /^\s*\((fail|pass)\)\s/.exec(line);
			if (bun) return bun[1] === "fail" && (section ?? namesTest(line));
			const heading = fileHeading.exec(line)?.[1];
			if (heading) {
				section = matchesPath(path, heading.trim());
				return false;
			}
			// Bun lists both green and red files. Its result lines belong to
			// the preceding file header, which is not itself a result.
			if (section !== undefined) {
				// Bun can fail to load a module before printing a (fail) result.
				if (!section || !/^\s*\w*error:/.test(line)) return false;
				return [...line.matchAll(/(["'])(.*?)\1/g)].some(([, , source]) =>
					matchesPath(path, source ?? ""),
				);
			}
			return namesTest(line) && !passLine.test(line);
		});
	});
	if (newTests.length && (repoResults || plain.trim()) && !named) {
		return {
			ok: false,
			reason: `the failing output does not name the new tests (${newTests.join(", ")}) — an existing test may be failing; make the new tests fail and fix unrelated failures first`,
		};
	}
	return { ok: true };
}

export function verifyLockedTestHashes(
	projectRoot: string,
	lockedTests: Record<string, string>,
): string[] {
	const tampered: string[] = [];
	for (const [relativePath, expectedHash] of Object.entries(lockedTests)) {
		const absolutePath = join(projectRoot, relativePath);
		if (!existsSync(absolutePath)) {
			tampered.push(relativePath);
			continue;
		}
		try {
			if (hashFile(absolutePath) !== expectedHash) tampered.push(relativePath);
		} catch {
			tampered.push(relativePath);
		}
	}
	return tampered.sort((a, b) => a.localeCompare(b));
}

// While the user has the test lock open, edits to locked tests are accepted:
// the lock follows the current files (deleted ones drop out). Returns the
// paths whose lock changed.
// Parked blocked tasks keep their locks too, so they follow the files as well.
export function relockTests(
	projectRoot: string,
	state?: RuntimeState,
): string[] {
	if (!state) {
		const statePath = stateFilePath(projectRoot);
		if (!existsSync(statePath)) return [];
		return updateState(statePath, (latest) => relockTests(projectRoot, latest));
	}
	const all = new Set<string>();
	const relock = <T extends TaskState>(task: T): T => {
		const changed = verifyLockedTestHashes(projectRoot, task.lockedTests);
		if (!changed.length) return task;
		const lockedTests = { ...task.lockedTests };
		for (const relativePath of changed) {
			all.add(relativePath);
			const absolutePath = join(projectRoot, relativePath);
			if (existsSync(absolutePath)) {
				lockedTests[relativePath] = hashFile(absolutePath);
			} else {
				delete lockedTests[relativePath];
			}
		}
		return { ...task, lockedTests };
	};
	if (state.task) state.task = relock(state.task);
	for (const planTask of state.feature?.tasks ?? [])
		if (planTask.blockedTask)
			planTask.blockedTask = relock(planTask.blockedTask);
	return [...all].sort((a, b) => a.localeCompare(b));
}

function reopenedReqs(
	root: string,
	state: RuntimeState,
	task: TaskState,
): string[] {
	const { feature, parent } = state;
	const entry = feature?.tasks?.find(
		({ id }) => task.id === `${feature.id}-${id}`,
	);
	if (feature?.route !== "feature" || !entry) return task.reqs;
	const owner = parent
		? readState(stateFilePath(parent.root)).feature
		: feature;
	const ownerRoot = parent?.root ?? root;
	const spec = readDoc(ownerRoot, feature, "spec");
	const problem =
		`Update the plan for ${entry.id} to match the approved spec` +
		` in ${ownerRoot} and refresh the task checkout before reopening TEST.` +
		" If its files or dependencies changed, replan the task.";
	if (
		!owner ||
		owner.id !== feature.id ||
		!specStillApproved(ownerRoot, owner, spec) ||
		(parent &&
			specReviewVersion(root, feature) !== specReviewVersion(ownerRoot, owner))
	)
		throw new Error(problem);
	const ids = specReqs(spec);
	const plan = parsePlan(
		readDoc(ownerRoot, feature, "plan"),
		ids,
		feature.layeredPlan,
	);
	const revised = plan.tasks.find(({ id }) => id === entry.id);
	if (
		task.reqs.every((id) => ids.includes(id)) &&
		revised &&
		JSON.stringify(revised.reqs) === JSON.stringify(task.reqs) &&
		JSON.stringify(taskRevision(revised)) ===
			JSON.stringify(taskRevision(entry))
	)
		return task.reqs;
	const local = parent
		? parsePlan(
				readDoc(root, feature, "plan"),
				ids,
				feature.layeredPlan,
			).tasks.find(({ id }) => id === entry.id)
		: revised;
	if (
		!revised ||
		!local ||
		!sameTaskScope(revised, local) ||
		plan.problems.length ||
		edgeCaseProblems(plan.tasks, owner.tasks).length ||
		JSON.stringify([entry.files, entry.depends]) !==
			JSON.stringify([revised.files, revised.depends])
	)
		throw new Error(problem);
	Object.assign(entry, taskRevision(revised));
	return revised.reqs;
}

export function reopenTest(projectRoot: string, reason: string): TaskState {
	const cleanedReason = reason.trim();
	if (!cleanedReason) {
		throw new Error("Give a reason for unlocking the tests (--reason).");
	}
	ensureRuntimeDir(projectRoot);
	const statePath = stateFilePath(projectRoot);
	let unlockedTests: string[] = [];
	let signal = {};
	const updated = withTaskParentLock(projectRoot, () =>
		updateState(statePath, (state) => {
			if (!state.task) {
				throw new Error("No task is active to unlock.");
			}
			if (state.task.phase === "test") {
				throw new Error(
					`Task ${state.task.id} is at the Test step (its tests are not locked yet).`,
				);
			}
			if (
				state.task.phase === "done" &&
				!isClosingTask(state.task, state.feature)
			) {
				throw new Error(
					`Task ${state.task.id} is done. Open a new task for further changes.`,
				);
			}
			const slotProblem = parallelResumeProblem(state);
			if (slotProblem) throw new Error(slotProblem);
			const { tests, ignore } = readProjectConfig(projectRoot).paths;
			const task = refreshTestScope(projectRoot, state.task, { tests, ignore });
			unlockedTests = Object.keys(state.task.lockedTests);
			signal = skillSignalContext(state);
			const reopenLog = [
				...(state.task.reopenLog ?? []),
				{ at: new Date().toISOString(), reason: cleanedReason },
			];
			// Rebuilt from scratch so review, subagent and blocked markers reset.
			const reopened: TaskState = {
				id: state.task.id,
				phase: "test",
				reqs: reopenedReqs(projectRoot, state, task),
				...(state.task.files !== undefined && { files: state.task.files }),
				...(state.task.baseCommits !== undefined && {
					baseCommits: state.task.baseCommits,
				}),
				parkedReview: task.parkedReview,
				...(state.task.baseChanges !== undefined && {
					baseChanges: state.task.baseChanges,
				}),
				baseTestSnapshots: task.baseTestSnapshots,
				baseTestCases: task.baseTestCases,
				testScope: { tests, ignore },
				reopenedTestSnapshots: snapshotTestFiles(projectRoot, tests, ignore),
				...(task.baseTestReqs !== undefined && {
					baseTestReqs: task.baseTestReqs,
				}),
				...(state.task.characterizationSnapshots !== undefined && {
					characterizationSnapshots: state.task.characterizationSnapshots,
				}),
				lockedTests: {},
				reviewStatus: "pending",
				reviewAttempts: 0,
				reopenLog,
			};
			const owned = Object.keys(changedLockedTests(task));
			for (const { blockedTask } of state.feature?.tasks ?? []) {
				if (!blockedTask || blockedTask.id === task.id) continue;
				const { lockedTests, baseTestSnapshots } = blockedTask;
				for (const file of owned)
					if (lockedTests[file] === baseTestSnapshots[file])
						delete lockedTests[file];
			}
			state.task = reopened;
			state.attempts = {};
			delete state.lastPassFingerprint;
			rmSync(join(projectRoot, taskEscalation(state.feature, reopened.id)), {
				force: true,
			});
			return reopened;
		}),
	);
	rmSync(adviceFilePath(projectRoot), { force: true });
	appendTaskAudit(projectRoot, {
		action: "reopen-test",
		...signal,
		taskId: updated.id,
		reason: cleanedReason,
		targets: unlockedTests,
	});
	return updated;
}

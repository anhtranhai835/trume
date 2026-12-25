import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { readDoc, specStillApproved } from "./feature-documents.ts";
import { git, gitOutput } from "./git.ts";
import { matchesAnyGlob } from "./globs.ts";
import { matchesHash, sha256 } from "./hash.ts";
import { taskEscalation } from "./layout.ts";
import {
	edgeCaseProblems,
	parsePlan,
	sameTaskScope,
	specReqs,
	taskRevision,
} from "./plan.ts";
import { readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos, repoOf } from "./repos.ts";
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
import { discardTask, newTask, openTask } from "./task.ts";
import { changedFiles, snapshotFiles } from "./task-changes.ts";
import { parallelResumeProblem, withTaskParentLock } from "./task-locks.ts";
import { passLine, type SuiteResult } from "./test-runner.ts";
import { sameSpecDocuments } from "./user-turn.ts";

// Only an error line counts: a test named "rejects SyntaxError" or an
// assertion message quoting one is a normal failure. So is an export that the
// product module does not have yet, or product code that parses bad JSON. An
// error whose first stack frame is not the runtime's loader was thrown by code
// that ran, such as new RegExp("("). Jest and Vitest print a code frame before
// the stack, and Vitest marks a stack frame with ❯.
const syntaxErrorPattern =
	/^\s*(?:error:\s*)?(?:(?:SyntaxError|IndentationError|TabError|ParseError)\b(?!:.*(?:\bJSON\b|\bExport named\b|\brequested module\b))(?!.*(?:\r?\n(?!\s*(?:at|❯|●|✖|×|FAIL|not ok) ).*){0,12}\r?\n\s*(?:at|❯) (?!.*(?:node:|node_modules)))|Unterminated string|Unexpected token)|^\s*error:\s*Expected ["'`][^"'`]+["'`] but found/im;

// Compiler errors for a file that cannot be parsed. They count only next to
// the new test's name: the TEST step cannot fix broken product code.
const parseErrorPattern =
	/^\s*error: (?:Unexpected (?:end of file|[^\w\s]{1,3})|Syntax Error)\s*$|^E\s+(?:SyntaxError|IndentationError|TabError)\b|\bTransform failed with\b|\berror TS1(?:0\d|1[0-6])\d\b|:\d+: syntax error: |:\d+:\d+: expected .+, found |\berror CS(?:100[1-3]|1010|102[26]|151[349]|1525)\b|\bcontent contains invalid JS syntax\b|\bsyntax error, unexpected\b|\bNo test suite found in file\b|\btest suite must contain at least one test\b|\.java:(?:\d+:|\[\d+,\d+\]) .{0,200}\bexpected\s*$/i;

// Lines that name a test without saying it failed: a pytest progress line
// with no F or E, a skipped test, a TAP heading, a pass mark behind a workspace
// prefix, Cargo's heading for a test file, and the source of something the
// test printed.
const neutralLine =
	/\.py [.sx]+(?:\s+\[\s*\d+%\])?\s*$|\.py::.* (?:skipped|xfail)\b|^\s*# subtest:|^\s*skipped \[|^\s*running (?:unittests )?\S+\.rs \(|(?:^|:)\s*[✓√✔↓]\s|^\s*(?:stdout|stderr) \||^\s*at object\.(?:log|info|warn|error|debug) \(/;

export function hashFile(absolutePath: string): string {
	return sha256(readFileSync(absolutePath));
}

export function fileMatches(absolutePath: string, hash: string): boolean {
	return matchesHash(readFileSync(absolutePath), hash);
}

export function inTestScope(
	path: string,
	testGlobs: readonly string[],
	ignoreGlobs: readonly string[],
): boolean {
	// A passing run adds new entries to a.test.js.snap itself, so a snapshot
	// file cannot be locked. Its changes show in the review diff.
	return (
		!path.endsWith(".snap") &&
		!matchesAnyGlob(path, ignoreGlobs) &&
		matchesAnyGlob(path, testGlobs)
	);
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
		const base = Object.hasOwn(baseSnapshots, path)
			? baseSnapshots[path]
			: undefined;
		if (!base || !fileMatches(join(projectRoot, path), base))
			changed.push({ path, hash });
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

// The tests that blocked tasks wrote. They stay locked while other work goes
// on; the older tests those tasks also locked are free for the next task.
export function parkedTests(
	tasks: Feature["tasks"] = [],
): Record<string, string> {
	return Object.assign(
		{},
		...tasks.map(({ blockedTask }) =>
			blockedTask ? changedLockedTests(blockedTask) : {},
		),
	);
}

function countIds(text: string, pattern: RegExp) {
	const ids = text.match(pattern);
	if (!ids) return undefined;
	const counts: Record<string, number> = {};
	for (const id of ids) counts[id] = (counts[id] ?? 0) + 1;
	return counts;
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
		const counts = countIds(readFileSync(path, "utf8"), pattern);
		if (counts) byFile.push([file, counts]);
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

const taskIds = /(?<![A-Za-z0-9_-])(?:REQ|TC)-\d+(?![A-Za-z0-9_-])/g;

// What a task's tests start from, so that an ID an earlier feature left in the
// file does not count as this task's own.
export function testIdCounts(projectRoot: string, files: readonly string[]) {
	return testReferenceCounts(projectRoot, files, taskIds);
}

// Uncommitted work in a reattached worktree is the task's own. The task starts
// from the branch's last commit, or its red tests would count as old ones.
export function startFromHead(root: string): void {
	const config = readProjectConfig(root);
	const { tests, ignore } = config.paths;
	const own = Object.keys(changedFiles(root) ?? {});
	if (!own.length) return;
	updateState(stateFilePath(root), ({ task }) => {
		if (!task) return;
		if (task.baseChanges) task.baseChanges = {};
		for (const file of own) {
			if (!inTestScope(file, tests, ignore)) continue;
			delete task.baseTestSnapshots[file];
			delete task.baseTestReqs?.[file];
			const { repo, path } = repoOf(root, config, file);
			const head = repo && gitOutput(repo.dir, ["show", `HEAD:./${path}`]);
			if (!head) continue;
			task.baseTestSnapshots[file] = sha256(head);
			const counts = countIds(head.toString("utf8"), taskIds);
			if (counts && task.baseTestReqs) task.baseTestReqs[file] = counts;
		}
	});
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
	const baseTestReqs = task.baseTestReqs && { ...task.baseTestReqs };
	if (baseTestReqs) {
		const files = Object.keys(completedTests);
		for (const file of files) delete baseTestReqs[file];
		Object.assign(baseTestReqs, testIdCounts(root, files));
	}
	return {
		...task,
		baseTestSnapshots: { ...task.baseTestSnapshots, ...completedTests },
		baseTestReqs,
	};
}

// Tests that other tasks finished while this one waited join its baseline, or
// it would take them for its own. Past TEST it keeps them locked as well.
export function carryFinishedTests(
	root: string,
	task: TaskState,
	finished: Record<string, string>,
): TaskState {
	const own = changedLockedTests(task);
	const carried = carryTestBaseline(
		root,
		task,
		Object.fromEntries(
			Object.entries(finished).filter(([file]) => !Object.hasOwn(own, file)),
		),
	);
	return task.blockedFrom === "test"
		? carried
		: { ...carried, lockedTests: { ...task.lockedTests, ...finished } };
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

export function featureTestReqs(
	feature: Feature,
	...tasks: (TaskState | undefined)[]
): Feature["testReqs"] {
	if (feature.testReqs === undefined) return undefined;
	return mergeTestReqs(
		feature.testReqs,
		...tasks.map((task) =>
			feature.tasks?.some(({ id }) => task?.id === `${feature.id}-${id}`)
				? task?.testReqs
				: undefined,
		),
	);
}

function mergeTestReqs(...sources: Feature["testReqs"][]) {
	const byFile = new Map<string, string[]>();
	for (const source of sources) {
		for (const [file, ids] of Object.entries(source ?? {})) {
			byFile.set(file, [...new Set([...(byFile.get(file) ?? []), ...ids])]);
		}
	}
	return Object.fromEntries(byFile);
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

export function classifyRedRun(
	result: SuiteResult,
	newTests: readonly string[] = [],
	repoForTest?: (file: string) => string | undefined,
): { ok: true } | { ok: false; reason: string } {
	if (result.repoResults) {
		const outside = newTests.find((file) => !repoForTest?.(file));
		if (outside) return { ok: false, reason: rootTestProblem(outside) };
	}
	if (result.problem) return { ok: false, reason: result.problem };
	if (result.passed) {
		return {
			ok: false,
			reason:
				"the tests already pass — the Test step needs new tests that fail (red) before code is written",
		};
	}
	// A pytest warning names a test whatever its result. Monorepo runners put
	// the package and script before each line: "packages/a test: ", "a:test: ".
	// TAP prints an error as comments, and Maven names a class with dots.
	const readable = (output: string) =>
		stripVTControlCharacters(output)
			.replace(/^=+ warnings summary =+$.*?(?=^=+ |(?![\s\S]))/gms, "")
			.replace(/^@?[\w./-]+[ :]test(?::[\w-]+)?: ?/gm, "")
			.replace(/^#(?: (?=\s*(?:SyntaxError\b|at ))|$)/gm, "")
			.replace(/(?<=<<< (?:FAILURE|ERROR)! -- in )\S+/g, (name) =>
				name.replaceAll(".", "/"),
			);
	const plain = readable(result.output);
	const syntaxError = {
		ok: false,
		reason:
			"the tests have a syntax error, or the runner finds no tests in the file — fix the test file before it is locked",
	} as const;
	if (syntaxErrorPattern.test(plain)) return syntaxError;
	// ponytail: runners name the failing file (or its basename) in the output;
	// a red suite that names none of the new tests failed somewhere else.
	// A silent single runner gives nothing to judge and can still count as red.
	// Separate repo runs must have evidence in the test's own repo output.
	// A line that reports the new test as passing does not make it red.
	const { repoResults } = result;
	const noFailure = (line: string) =>
		passLine.test(line) || /\bpassed\b/.test(line) || neutralLine.test(line);
	const fileHeading = /^(.+\.[a-z][\w-]*):\s*$/;
	const testFile = /[._](?:test|spec)\.[a-z]+$/;
	// The path written before a name must fit the test's own path, so
	// "api/login.test.ts" does not count for "web/login.test.ts".
	const namesPath = (line: string, path: string, name: string) => {
		const folders = path.split("/");
		for (
			let at = line.indexOf(name);
			at >= 0;
			at = line.indexOf(name, at + 1)
		) {
			const end = at + name.length;
			if (!/^(?:$|[\s'"`()[\]:,]|\.(?:\s|$))/.test(line.slice(end))) continue;
			const written = line
				.slice(0, end)
				// TAP output escapes the backslashes of a Windows path.
				.replace(/\\+/g, "/")
				.replace(/(^|[\s'"`()[\]:])\.\//g, "$1");
			// Folders can hold spaces, brackets and parentheses, so compare with
			// the path itself. A runner may leave out its first folders, but only
			// the whole path can follow another folder.
			const named = folders.some((_, index) => {
				const tail = folders.slice(index).join("/");
				const lead = written.slice(0, -tail.length);
				return (
					written.endsWith(tail) &&
					(/(?:^|[\s'"`()[\]:])$/.test(lead) ||
						(index === 0 && lead.endsWith("/")))
				);
			});
			if (named) return true;
		}
		return false;
	};
	let unparsed = false;
	const named = newTests.filter((test) => {
		const repoRun = repoResults?.get(repoForTest?.(test) ?? "");
		if (repoResults && repoRun?.passed !== false) return false;
		const path = test.toLowerCase();
		const output = repoRun ? readable(repoRun.output) : plain;
		const lines = output.toLowerCase().split(/\r?\n/);
		const file = path.split("/").pop() ?? "";
		const stem = file.replace(/\.[^.]+$/, "");
		const pathStem = path.slice(0, path.length - file.length) + stem;
		const namesTest = (line: string) =>
			namesPath(line, path, file) ||
			(stem.length > 2 && namesPath(line, pathStem, stem));
		// Runners print the file within three lines before or one line after.
		unparsed ||= lines.some(
			(line, index) =>
				parseErrorPattern.test(line) &&
				lines.slice(Math.max(0, index - 3), index + 2).some(namesTest),
		);
		let section: string | undefined;
		return lines.some((line) => {
			const heading = fileHeading.exec(line)?.[1];
			// A test can print a line such as "config.json:" of its own.
			if (
				heading &&
				!/^\s*(?:fail|pass)/.test(heading) &&
				(testFile.test(heading) || namesTest(heading))
			) {
				section = heading;
				return false;
			}
			// Bun lists both green and red files. Its result lines belong to
			// the preceding file header, which is not itself a result. So does an
			// import of a missing export, which stops the file from loading.
			if (
				section !== undefined &&
				/^\s*(?:\(fail\)\s|syntaxerror: export named\b)/.test(line)
			)
				return namesTest(section);
			// A test can also print its own file name.
			if (section !== undefined && !/error:|^\s*fail/.test(line)) return false;
			// A module-load failure names the test without a (fail) result.
			return namesTest(line) && !noFailure(line);
		});
	}).length;
	if (unparsed) return syntaxError;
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
		// trume 1.0.2 locked snapshot files, which a passing run extends.
		if (relativePath.endsWith(".snap")) continue;
		const absolutePath = join(projectRoot, relativePath);
		if (!existsSync(absolutePath)) {
			tampered.push(relativePath);
			continue;
		}
		try {
			if (!fileMatches(absolutePath, expectedHash)) tampered.push(relativePath);
		} catch {
			tampered.push(relativePath);
		}
	}
	return tampered.sort((a, b) => a.localeCompare(b));
}

// A task also locks the tests it did not write. When its worktree merges the
// feature branch, it takes over the tests that sibling tasks had reviewed there.
export function acceptSyncedTests(projectRoot: string): void {
	const { task, parent, feature } = readState(stateFilePath(projectRoot));
	if (!task || !parent) return;
	const config = readProjectConfig(projectRoot);
	const { baseTestSnapshots: base, lockedTests: locked } = task;
	const held = task.phase === "test" ? base : locked;
	const changed = new Set(
		verifyLockedTestHashes(projectRoot, held).filter(
			(file) => held[file] === base[file],
		),
	);
	const synced: Record<string, string> = {};
	const repos = config.repos
		? projectRepos(projectRoot, config).map(({ key, prefix }) => ({
				prefix,
				branch: feature?.repos?.[key]?.branch,
			}))
		: [{ prefix: "", branch: parent.branch }];
	for (const { prefix, branch } of repos) {
		const dir = join(projectRoot, prefix);
		const merging = git(dir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]).ok;
		const common = git(dir, [
			"merge-base",
			merging ? "MERGE_HEAD" : "HEAD",
			`refs/heads/${branch}`,
		]);
		const files = common.ok
			? gitOutput(dir, ["ls-tree", "-r", "--name-only", "-z", common.out])
			: undefined;
		for (const path of files?.toString("utf8").split("\0") ?? []) {
			const file = `${prefix}${path}`;
			const known = Object.hasOwn(base, file) || Object.hasOwn(locked, file);
			if (
				!path ||
				(known && !changed.has(file)) ||
				!inTestScope(file, config.paths.tests, config.paths.ignore)
			)
				continue;
			const merged = gitOutput(dir, ["show", `${common.out}:./${path}`]);
			if (merged && !matchesHash(merged, base[file] ?? ""))
				synced[file] = sha256(merged);
		}
	}
	if (!Object.keys(synced).length) return;
	updateState(stateFilePath(projectRoot), (state) => {
		if (state.task?.id !== task.id) return;
		Object.assign(state.task.baseTestSnapshots, synced);
		if (state.task.phase !== "test")
			Object.assign(state.task.lockedTests, synced);
	});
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
	task: Pick<TaskState, "id" | "reqs">,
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
	const ids = specReqs(spec);
	const plan = parsePlan(
		readDoc(ownerRoot, feature, "plan"),
		ids,
		feature.layeredPlan,
	);
	const revised = plan.tasks.find(({ id }) => id === entry.id);
	const sameAssignment =
		revised !== undefined &&
		JSON.stringify([entry.files, entry.depends]) ===
			JSON.stringify([revised.files, revised.depends]);
	if (
		task.reqs.every((id) => ids.includes(id)) &&
		sameAssignment &&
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
		!owner ||
		owner.id !== feature.id ||
		!specStillApproved(ownerRoot, owner, spec) ||
		!sameAssignment ||
		!local ||
		!sameTaskScope(revised, local) ||
		plan.problems.length ||
		edgeCaseProblems(plan.tasks, owner.tasks).length ||
		(parent && !sameSpecDocuments(root, feature, ownerRoot, owner))
	)
		throw new Error(
			`Update the plan for ${entry.id} to match the approved spec in ${ownerRoot} and refresh the task checkout before reopening TEST. If its files or dependencies changed, replan the task.`,
		);
	Object.assign(entry, taskRevision(revised));
	return revised.reqs;
}

// Older features only saved the union. Recover every owner's share before
// removing any evidence, since siblings may share both a file and a REQ.
function restoreTaskEvidence(
	root: string,
	tasks: NonNullable<Feature["tasks"]>,
	evidence: NonNullable<Feature["testReqs"]>,
) {
	const missing = tasks.filter((task) => !task.testReqs);
	if (!missing.length) return;
	const cases = testCaseCounts(root, Object.keys(evidence));
	for (const entry of missing) {
		entry.testReqs = {};
		for (const [file, ids] of Object.entries(evidence)) {
			const assigned = entry.tests;
			if (
				assigned?.length &&
				cases[file] &&
				!assigned.some((tc) => cases[file]?.[tc])
			)
				continue;
			const owned = ids.filter((req) => entry.reqs.includes(req));
			if (owned.length) entry.testReqs[file] = owned;
		}
	}
}

export function completedTestReqs(
	root: string,
	feature: Feature,
	reopening?: string,
) {
	if (!feature.testReqs) return undefined;
	const completed = (feature.tasks ?? []).filter((task) => task.done);
	restoreTaskEvidence(root, completed, feature.testReqs);
	return mergeTestReqs(
		...completed
			.filter((task) => task.id !== reopening)
			.map((task) => task.testReqs),
	);
}

function reopenPlanTask(root: string, state: RuntimeState, taskId: string) {
	const { feature } = state;
	const entry = feature?.tasks?.find(({ id }) => id === taskId);
	if (feature?.phase !== "evaluate" || !entry?.done)
		throw new Error(
			`Reopening ${taskId} requires a completed plan task in Evaluate.`,
		);
	const id = `${feature.id}-${taskId}`;
	const siblings = completedTestReqs(root, feature, taskId);
	reopenedReqs(root, state, { id, reqs: entry.reqs });
	feature.phase = "implement";
	entry.done = false;
	if (feature.testReqs && entry.testReqs) {
		for (const [file, ids] of Object.entries(entry.testReqs)) {
			const kept = feature.testReqs[file]?.filter((req) => !ids.includes(req));
			if (kept?.length) feature.testReqs[file] = kept;
			else delete feature.testReqs[file];
		}
		// A file and even a single REQ marker can belong to multiple tasks.
		feature.testReqs = mergeTestReqs(feature.testReqs, siblings);
	}
	if (readProjectConfig(root).execution === "multi") {
		discardTask(root, state);
		return { id };
	}
	const task = newTask(root, { id, reqs: entry.reqs, files: entry.files });
	openTask(root, state, task);
	return task;
}

export function reopenTest(projectRoot: string, reason: string): TaskState;
export function reopenTest(
	projectRoot: string,
	reason: string,
	taskId: string | undefined,
): TaskState | { id: string };
export function reopenTest(
	projectRoot: string,
	reason: string,
	taskId?: string,
) {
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
			signal = skillSignalContext(state);
			if (taskId !== undefined)
				return reopenPlanTask(projectRoot, state, taskId);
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
				...(task.resumeCommits && { resumeCommits: task.resumeCommits }),
				...(task.parkedFiles && { parkedFiles: task.parkedFiles }),
				...(task.baseRootFiles && { baseRootFiles: task.baseRootFiles }),
				...(state.task.baseChanges !== undefined && {
					baseChanges: state.task.baseChanges,
				}),
				baseTestSnapshots: task.baseTestSnapshots,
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

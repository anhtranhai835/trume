import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { HookCli } from "../hooks/types.ts";
import { installPathspecs, isInstallAsset } from "../install/install-paths.ts";
import { gitOutput } from "./git.ts";
import { taskEscalation } from "./layout.ts";
import { subagentCall } from "./models.ts";
import {
	defaultModels,
	type InstallMode,
	type ModelsConfig,
	matchesAnyGlob,
	type ProjectConfig,
	plannedFile,
	readProjectConfig,
} from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos } from "./repos.ts";
import { skillName } from "./skill-names.ts";
import { skillSignalContext } from "./skill-signals.ts";
import {
	adviceFilePath,
	type RuntimeState,
	stateFilePath,
	type TaskState,
	updateState,
} from "./state.ts";

const skippedDirs = new Set([".git", "node_modules", ".trume"]);
// Only an error line counts: a test named "rejects SyntaxError" or an
// assertion message quoting one is a normal failure.
const syntaxErrorPattern =
	/^\s*(?:error:\s*)?(?:(?:SyntaxError|IndentationError|TabError|ParseError)\b|Unterminated string|Unexpected token)|^\s*error:\s*Expected ["'`][^"'`]+["'`] but found/im;

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function hashFile(absolutePath: string): string {
	return createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
}

export function snapshotTestFiles(
	projectRoot: string,
	testGlobs: readonly string[],
	ignoreGlobs: readonly string[],
): Record<string, string> {
	return snapshotFiles(
		projectRoot,
		(path) =>
			!matchesAnyGlob(path, ignoreGlobs) && matchesAnyGlob(path, testGlobs),
	);
}

// The workspace repos project.yaml declares, as root-relative folders.
function declaredRepos(root: string): string[] {
	try {
		return projectRepos(root, readProjectConfig(root))
			.map((repo) => repo.prefix.replace(/\/$/, ""))
			.filter(Boolean);
	} catch {
		return [];
	}
}

export function snapshotFiles(
	projectRoot: string,
	include: (path: string) => boolean,
	skipHidden = false,
): Record<string, string> {
	const results: [string, string][] = [];
	const join2 = (prefix: string, name: string) =>
		prefix ? `${prefix}/${name}` : name;
	const walked = new Set<string>();
	const walk = (absoluteDir: string, relativePrefix: string) => {
		walked.add(relativePrefix);
		// In a Git checkout, files Git ignores (dist/, .venv/, build output)
		// are not the project's: list what Git tracks or would add.
		const listed =
			relativePrefix === "" || existsSync(join(absoluteDir, ".git"))
				? gitOutput(absoluteDir, [
						"ls-files",
						"--cached",
						"--others",
						"--exclude-standard",
						"-z",
					])
				: undefined;
		if (listed) {
			for (const file of listed.toString("utf8").split("\0")) {
				if (!file) continue;
				// An embedded repository is listed as its folder.
				if (file.endsWith("/")) {
					walk(
						join(absoluteDir, file),
						join2(relativePrefix, file.slice(0, -1)),
					);
					continue;
				}
				const relativePath = join2(relativePrefix, file);
				const segments = relativePath.split("/");
				if (
					segments.some(
						(name) =>
							skippedDirs.has(name) || (skipHidden && name.startsWith(".")),
					) ||
					isInstallAsset(relativePath) ||
					!include(relativePath)
				)
					continue;
				const absolute = join(absoluteDir, file);
				if (!lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) continue;
				results.push([relativePath, hashFile(absolute)]);
			}
			// A workspace root that is its own repo ignores its child repos;
			// the repos project.yaml declares are still the project's.
			if (relativePrefix === "")
				for (const dir of declaredRepos(absoluteDir))
					if (!walked.has(dir) && existsSync(join(absoluteDir, dir)))
						walk(join(absoluteDir, dir), dir);
			return;
		}
		const entries = readdirSync(absoluteDir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isSymbolicLink() || (skipHidden && entry.name.startsWith(".")))
				continue;
			const relativePath = relativePrefix
				? `${relativePrefix}/${entry.name}`
				: entry.name;
			if (isInstallAsset(relativePath)) continue;
			if (entry.isDirectory()) {
				if (skippedDirs.has(entry.name)) continue;
				walk(join(absoluteDir, entry.name), relativePath);
				continue;
			}
			if (!entry.isFile()) continue;
			if (!include(relativePath)) continue;
			results.push([relativePath, hashFile(join(absoluteDir, entry.name))]);
		}
	};
	walk(projectRoot, "");
	results.sort(([a], [b]) => a.localeCompare(b));
	return Object.fromEntries(results);
}

// The tree of a repo without any commit.
export const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// Files that differ from HEAD (tracked changes and untracked files) with their
// hash, or "deleted". For a session snapshot, compare against its starting
// commit (null for an unborn branch) and include each file's mode and type.
export function changedFiles(
	projectRoot: string,
	revision?: string | null,
): Record<string, string> | undefined {
	const config = readProjectConfig(projectRoot);
	if (!config.repos) return repoChangedFiles(projectRoot, "", revision);
	// A workspace: every repo's changes, named from the workspace root.
	const files: Record<string, string> = {};
	for (const repo of projectRepos(projectRoot, config)) {
		const changed = repoChangedFiles(repo.dir, repo.prefix);
		if (!changed) return undefined;
		Object.assign(files, changed);
	}
	return files;
}

function isProductFile(
	path: string,
	files: readonly string[],
	{ tests, ignore }: ProjectConfig["paths"],
): boolean {
	return (
		!path.startsWith("trume/") &&
		!path.split("/").some((part) => skippedDirs.has(part)) &&
		!matchesAnyGlob(path, tests) &&
		!matchesAnyGlob(path, ignore) &&
		(files.length === 0 || plannedFile(path, files))
	);
}

function taskChanges(
	root: string,
	files: readonly string[],
	paths: ProjectConfig["paths"],
): Record<string, string> {
	return (
		changedFiles(root) ??
		snapshotFiles(root, (path) => isProductFile(path, files, paths), true)
	);
}

function repoChangedFiles(
	projectRoot: string,
	prefix: string,
	revision?: string | null,
): Record<string, string> | undefined {
	const paths = ["--", ".", ":(exclude).trume", ...installPathspecs];
	const diff =
		revision === null
			? undefined
			: gitOutput(projectRoot, [
					"diff",
					revision ?? "HEAD",
					"--name-only",
					"--relative",
					"--no-renames",
					"-z",
					...paths,
				]);
	const tracked =
		diff ??
		(revision == null
			? gitOutput(projectRoot, ["ls-files", "-z", ...paths])
			: undefined);
	const untracked = gitOutput(projectRoot, [
		"ls-files",
		"--others",
		"--exclude-standard",
		"-z",
		...paths,
	]);
	if (!tracked || !untracked) return undefined;
	const names = new Set(
		`${tracked.toString("utf8")}\0${untracked.toString("utf8")}`.split("\0"),
	);
	const staged = new Map<string, string>();
	if (revision !== undefined) {
		const args =
			revision === null
				? ["ls-files", "--stage", "-z"]
				: [
						"diff",
						"--cached",
						"--raw",
						"--relative",
						"--no-renames",
						"--no-abbrev",
						"-z",
						revision,
					];
		const index = gitOutput(projectRoot, [...args, ...paths]);
		if (!index) return undefined;
		const entries = index.toString("utf8").split("\0");
		for (let i = 0; i < entries.length - 1; i++) {
			const entry = entries[i] ?? "";
			const tab = entry.indexOf("\t");
			const [change, name] =
				revision === null
					? [entry.slice(0, tab), entry.slice(tab + 1)]
					: [entry, entries[++i]];
			if (name) {
				staged.set(name, `${staged.get(name) ?? ""}\n${change}`);
				names.add(name);
			}
		}
	}
	const files = new Map<string, string>();
	for (const name of names) {
		if (!name) continue;
		const path = join(projectRoot, name);
		if (revision === undefined) {
			// A changed submodule is listed as its directory: record its commit.
			const entry = lstatSync(path, { throwIfNoEntry: false });
			files.set(
				`${prefix}${name}`,
				!entry
					? "deleted"
					: entry.isSymbolicLink()
						? `link:${readlinkSync(path)}`
						: entry.isDirectory()
							? `submodule:${gitOutput(path, ["rev-parse", "HEAD"])?.toString("utf8").trim() ?? "unknown"}`
							: hashFile(path),
			);
			continue;
		}
		const info = lstatSync(path, { throwIfNoEntry: false });
		let working: string;
		if (!info) working = "deleted";
		else if (info.isSymbolicLink()) working = `link:${readlinkSync(path)}`;
		else if (info.isFile()) working = `${info.mode}:${hashFile(path)}`;
		else return undefined;
		files.set(name, JSON.stringify([working, staged.get(name)]));
	}
	return Object.fromEntries(files);
}

// Files the task changed since it started that its plan Files, its tests,
// trume/ and paths.ignore do not cover. Entries may be paths, globs or dirs/.
export function filesOutsideScope(
	projectRoot: string,
	task: TaskState,
	paths: { tests: readonly string[]; ignore: readonly string[] },
): string[] {
	const { files, baseChanges } = task;
	if (!files?.length || !baseChanges) return [];
	const now = changedFiles(projectRoot);
	if (!now) return [];
	const allowed = [...files, ...paths.tests, ...paths.ignore];
	// A change committed during the task leaves the checkout clean again:
	// count what moved since the commit the task started from too.
	const committed = committedSince(projectRoot, task.baseCommits);
	return [
		...new Set([
			...Object.keys(now),
			...Object.keys(baseChanges),
			...committed,
		]),
	]
		.filter(
			(path) => committed.includes(path) || now[path] !== baseChanges[path],
		)
		.filter(
			(path) =>
				!path.startsWith("trume/") &&
				!Object.hasOwn(task.lockedTests, path) &&
				!matchesAnyGlob(path, allowed) &&
				!files.some((entry) => entry.endsWith("/") && path.startsWith(entry)),
		)
		.sort();
}

// Files committed since the task's starting commits, named from the project
// root (workspace repos with their prefix).
function committedSince(
	projectRoot: string,
	baseCommits: TaskState["baseCommits"],
): string[] {
	if (!baseCommits) return [];
	const config = readProjectConfig(projectRoot);
	return projectRepos(projectRoot, config).flatMap((repo) => {
		const base = baseCommits[repo.key];
		if (!base) return [];
		const diff = gitOutput(repo.dir, [
			"diff",
			"--name-only",
			"--relative",
			"--no-renames",
			"-z",
			base,
			"HEAD",
			"--",
			".",
			":(exclude).trume",
		]);
		return (diff?.toString("utf8").split("\0") ?? [])
			.filter(Boolean)
			.map((name) => `${repo.prefix}${name}`);
	});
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

export function findMissingReqs(
	projectRoot: string,
	files: readonly string[],
	reqs: readonly string[],
): string[] {
	if (reqs.length === 0) return [];
	const contents = files.map((file) =>
		readFileSync(join(projectRoot, file), "utf8"),
	);
	return reqs.filter((req) => {
		const pattern = new RegExp(
			`(?<![A-Za-z0-9_-])${escapeRegExp(req)}(?![A-Za-z0-9_-])`,
		);
		return !contents.some((text) => pattern.test(text));
	});
}

export function classifyRedRun(
	result: {
		output: string;
		passed?: boolean;
		problem?: string;
	},
	newTests: readonly string[] = [],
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
	// A silent runner gives nothing to judge, so it keeps counting as red.
	// A line that reports the new test as passing does not make it red.
	const lower = plain.toLowerCase();
	const lines = lower.split(/\r?\n/);
	const passLine = /^\s*(?:pass\b|ok\b|✓|√|✔)|\bpassed\b/;
	// The path written before a name must fit the test's own path, so
	// "api/login.test.ts" does not count for "web/login.test.ts".
	const namesPath = (line: string, path: string, name: string) => {
		for (
			let at = line.indexOf(name);
			at >= 0;
			at = line.indexOf(name, at + 1)
		) {
			const before = line.slice(0, at + name.length);
			const lead = (/[^\s'"`()[\]:]*$/.exec(before)?.[0] ?? name)
				.replaceAll("\\", "/")
				.replace(/^\.\//, "");
			if (path.endsWith(lead) || lead.endsWith(`/${path}`)) return true;
		}
		return false;
	};
	const named = newTests.some((test) => {
		const path = test.toLowerCase();
		const file = path.split("/").pop() ?? "";
		const stem = file.replace(/\.[^.]+$/, "");
		const pathStem = path.slice(0, path.length - file.length) + stem;
		return lines.some(
			(line) =>
				(namesPath(line, path, file) ||
					(stem.length > 2 && namesPath(line, pathStem, stem))) &&
				!passLine.test(line),
		);
	});
	if (newTests.length && lower.trim() && !named) {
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
export function relockTests(projectRoot: string): string[] {
	const statePath = stateFilePath(projectRoot);
	if (!existsSync(statePath)) return [];
	const all = new Set<string>();
	updateState(statePath, (state) => {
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
	});
	return [...all].sort((a, b) => a.localeCompare(b));
}

export function startTask(
	projectRoot: string,
	options: { id: string; reqs?: string[]; files?: string[] },
): TaskState {
	const id = options.id.trim();
	if (!id) throw new Error("The task id must not be empty.");
	const reqs = (options.reqs ?? []).map((req) => req.trim()).filter(Boolean);
	const files = options.files?.filter(Boolean) ?? [];
	const config = readProjectConfig(projectRoot);
	const baseChanges = files.length
		? taskChanges(projectRoot, files, config.paths)
		: undefined;
	const baseTestSnapshots = snapshotTestFiles(
		projectRoot,
		config.paths.tests,
		config.paths.ignore,
	);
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
	ensureRuntimeDir(projectRoot);
	rmSync(adviceFilePath(projectRoot), { force: true });
	const statePath = stateFilePath(projectRoot);
	return updateState(statePath, (state) => {
		rmSync(join(projectRoot, taskEscalation(state.feature, state.task?.id)), {
			force: true,
		});
		rmSync(join(projectRoot, taskEscalation(state.feature, id)), {
			force: true,
		});
		const task: TaskState = {
			id,
			phase: "test",
			reqs,
			...(files.length && { files }),
			...(baseChanges && { baseChanges }),
			...(Object.keys(baseCommits).length && { baseCommits }),
			baseTestSnapshots,
			lockedTests: {},
			reviewStatus: "pending",
			reviewAttempts: 0,
		};
		state.task = task;
		for (const [gate, override] of Object.entries(state.overrides ?? {})) {
			if (override?.task && state.overrides)
				delete state.overrides[gate as keyof typeof state.overrides];
		}
		state.attempts = {};
		delete state.lastPassFingerprint;
		return task;
	});
}

// Drops the open task with its runtime leftovers (escalation, debugger advice,
// retry counters): a leftover escalation.md would let every later Stop pass
// without running the tests.
export function discardTask(projectRoot: string, state: RuntimeState): void {
	rmSync(join(projectRoot, taskEscalation(state.feature, state.task?.id)), {
		force: true,
	});
	rmSync(adviceFilePath(projectRoot), { force: true });
	delete state.task;
	state.attempts = {};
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
	const updated = updateState(statePath, (state) => {
		if (!state.task) {
			throw new Error("No task is active to unlock.");
		}
		if (state.task.phase === "test") {
			throw new Error(
				`Task ${state.task.id} is at the Test step (its tests are not locked yet).`,
			);
		}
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
			reqs: state.task.reqs,
			...(state.task.files !== undefined && { files: state.task.files }),
			...(state.task.baseCommits !== undefined && {
				baseCommits: state.task.baseCommits,
			}),
			...(state.task.baseChanges !== undefined && {
				baseChanges: state.task.baseChanges,
			}),
			baseTestSnapshots: state.task.baseTestSnapshots,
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
	});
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

export function taskContextLine(
	task: TaskState | undefined,
	options?: {
		cli?: HookCli;
		models?: ModelsConfig;
		install?: InstallMode;
		mainImplements?: boolean;
		execution?: ProjectConfig["execution"];
		debugger?: boolean;
	},
): string | undefined {
	if (!task) return undefined;
	const cli = options?.cli ?? "claude";
	const models = options?.models ?? defaultModels;
	// Never start plain-text hook context with "[" or "{": Codex tries to parse
	// stdout starting with those characters as JSON and fails the hook.
	if (task.phase === "test") {
		const reqPart = task.reqs.length ? ` (${task.reqs.join(", ")})` : "";
		const owner =
			options?.execution === "multi"
				? `call ${subagentCall(cli, "tester", models)} to `
				: "";
		return `trume: task ${task.id}${reqPart} is at step TEST (skill ${skillName("tdd", options?.install)}) — ${owner}write or edit only new test files until they run red as expected (no product code yet).`;
	}
	if (task.phase === "code") {
		const locked = Object.keys(task.lockedTests);
		const lockedPart = locked.length ? ` (${locked.join(", ")})` : "";
		const reviewHint =
			task.reviewStatus === "failed" && task.lastReviewFile
				? ` The last review failed. Read ${task.lastReviewFile}.${options?.debugger === false ? "" : ` Call ${subagentCall(cli, "debugger", models)} for the cause before fixing it.`} Next,`
				: "";
		const work = options?.mainImplements
			? "change product code until every test passes"
			: `hand it to ${subagentCall(cli, "implementer", models)} to change product code until every test passes`;
		return `trume: task ${task.id} is at step CODE — tests are locked${lockedPart}.${reviewHint} ${work}.`;
	}
	if (task.phase === "review") {
		return `trume: task ${task.id} is at step REVIEW — files are frozen. Call ${subagentCall(cli, "reviewer", models)} to review the code and return Reviewed: task ${task.id} and a VERDICT.`;
	}
	return undefined;
}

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

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { requireBaseline } from "./baseline.ts";
import { ensureDoc } from "./feature-documents.ts";
import { expireTaskOverrides } from "./gates.ts";
import { gitOutput } from "./git.ts";
import { sha256 } from "./hash.ts";
import {
	backlogItems,
	closedFeatures,
	nextBacklogFeature,
	pendingInputs,
	unlistedPause,
} from "./inputs.ts";
import {
	designGrill,
	designPath,
	runtimeEscalation,
	stageDirectory,
	stagedFeature,
	stagePath,
} from "./layout.ts";
import { refreshMigrationUnits } from "./migration-parity.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos } from "./repos.ts";
import {
	type Feature,
	maxAttempts,
	type RuntimeState,
	readState,
	stateFilePath,
	type TaskState,
	updateState,
	writeAtomic,
} from "./state.ts";
import { discardTask, taskBaseline, unfinishedTaskError } from "./task.ts";
import { parkTask } from "./task-changes.ts";
import {
	dropFeatureLocks,
	type Locks,
	readLocks,
	withWorkspaceWorktrees,
} from "./task-locks.ts";
import {
	carryTestBaseline,
	changedLockedTests,
	fileMatches,
	hashFile,
	inTestScope,
	relockTests,
	snapshotTestFiles,
	testIdCounts,
	verifyLockedTestHashes,
} from "./test-lock.ts";
import { suiteFingerprint } from "./test-runner.ts";
import { documentOrder as docOrder, type StopDecision } from "./workflow.ts";

export function slugify(name: string): string {
	const slug = name
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/đ/gi, "d")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "feature";
}

// F-numbers that already have a feature document, with the names in use.
function usedFeatureNumbers(projectRoot: string): Map<number, string[]> {
	const used = new Map<number, string[]>();
	for (const folder of (
		[...docOrder, "design", "implement", "evaluation"] as const
	).map(stageDirectory)) {
		try {
			for (const entry of readdirSync(join(projectRoot, folder))) {
				const match = /^F(\d+)(?:[.-]|$)/i.exec(entry);
				if (!match) continue;
				const number = Number(match[1]);
				const slug = /^F\d+-(.+?)(?:\.md)?$/i.exec(entry)?.[1];
				used.set(number, [
					...(used.get(number) ?? []),
					...(slug ? [slug] : []),
				]);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return used;
}

// A named feature takes its unused backlog number, or one the backlog does
// not reserve. A migration feature must be a backlog row: its units follow
// the row's ID, so another number would carry another feature's units.
function nextNamedFeature(
	projectRoot: string,
	used: Map<number, string[]>,
	name: string,
	mode: ProjectConfig["mode"],
	closedId?: string,
) {
	const items = backlogItems(projectRoot);
	const normalize = (text: string) =>
		text.trim().normalize("NFC").toLowerCase();
	const normalizedName = normalize(name);
	const matches = (candidate: string) =>
		normalize(candidate) === normalizedName;
	const closed = closedFeatures(projectRoot, closedId);
	const unfinished = (id: string) =>
		!closed.has(id) &&
		!existsSync(closedFeaturePath(projectRoot, id)) &&
		!items.some((item) => item.id === id && item.done);
	const listed =
		items.find((item) => matches(item.name)) ??
		items.find((item) => item.aliases?.some(matches));
	if (listed) {
		const resume =
			!listed.done && existsSync(pausedFeaturePath(projectRoot, listed.id));
		// Without its pause file (a fresh clone) it goes on from its documents.
		if (
			resume ||
			!used.has(Number(listed.id.slice(1))) ||
			unfinished(listed.id)
		)
			return { id: listed.id, name: listed.name, resume };
	}
	if (mode === "migration")
		throw new Error(
			listed
				? `${listed.id} ${listed.name} was already started.`
				: `"${name.trim()}" is not in the migration backlog. Open one of: ${items.map((item) => `${item.id} ${item.name}`).join(", ")}.`,
		);
	const paused = unlistedPause(
		projectRoot,
		new Set(items.map((item) => item.id)),
		matches,
	);
	if (paused) return paused;
	const slug = slugify(name);
	for (const [number, slugs] of used) {
		const id = `F${String(number).padStart(3, "0")}`;
		if (
			// A name without Latin letters has no slug of its own.
			slug !== slugify("") &&
			slugs.includes(slug) &&
			unfinished(id) &&
			!existsSync(pausedFeaturePath(projectRoot, id))
		)
			return { id, name, resume: false };
	}
	const max = Math.max(
		0,
		...used.keys(),
		...items.map((item) => Number(item.id.slice(1))),
		// A paused feature keeps its id even when its documents are gone.
		...readdirSync(join(projectRoot, ".trume")).map((file) =>
			Number(/^paused-F(\d+)\.json$/.exec(file)?.[1] ?? 0),
		),
	);
	return { id: `F${String(max + 1).padStart(3, "0")}`, name, resume: false };
}

export function setFeature(
	projectRoot: string,
	next: Feature | undefined,
	expected?: Feature,
	beforeSave?: (state: RuntimeState) => void,
) {
	ensureRuntimeDir(projectRoot);
	return updateState(stateFilePath(projectRoot), (state) => {
		if (expected && JSON.stringify(state.feature) !== JSON.stringify(expected))
			return false;
		beforeSave?.(state);
		if (next?.route === "feature" && next.phase === "closed") {
			rmSync(pausedFeaturePath(projectRoot, next.id), { force: true });
			rmSync(pausedWorktreesPath(projectRoot, next.id), { force: true });
		}
		if (next) state.feature = next;
		else delete state.feature;
		return true;
	});
}

export function openFeature(projectRoot: string): Feature | undefined {
	return readState(stateFilePath(projectRoot)).feature;
}

function requireMainCheckout({ parent }: RuntimeState): void {
	if (parent)
		throw new Error(`Run this command in the main checkout (${parent.root}).`);
}

// New work starts clean. An open feature blocks it; an open fix is replaced
// together with its task (as trume done would close it). Otherwise an
// unfinished task blocks it, and a finished one is dropped, or the new work
// would inherit its phase and test locks (discardTask, once the work opens).
export function assertCanOpenFeature(state: RuntimeState): void {
	const current = state.feature;
	if (current?.route === "feature" && current.phase !== "closed")
		throw new Error(
			`Feature ${current.id} (${current.name}) is still open. Finish it, or ask the user in plain words whether to close it and run trume done in their answer turn.`,
		);
	const replacingFix = current?.route === "fix" && current.phase !== "closed";
	if (!replacingFix && state.task && state.task.phase !== "done")
		throw unfinishedTaskError(state.task);
}

export function startFeature(projectRoot: string, name: string): Feature {
	ensureRuntimeDir(projectRoot);
	const feature = withWorkspaceWorktrees(projectRoot, () =>
		openNewFeature(projectRoot, name),
	);
	if (!feature) throw new Error("Give the feature a name.");
	return feature;
}

export function startBacklogFeature(projectRoot: string): Feature | undefined {
	ensureRuntimeDir(projectRoot);
	return withWorkspaceWorktrees(projectRoot, () => openNewFeature(projectRoot));
}

function pausedFeaturePath(projectRoot: string, id: string): string {
	return join(projectRoot, ".trume", `paused-${encodeURIComponent(id)}.json`);
}

export function closedFeaturePath(projectRoot: string, id: string): string {
	return join(projectRoot, ".trume", `closed-${encodeURIComponent(id)}.json`);
}

// Other work replaces a closed feature in the state; trume revise needs it.
export function keepClosedFeature(projectRoot: string, state: RuntimeState) {
	const { feature } = state;
	if (feature?.route === "feature" && feature.phase === "closed")
		writeAtomic(
			closedFeaturePath(projectRoot, feature.id),
			`${JSON.stringify({ feature })}\n`,
		);
}

function pausedWorktreesPath(root: string, id: string): string {
	return join(
		root,
		".trume",
		`paused-${encodeURIComponent(id)}-worktrees.json`,
	);
}

function pauseWorktrees(root: string, id: string): void {
	const pending = Object.fromEntries(
		Object.entries(readLocks(root)).filter(
			([, lock]) => !lock.merged && lock.branch.startsWith(`trume/${id}-`),
		),
	);
	const file = pausedWorktreesPath(root, id);
	if (Object.keys(pending).length)
		writeAtomic(file, `${JSON.stringify(pending)}\n`);
	else rmSync(file, { force: true });
}

// The caller holds the workspace worktree and state locks. Publish the
// reservations before the parent can expose the resumed feature.
function restoreWorktrees(root: string, id: string): void {
	const file = pausedWorktreesPath(root, id);
	if (!existsSync(file)) return;
	const pending = JSON.parse(readFileSync(file, "utf8")) as Locks;
	const locks = readLocks(root);
	for (const [taskId, lock] of Object.entries(pending)) {
		const child = readState(stateFilePath(lock.worktree));
		if (
			child.parent?.task !== taskId ||
			relative(root, child.parent.root) ||
			child.feature?.id !== id ||
			child.task?.id !== `${id}-${taskId}`
		)
			continue;
		const existing = locks[taskId];
		if (existing?.merged && existing.branch !== lock.branch)
			locks[existing.branch] = existing;
		locks[taskId] = lock;
	}
	writeAtomic(
		join(root, ".trume", "locks.json"),
		`${JSON.stringify(locks, null, 2)}\n`,
	);
}

const isInTest = (task: TaskState) =>
	task.phase === "test" ||
	(task.phase === "blocked" && task.blockedFrom === "test");

// Other work may commit edits to older tests while this task waits. Its locks
// follow those commits; its own tests, files that already broke their lock
// before the pause and edits without a commit do not.
function refreshPausedLocks(
	projectRoot: string,
	config: ProjectConfig,
	task: TaskState,
	broken: string[],
): void {
	const { tests, ignore } = config.paths;
	const kept = new Set([...broken, ...Object.keys(changedLockedTests(task))]);
	const committed: Record<string, string> = {};
	for (const repo of projectRepos(projectRoot, config)) {
		const pausedAt = task.resumeCommits?.[repo.key];
		const diff =
			pausedAt &&
			gitOutput(repo.dir, [
				"diff",
				"--name-status",
				"--relative",
				"--no-renames",
				"-z",
				pausedAt,
				"HEAD",
				"--",
				".",
			]);
		const entries = diff ? diff.toString("utf8").split("\0") : [];
		for (let i = 0; i + 1 < entries.length; i += 2) {
			const name = entries[i + 1] ?? "";
			const file = `${repo.prefix}${name}`;
			if (kept.has(file) || !inTestScope(file, tests, ignore)) continue;
			if (entries[i] === "D") {
				delete task.lockedTests[file];
				delete task.baseTestSnapshots[file];
				delete task.baseTestReqs?.[file];
				continue;
			}
			const blob = gitOutput(repo.dir, ["cat-file", "blob", `HEAD:./${name}`]);
			if (!blob) continue;
			const path = join(projectRoot, file);
			const hash = sha256(blob);
			committed[file] =
				existsSync(path) && fileMatches(path, hash) ? hashFile(path) : hash;
		}
	}
	Object.assign(task, carryTestBaseline(projectRoot, task, committed));
	Object.assign(task.lockedTests, committed);
}

function refreshPausedTestBaseline(
	projectRoot: string,
	config: ProjectConfig,
	task: TaskState,
	changes: string[],
): void {
	if (!isInTest(task)) {
		refreshPausedLocks(projectRoot, config, task, changes);
		return;
	}
	const { paths } = config;
	const pending = new Set(changes);
	const snapshots = snapshotTestFiles(projectRoot, paths.tests, paths.ignore);
	for (const file of pending) delete snapshots[file];
	task.baseTestSnapshots = {
		...snapshots,
		...Object.fromEntries(
			Object.entries(task.baseTestSnapshots).filter(([file]) =>
				pending.has(file),
			),
		),
	};
	if (!task.baseTestReqs) return;
	task.baseTestReqs = {
		...testIdCounts(projectRoot, Object.keys(snapshots)),
		...Object.fromEntries(
			Object.entries(task.baseTestReqs).filter(([file]) => pending.has(file)),
		),
	};
}

function pausedTestFiles(
	projectRoot: string,
	task: TaskState | undefined,
	snapshot: () => Record<string, string>,
): string[] | undefined {
	if (!task) return undefined;
	if (!isInTest(task))
		return verifyLockedTestHashes(projectRoot, task.lockedTests);
	const current = snapshot();
	const base = task.baseTestSnapshots;
	return [...new Set([...Object.keys(base), ...Object.keys(current)])].filter(
		(file) => base[file] !== current[file],
	);
}

function openNewFeature(
	projectRoot: string,
	name?: string,
): Feature | undefined {
	const feature = updateState(
		stateFilePath(projectRoot),
		(state): Feature | undefined => {
			requireMainCheckout(state);
			const backlog = name === undefined;
			if (
				backlog &&
				((state.feature && state.feature.phase !== "closed") ||
					(state.task && state.task.phase !== "done"))
			)
				return undefined;
			assertCanOpenFeature(state);
			const used = usedFeatureNumbers(projectRoot);
			const config = readProjectConfig(projectRoot);
			if (!backlog) requireBaseline(projectRoot);
			const item = backlog
				? nextBacklogFeature(projectRoot, state.feature?.id)
				: nextNamedFeature(
						projectRoot,
						used,
						name,
						config.mode,
						state.feature?.id,
					);
			if (!item?.name.trim()) return undefined;
			const { id } = item;
			requireBaseline(projectRoot, id);
			const paused =
				backlog || ("resume" in item && item.resume)
					? readState(pausedFeaturePath(projectRoot, id))
					: undefined;
			let feature = paused?.feature;
			if (!feature) {
				const phase = docOrder[0];
				// Every input not yet digested, even when some others already are.
				const initialInputFiles = !used.size
					? pendingInputs(projectRoot).map(({ file }) => file)
					: [];
				// After a rename in the backlog, go on from the documents under the
				// old name.
				const names = used.get(Number(id.slice(1))) ?? [];
				const own = slugify(item.name);
				const slug = names.includes(own) ? own : (names[0] ?? own);
				feature = {
					...stagedFeature(id, `${id}-${slug}`),
					name: item.name.trim(),
					route: "feature",
					phase,
					layeredPlan: true,
					testReqs: {},
					...(initialInputFiles.length && { initialInputFiles }),
				};
				ensureDoc(projectRoot, feature, phase);
			}
			if (config.mode === "migration")
				feature = refreshMigrationUnits(projectRoot, feature);
			// Reassignment invalidates the running task. PLAN reconciles completed
			// entries against the new scope before any task can start again.
			if (
				paused?.feature &&
				feature.phase === "plan" &&
				paused.feature.phase !== "plan"
			)
				delete paused.task;
			if (paused?.task && paused.pausedTestChanges)
				refreshPausedTestBaseline(
					projectRoot,
					config,
					paused.task,
					paused.pausedTestChanges,
				);
			// As when a parked task resumes: work committed or left in the checkout
			// meanwhile is not this task's. Older pauses did not save its files.
			if (paused?.task?.parkedFiles) {
				const { files = [], parkedFiles, baseChanges } = paused.task;
				const baseline = taskBaseline(
					projectRoot,
					config,
					[...files, ...parkedFiles],
					baseChanges,
				);
				paused.task = {
					...paused.task,
					baseChanges: baseline.baseChanges,
					resumeCommits: baseline.baseCommits,
				};
			}
			for (const { id, blockedTask } of feature.tasks ?? []) {
				const changes = paused?.pausedBlockedTestChanges?.[id];
				if (changes && blockedTask)
					refreshPausedTestBaseline(projectRoot, config, blockedTask, changes);
			}
			keepClosedFeature(projectRoot, state);
			discardTask(projectRoot, state);
			if (
				feature.phase === "design" &&
				feature.design?.rejections === maxAttempts
			)
				writeDesignEscalation(projectRoot, feature);
			// A revised migration returns to PLAN. Leave the checkouts intact
			// but unreserved so the new plan can reattach them in TEST.
			if (paused?.feature && feature.phase === "implement")
				restoreWorktrees(projectRoot, id);
			state.feature = feature;
			state.task = paused?.task;
			return feature;
		},
	);
	if (!feature) return undefined;
	appendTaskAudit(projectRoot, {
		action: "feature-start",
		taskId: feature.id,
		reason: `started feature ${feature.id}: ${feature.name}`,
		targets: [stagePath(feature, docOrder[0])],
	});
	return feature;
}

// A fresh clone has the documents of unfinished features but no state for them.
export function unfinishedDocuments(root: string, closedId?: string): string[] {
	const closed = closedFeatures(root, closedId);
	return [...usedFeatureNumbers(root)]
		.map(([number, [slug]]) => ({
			id: `F${String(number).padStart(3, "0")}`,
			slug,
		}))
		.filter(
			({ id, slug }) =>
				slug && !closed.has(id) && !existsSync(closedFeaturePath(root, id)),
		)
		.map(({ id, slug }) => `${id} ${slug}`);
}

// What trume next opens while no work is open.
export function nextFeatureLine(
	root: string,
	closedId?: string,
): string | undefined {
	const item = nextBacklogFeature(root, closedId);
	if (!item) return undefined;
	return existsSync(pausedFeaturePath(root, item.id))
		? `Use trume next to resume paused feature ${item.id} ${item.name}. If its unfinished changes are in a Git stash, restore them first.`
		: `Next backlog feature: ${item.id} ${item.name}. Use trume next to start Research.`;
}

export function backlogCloseLine(root: string, closedId?: string): string {
	const item = nextBacklogFeature(root, closedId);
	if (item && existsSync(pausedFeaturePath(root, item.id)))
		return `Say "continue" to resume ${item.id} ${item.name}.`;
	return item
		? `Next in the backlog: ${item.id} ${item.name}. Say "continue" to start it.`
		: "Say what to build next.";
}

export function startFix(projectRoot: string, goal: string): Feature {
	if (!goal.trim()) throw new Error("Say what to fix.");
	const fix: Feature = {
		id: "FIX",
		name: goal.trim(),
		route: "fix",
		phase: "implement",
	};
	ensureRuntimeDir(projectRoot);
	updateState(stateFilePath(projectRoot), (state) => {
		requireMainCheckout(state);
		assertCanOpenFeature(state);
		keepClosedFeature(projectRoot, state);
		discardTask(projectRoot, state);
		state.feature = fix;
	});
	appendTaskAudit(projectRoot, {
		action: "feature-start",
		taskId: "FIX",
		reason: `started fix: ${fix.name}`,
		targets: [],
	});
	return fix;
}

export function writeDesignEscalation(projectRoot: string, feature: Feature) {
	const file = join(projectRoot, runtimeEscalation);
	if (!existsSync(file))
		writeAtomic(
			file,
			`# Design blocked for ${feature.id}\n\nThe user rejected all three design rounds. Review the feedback in ${designPath(feature, designGrill)}. Run trume resume to start a new set of rounds when ready.\n`,
		);
}

export function closeWork(projectRoot: string): string {
	const state = readState(stateFilePath(projectRoot));
	requireMainCheckout(state);
	const current = state.feature;
	if (!current || current.phase === "closed")
		return "trume: no feature or fix is open.";
	return current.route === "feature"
		? withWorkspaceWorktrees(projectRoot, () =>
				closeOpenWork(projectRoot, current),
			)
		: closeOpenWork(projectRoot, current);
}

export function clearDesignEscalation(projectRoot: string, feature: Feature) {
	if (feature.phase !== "design" || feature.design?.rejections !== maxAttempts)
		return;
	const escalation = join(projectRoot, runtimeEscalation);
	if (
		existsSync(escalation) &&
		readFileSync(escalation, "utf8").startsWith(
			`# Design blocked for ${feature.id}\n`,
		)
	) {
		rmSync(escalation);
	}
}

function closeOpenWork(projectRoot: string, current: Feature): string {
	let paused = false;
	let redTests: string[] = [];
	if (
		!setFeature(projectRoot, undefined, current, (state) => {
			const ownsTask = state.task?.id.startsWith(`${current.id}-`);
			if (current.route === "feature") {
				expireTaskOverrides(projectRoot, state);
				if (state.overrides?.lock) relockTests(projectRoot, state);
				// Use the runtime state format so task and feature snapshots are
				// validated by the same reader as the active state.
				const task = ownsTask ? state.task : undefined;
				// Until the feature resumes, resumeCommits holds the pause commits.
				const { baseCommits: resumeCommits } = taskBaseline(
					projectRoot,
					readProjectConfig(projectRoot),
				);
				const pausedTask = task && {
					...parkTask(projectRoot, task),
					resumeCommits,
				};
				const pausedFeature = {
					...state.feature,
					tasks: state.feature?.tasks?.map((entry) =>
						entry.blockedTask
							? {
									...entry,
									blockedTask: { ...entry.blockedTask, resumeCommits },
								}
							: entry,
					),
				};
				let snapshots: Record<string, string> | undefined;
				const snapshot = () => {
					if (!snapshots) {
						const { paths } = readProjectConfig(projectRoot);
						snapshots = snapshotTestFiles(
							projectRoot,
							paths.tests,
							paths.ignore,
						);
					}
					return snapshots;
				};
				const pausedTestChanges = pausedTestFiles(projectRoot, task, snapshot);
				const pausedBlockedTestChanges = Object.fromEntries(
					(state.feature?.tasks ?? []).flatMap(({ id, blockedTask }) => {
						const changes = pausedTestFiles(projectRoot, blockedTask, snapshot);
						return changes ? [[id, changes] as const] : [];
					}),
				);
				writeAtomic(
					pausedFeaturePath(projectRoot, current.id),
					`${JSON.stringify({ feature: pausedFeature, task: pausedTask, pausedTestChanges, pausedBlockedTestChanges })}\n`,
				);
				paused = true;
				pauseWorktrees(projectRoot, current.id);
				if (task && task.phase !== "done") {
					const step = task.blockedFrom ?? task.phase;
					if (step === "test") redTests = pausedTestChanges ?? [];
					else if (step === "code")
						redTests = Object.keys(changedLockedTests(task));
					// The task is unfinished by choice: Stop checks only what changes
					// after the pause.
					const unfinished = suiteFingerprint(
						projectRoot,
						readProjectConfig(projectRoot),
					);
					if (unfinished !== undefined)
						state.baselines = Object.fromEntries(
							Object.keys(state.baselines ?? {}).map((id) => [id, unfinished]),
						);
				}
			}
			// The feature's open plan task closes with it, or the next feature
			// (or a quick fix) would inherit its phase, test lock and file scope.
			// A fix's tasks (trume task start <id>) carry no FIX- prefix.
			if (current.route === "fix" || ownsTask)
				discardTask(projectRoot, state, paused);
			clearDesignEscalation(projectRoot, current);
		})
	)
		throw new Error(
			"the active feature changed. Confirm what to close before running trume done again.",
		);
	if (current.route === "feature") dropFeatureLocks(projectRoot, current.id);
	appendTaskAudit(projectRoot, {
		action: paused ? "feature-pause" : "feature-close",
		taskId: current.id,
		reason: `the user closed ${current.route} ${current.id}`,
		targets:
			current.route === "feature" ? [stagePath(current, "implement")] : [],
	});
	if (current.route === "fix") return `trume: closed fix "${current.name}".`;
	const unfinished = redTests.length
		? ` Its unfinished tests stay in the checkout (${redTests.join(", ")}) and can fail the test runs of other work. Before other work, put them and the unfinished code in a Git stash, and restore it before the feature resumes.`
		: "";
	return `trume: ${paused ? "paused" : "closed"} feature ${current.id} (${current.name}).${unfinished}\n${backlogCloseLine(projectRoot)}`;
}

// Remind once per state of what is wrong: the same problem on unchanged
// content lets the agent stop instead of looping. (stop_hook_active cannot
// tell: it is already set by the hook's earlier step-to-step continues.)
export function remindOnce(
	projectRoot: string,
	feature: Feature,
	key: string,
	reason: string,
	explicit = false,
): StopDecision {
	const version = sha256(key);
	if (feature.reminded === version)
		return explicit ? { type: "continue", reason } : { type: "allow" };
	if (!setFeature(projectRoot, { ...feature, reminded: version }, feature))
		return { type: "allow" };
	return { type: "continue", reason };
}

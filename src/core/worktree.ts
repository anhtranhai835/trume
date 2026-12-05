// execution: multi. Each plan task runs in its own session with a worktree
// for each repo. The parent keeps the feature and the running tasks' locks.
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { installMissingAgents } from "../install/agents.ts";
import {
	installSettingsPaths,
	removeTaskWorkspaceInstall,
	setupTaskWorkspaceInstall,
} from "../install/project-install.ts";
import { carryCharacterizationProofs } from "./characterize.ts";
import { git, isDefaultBranch } from "./git.ts";
import { plannedFilesOverlap } from "./globs.ts";
import {
	installPathspecs,
	isInstallAsset,
	skillDir,
	skillIgnores,
	trumeCommand,
	vendorDir,
} from "./install-paths.ts";
import { stagePath, taskReview } from "./layout.ts";
import { agentFilePath, agentMarker, agentRoles } from "./models.ts";
import { copyTaskBlock } from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { prepareTaskRepos, projectRepos, type Repo } from "./repos.ts";
import type { Feature } from "./state.ts";
import {
	maxAttempts,
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
	withFileLock,
	writeAtomic,
} from "./state.ts";
import { startTask } from "./task.ts";

type PlanTask = NonNullable<Feature["tasks"]>[number];

const locksSchema = z.record(
	z.string(),
	z.strictObject({
		files: z.array(z.string()),
		worktree: z.string().min(1),
		branch: z.string().min(1),
		merged: z.boolean().optional(),
	}),
);
export type Locks = z.infer<typeof locksSchema>;

function blockedReview(lock: Locks[string], taskId: string) {
	if (lock.merged) return undefined;
	const state = readState(stateFilePath(lock.worktree));
	if (state.parent?.task !== taskId) return undefined;
	// Stuck in TEST, CODE or REVIEW: every blocked worktree waits for resume.
	return state.task?.phase === "blocked" ? state.task : undefined;
}

// Tasks that take a parallel slot: a blocked one waits for resume.
function runningLocks(locks: Locks) {
	return Object.entries(locks).filter(
		([id, lock]) => !lock.merged && !blockedReview(lock, id),
	);
}

export const runningTaskCount = (root: string) =>
	runningLocks(readLocks(root)).length;

export function blockedWorktrees(root: string) {
	return Object.entries(readLocks(root)).flatMap(([taskId, lock]) => {
		const task = blockedReview(lock, taskId);
		return task ? [{ taskId, worktree: lock.worktree, reqs: task.reqs }] : [];
	});
}

const locksPath = (root: string) => join(root, ".trume", "locks.json");

export function readLocks(root: string): Locks {
	if (!existsSync(locksPath(root))) return {};
	return locksSchema.parse(JSON.parse(readFileSync(locksPath(root), "utf8")));
}

// Read, check and write locks.json under the main checkout's state lock, so
// two sessions starting or merging tasks at once cannot drop each other's
// entries. Keep `change` fast: other hooks wait for that lock.
function updateLocks<T>(root: string, change: (locks: Locks) => T): T {
	ensureRuntimeDir(root);
	return updateState(stateFilePath(root), () => {
		const locks = readLocks(root);
		const result = change(locks);
		writeAtomic(locksPath(root), `${JSON.stringify(locks, null, 2)}\n`);
		return result;
	});
}

const branchFor = (feature: Feature, taskId: string) =>
	`trume/${feature.id}-${taskId}`;

// A workspace-wide merge can leave several Git indexes open at once.
function withWorkspaceWorktrees<T>(root: string, operation: () => T): T {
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

// `trume task worktree <Txx>` in the main checkout.
export function startTaskWorktree(
	root: string,
	taskId: string,
): { path: string; branch: string } {
	const config = readProjectConfig(root);
	const start = () => startWorktree(root, taskId, config);
	return config.repos && existsSync(stateFilePath(root))
		? withWorkspaceWorktrees(root, start)
		: start();
}

function startWorktree(
	root: string,
	taskId: string,
	config: ProjectConfig,
): { path: string; branch: string } {
	const state = readState(stateFilePath(root));
	const feature = state.feature;
	if (state.parent) {
		throw new Error(
			"This is a task worktree; run this command in the main checkout.",
		);
	}
	if (feature?.route !== "feature" || feature.phase !== "implement") {
		throw new Error("No feature is at the Implement step.");
	}
	const task = feature.tasks?.find((planTask) => planTask.id === taskId);
	if (!task) throw new Error(`${taskId} is not in the plan of ${feature.id}.`);
	if (task.done) throw new Error(`${taskId} is already done.`);
	const done = new Set(
		(feature.tasks ?? []).filter((t) => t.done).map((t) => t.id),
	);
	const waiting = task.depends.filter((dep) => !done.has(dep));
	if (waiting.length) {
		throw new Error(
			`${taskId} is waiting for ${waiting.join(", ")} to finish first.`,
		);
	}
	const branch = branchFor(feature, taskId);
	const path = join(dirname(root), `${basename(root)}.${feature.id}-${taskId}`);
	const repos = config.repos ? projectRepos(root, config) : undefined;
	const parentBranch = repos ? undefined : singleRepoBase(root);
	if (repos) {
		checkWorkspaceRepoPaths(root, repos, config);
		feature.repos = prepareTaskRepos(root, repos, feature);
	}
	// Reserve the task's files before the slow git work, so a second session
	// sees them taken.
	const kept = readLocks(root)[taskId];
	updateLocks(root, (locks) => {
		const running = locks[taskId];
		if (running && !running.merged) {
			throw new Error(`${taskId} is already running in ${running.worktree}.`);
		}
		if (runningLocks(locks).length >= config.maxParallel)
			throw new Error(
				"The maximum of " +
					config.maxParallel +
					" parallel tasks is already running.",
			);
		const shared = Object.entries(locks)
			.filter(([, lock]) => !lock.merged)
			.flatMap(([other, lock]) =>
				task.files
					.filter((file) =>
						lock.files.some((other) => plannedFilesOverlap(file, other)),
					)
					.map((file) => `${file} (${other})`),
			);
		if (shared.length) {
			throw new Error(
				`${taskId} shares files with a running task: ${shared.join(", ")}. Wait until that task is merged, then run this again.`,
			);
		}
		// A merged task's kept worktree (an ignored .env.local) stays tracked
		// under its branch so prune can retry it.
		if (running?.merged && running.branch !== branch)
			locks[running.branch] = running;
		locks[taskId] = { files: task.files, worktree: path, branch };
	});
	try {
		if (repos) {
			addWorkspaceWorktrees(path, repos, branch, feature, task, root);
		} else if (
			git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok
		) {
			// A reopened task: its merged branch (and maybe its worktree, kept for
			// an ignored file) is still there, so reattach and catch it up.
			reattachTaskWorktree(root, path, branch, parentBranch ?? "");
			seedTaskWorktree(path, feature, task, root, parentBranch ?? "");
		} else {
			const added = git(root, ["worktree", "add", "-b", branch, path]);
			if (!added.ok) throw new Error(`git worktree add failed: ${added.out}`);
			try {
				seedTaskWorktree(path, feature, task, root, parentBranch ?? "");
			} catch (error) {
				// A half-made worktree would block the retry as already running.
				const removed = git(root, ["worktree", "remove", "--force", path]);
				if (removed.ok || !existsSync(path))
					git(root, ["branch", "-D", branch]);
				throw error;
			}
		}
	} catch (error) {
		updateLocks(root, (locks) => {
			// A reopened task's kept worktree stays tracked for prune.
			if (kept?.branch === branch) locks[taskId] = kept;
			else delete locks[taskId];
		});
		throw error;
	}
	appendTaskAudit(root, {
		action: "worktree-start",
		taskId: `${feature.id}-${taskId}`,
		reason: `running in parallel in ${path}`,
		targets: task.files,
	});
	return { path, branch };
}

function singleRepoBase(root: string): string {
	const dirty = git(root, [
		"status",
		"--porcelain",
		"--",
		".",
		":(exclude).trume",
		...generatedExcludes,
	]);
	if (!dirty.ok) throw new Error(`git status failed: ${dirty.out}`);
	if (dirty.out) {
		throw new Error(
			"The main checkout has uncommitted changes, and a new worktree would not have them. Commit first, then run this again.",
		);
	}
	const head = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (!head.ok || head.out === "HEAD") {
		throw new Error(
			"The main checkout must be on a branch (the feature branch).",
		);
	}
	if (isDefaultBranch(root, head.out)) {
		throw new Error(
			`The main checkout is on ${head.out}; task worktrees merge into the feature branch, never into ${head.out}. Create or switch to the feature branch, then run this again.`,
		);
	}
	return head.out;
}

function reattachTaskWorktree(
	root: string,
	path: string,
	branch: string,
	parentBranch: string,
): void {
	if (existsSync(path)) {
		const current = git(path, ["symbolic-ref", "--short", "HEAD"]);
		if (!current.ok || current.out !== branch)
			throw new Error(
				`${path} is not on ${branch}. Move it away, then run this again.`,
			);
	} else {
		const added = git(root, ["worktree", "add", path, branch]);
		if (!added.ok) throw new Error(`git worktree add failed: ${added.out}`);
	}
	const caughtUp = git(path, ["merge", "--ff-only", parentBranch]);
	if (!caughtUp.ok)
		throw new Error(
			`${branch} has commits that are not in ${parentBranch}. Merge or delete it, then run this again.`,
		);
}

function seedTaskWorktree(
	path: string,
	feature: Feature,
	task: PlanTask,
	root: string,
	parentBranch: string,
): void {
	// The worktree has the committed trume/ files but no runtime state yet.
	mkdirSync(join(path, ".trume"), { recursive: true });
	writeAtomic(
		stateFilePath(path),
		`${JSON.stringify({
			attempts: {},
			feature: {
				id: feature.id,
				name: feature.name,
				route: feature.route,
				phase: feature.phase,
				...(feature.dir && { dir: feature.dir }),
				...(feature.approvals && { approvals: feature.approvals }),
				...(feature.specRevision && { specRevision: feature.specRevision }),
				...(feature.legacySpec && { legacySpec: feature.legacySpec }),
				// The chosen mockup and the migration units steer the task
				// hints for the implementer and reviewer in the worktree too.
				...(feature.design && { design: feature.design }),
				...(feature.migrationUnits && {
					migrationUnits: feature.migrationUnits,
				}),
				...(feature.legacyVersion && { legacyVersion: feature.legacyVersion }),
				...(feature.repos && { repos: feature.repos }),
				tasks: feature.tasks,
			},
			parent: { root, branch: parentBranch, task: task.id },
		})}\n`,
	);
	startTask(path, {
		id: `${feature.id}-${task.id}`,
		reqs: task.reqs,
		files: task.files,
	});
	installMissingAgents(path);
}

const copiedDirs = ["trume", ".trume"];
const catalog = "trume/component-catalog.md";
const catalogBase = ".trume/catalog-base.md";

// A workspace task edits a copy of the catalog that cleanup deletes. Merge its
// entries into the parent's catalog, keeping entries other tasks added since.
function mergeCatalog(
	taskRoot: string,
	parentRoot: string,
): string | undefined {
	const read = (file: string) =>
		existsSync(file) ? readFileSync(file, "utf8") : "";
	const ours = read(join(taskRoot, catalog));
	const base = read(join(taskRoot, catalogBase));
	if (ours === base) return undefined;
	const target = join(parentRoot, catalog);
	const theirs = read(target);
	if (theirs === base) {
		writeAtomic(target, ours);
		return undefined;
	}
	const files = Object.entries({ current: theirs, base, task: ours }).map(
		([name, text]) => {
			const file = join(taskRoot, ".trume", `catalog-${name}.tmp`);
			writeFileSync(file, text);
			return file;
		},
	);
	// Entries both sides added at the same place are both kept.
	const merged = spawnSync("git", ["merge-file", "-p", "--union", ...files], {
		encoding: "utf8",
	});
	if (merged.status !== 0)
		return `could not merge ${catalog}: ${merged.stderr || merged.error?.message}`;
	writeAtomic(target, merged.stdout);
	return undefined;
}

function checkWorkspaceRepoPaths(
	root: string,
	repos: Repo[],
	config: ProjectConfig,
): void {
	const occupied = [
		...copiedDirs,
		...config.clis.map((cli) => `.${cli}/agents`),
		...(config.install !== "plugin"
			? [
					...config.clis.map((cli) => skillDir[cli]),
					...installSettingsPaths(config.clis),
				]
			: []),
	].map((name) => (process.platform === "win32" ? name.toLowerCase() : name));
	for (const repo of repos) {
		const path = relative(root, repo.dir).replaceAll("\\", "/");
		const name = process.platform === "win32" ? path.toLowerCase() : path;
		if (
			!name ||
			occupied.some(
				(dir) =>
					dir === name ||
					dir.startsWith(`${name}/`) ||
					name.startsWith(`${dir}/`),
			)
		)
			throw new Error(
				`${repo.key}: ${repo.dir} overlaps another task workspace directory.`,
			);
		occupied.push(name);
	}
}

function addWorkspaceWorktrees(
	path: string,
	repos: Repo[],
	branch: string,
	feature: Feature,
	task: PlanTask,
	root: string,
): void {
	// An existing sibling may hold user files or a previously retained task.
	mkdirSync(path);
	const added: Repo[] = [];
	const config = readProjectConfig(root);
	try {
		cpSync(join(root, "trume"), join(path, "trume"), {
			recursive: true,
			filter: (source) =>
				!isInstallAsset(relative(root, source).replaceAll("\\", "/")),
		});
		// The catalog the task started from, to merge its entries back.
		mkdirSync(join(path, ".trume"), { recursive: true });
		const catalogFile = join(root, catalog);
		if (existsSync(catalogFile)) cpSync(catalogFile, join(path, catalogBase));
		setupTaskWorkspaceInstall(path, config);
		for (const repo of repos) {
			const base = feature.repos?.[repo.key]?.lastCommit;
			if (!base)
				throw new Error(`${repo.key}: no feature branch was recorded.`);
			const existing = git(repo.dir, ["branch", "--list", branch]);
			if (!existing.ok || existing.out) {
				const reason = existing.ok
					? `branch ${branch} already exists`
					: existing.out;
				throw new Error(`${repo.key}: git worktree add failed: ${reason}`);
			}
			// Git may create the branch or worktree before a checkout hook fails.
			added.push(repo);
			const result = git(repo.dir, [
				"worktree",
				"add",
				"-b",
				branch,
				join(path, repo.prefix),
				base,
			]);
			if (!result.ok)
				throw new Error(`${repo.key}: git worktree add failed: ${result.out}`);
		}
		seedTaskWorktree(path, feature, task, root, "workspace");
	} catch (error) {
		for (const repo of added.reverse()) {
			const child = join(path, repo.prefix);
			const removed = git(repo.dir, ["worktree", "remove", "--force", child]);
			if (removed.ok || !existsSync(child))
				git(repo.dir, ["branch", "-d", branch]);
		}
		removeWorkspaceCopies(path, repos, config);
		throw error;
	}
}

// Stage everything but the runtime folder and the files trume regenerates in
// every worktree (agents, installed skills, vendor copy). `:(exclude).trume`
// exits 1 when .trume is gitignored, so it cannot tell a real add failure apart.
const agentPaths = (["claude", "codex"] as const).flatMap((cli) =>
	agentRoles.map((role) => agentFilePath(cli, role)),
);
const unstaged = [
	".trume",
	vendorDir,
	...skillIgnores.map((path) => `:(glob)${path}**`),
	...agentPaths,
];
// The same files never hold a task's unmerged work.
const generatedExcludes = [
	...installPathspecs,
	...agentPaths.map((path) => `:(exclude)${path}`),
];
function stageAll(dir: string): { ok: boolean; out: string } {
	const added = git(dir, ["add", "-A", "--", "."]);
	return added.ok ? git(dir, ["reset", "-q", "--", ...unstaged]) : added;
}

// A worktree task passed review with its checklist done: commit it, merge it
// into the parent's feature branch and mark it done there. undefined = done;
// otherwise the reason it could not merge (the lock stays).
export function mergeTaskWorktree(
	projectRoot: string,
	state: RuntimeState,
	task: PlanTask,
): string | undefined {
	const parent = state.parent;
	const feature = state.feature;
	if (!parent || !feature) return "not a task worktree";
	const branch = branchFor(feature, task.id);
	const config = readProjectConfig(projectRoot);
	if (config.repos) {
		try {
			return withWorkspaceWorktrees(parent.root, () => {
				const lock = readLocks(parent.root)[task.id];
				if (lock?.merged) return undefined;
				const main = readState(stateFilePath(parent.root)).feature;
				if (lock?.branch !== branch || main?.id !== feature.id)
					return `${task.id} no longer has an active lock for ${feature.id}`;
				// The ticks and reasons were written in the task's copy of the plan;
				// without a place for them in the parent, cleanup would lose them.
				const planFile = stagePath(feature, "plan");
				const parentPlan = join(parent.root, planFile);
				const taskPlan = join(projectRoot, planFile);
				const read = (file: string) =>
					existsSync(file) ? readFileSync(file, "utf8") : "";
				const taskText = read(taskPlan);
				const plan = copyTaskBlock(read(parentPlan), taskText, task.id);
				// copyTaskBlock(x, x) only asks whether the task copy has the block.
				if (
					plan === undefined &&
					copyTaskBlock(taskText, taskText, task.id) !== undefined
				)
					return `${task.id} is missing from ${planFile} in the main checkout; restore it so the task's checklist is not lost`;
				const failure = mergeWorkspaceRepos(
					projectRoot,
					parent.root,
					config,
					feature,
					task,
					branch,
				);
				if (failure) return failure;
				for (let attempt = 1; attempt <= maxAttempts; attempt++) {
					const file = taskReview(feature, `${feature.id}-${task.id}`, attempt);
					const source = join(projectRoot, file);
					if (!file.startsWith("trume/") || !existsSync(source)) continue;
					const destination = join(parent.root, file);
					mkdirSync(dirname(destination), { recursive: true });
					writeAtomic(destination, readFileSync(source));
				}
				if (plan !== undefined) writeAtomic(parentPlan, plan);
				const catalogFailure = mergeCatalog(projectRoot, parent.root);
				if (catalogFailure) return catalogFailure;
				markTaskMerged(
					projectRoot,
					parent,
					feature,
					task,
					branch,
					"the workspace feature branches",
				);
			});
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}
	const taskBranch = git(projectRoot, ["symbolic-ref", "--short", "HEAD"]);
	if (!taskBranch.ok || taskBranch.out !== branch)
		return `the task worktree must be on ${branch}`;
	const added = stageAll(projectRoot);
	if (!added.ok) return `git add failed: ${added.out}`;
	const staged = git(projectRoot, ["diff", "--cached", "--quiet"]);
	if (!staged.ok) {
		const commit = git(projectRoot, [
			"commit",
			"--quiet",
			"-m",
			`feat(${feature.id}): ${task.id} ${task.title}`.trim(),
		]);
		if (!commit.ok) return `git commit failed: ${commit.out}`;
	}
	try {
		// One merge at a time: a parallel task's failure must not abort ours.
		return withWorkspaceWorktrees(parent.root, () =>
			mergeIntoParent(projectRoot, parent, feature, task, branch),
		);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function mergeIntoParent(
	projectRoot: string,
	parent: NonNullable<RuntimeState["parent"]>,
	feature: Feature,
	task: PlanTask,
	branch: string,
): string | undefined {
	const lock = readLocks(parent.root)[task.id];
	if (lock?.merged && lock.branch === branch) return undefined;
	// A closed feature drops its locks; a late worktree must not finish a
	// task of the same id in the next feature.
	const main = readState(stateFilePath(parent.root)).feature;
	if (lock?.branch !== branch || lock.merged || main?.id !== feature.id)
		return `${task.id} no longer has an active lock for ${feature.id}`;
	const current = git(parent.root, ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (current.out !== parent.branch) {
		return `the main checkout is on branch ${current.out}, not ${parent.branch}`;
	}
	if (isDefaultBranch(parent.root, parent.branch)) {
		return `${parent.branch} is the main branch; merge tasks into a feature branch instead`;
	}
	const mergeHead = ["rev-parse", "--verify", "-q", "MERGE_HEAD"];
	if (git(parent.root, mergeHead).ok)
		return "the main checkout has a merge in progress; finish or abort it first";
	const merge = git(parent.root, [
		"merge",
		"--no-ff",
		"--no-edit",
		"--no-overwrite-ignore",
		"-m",
		`Merge ${task.id} (${feature.id}) into ${parent.branch}`,
		branch,
	]);
	if (!merge.ok) {
		const failure = mergeFailure(parent.root, merge.out);
		// Abort only the merge this call started.
		if (git(parent.root, mergeHead).ok) git(parent.root, ["merge", "--abort"]);
		return failure;
	}
	markTaskMerged(projectRoot, parent, feature, task, branch, parent.branch);
	return undefined;
}

function mergeFailure(root: string, output: string): string {
	const conflicts = git(root, ["diff", "--name-only", "--diff-filter=U"]).out;
	return conflicts
		? `merge conflict: ${conflicts.split(/\r?\n/).join(", ")}`
		: `git merge failed: ${output}`;
}

function mergeWorkspaceRepos(
	path: string,
	root: string,
	config: ProjectConfig,
	feature: Feature,
	task: PlanTask,
	branch: string,
): string | undefined {
	const targets: { repo: Repo; base: string; head: string }[] = [];
	for (const repo of projectRepos(root, config)) {
		const child = join(path, repo.prefix);
		const recorded = feature.repos?.[repo.key];
		if (!recorded) return `${repo.key}: no feature branch was recorded`;
		const childBranch = git(child, ["symbolic-ref", "--short", "HEAD"]);
		if (!childBranch.ok || childBranch.out !== branch)
			return `${repo.key}: the task worktree must be on ${branch}`;
		const added = stageAll(child);
		if (!added.ok) return `${repo.key}: git add failed: ${added.out}`;
		const staged = git(child, ["diff", "--cached", "--name-only"]);
		if (!staged.ok) return `${repo.key}: git diff failed: ${staged.out}`;
		if (staged.out) {
			const commit = git(child, [
				"commit",
				"--quiet",
				"-m",
				`feat(${feature.id}): ${task.id} ${task.title}`.trim(),
			]);
			if (!commit.ok) return `${repo.key}: git commit failed: ${commit.out}`;
		}
		const childHead = git(child, ["rev-parse", "HEAD"]);
		if (!childHead.ok)
			return `${repo.key}: could not read task HEAD: ${childHead.out}`;
		if (childHead.out === recorded.lastCommit) continue;

		const base = recorded.branch;
		const current = git(repo.dir, ["symbolic-ref", "--short", "HEAD"]);
		if (!current.ok || current.out !== base)
			return `${repo.key}: the parent checkout must be on ${base} (found ${current.ok ? current.out : "no branch"})`;
		if (isDefaultBranch(repo.dir, base))
			return `${repo.key}: ${base} is the default branch; merge tasks into a feature branch instead`;
		const status = git(repo.dir, [
			"status",
			"--porcelain",
			"--untracked-files=no",
		]);
		if (!status.ok) return `${repo.key}: git status failed: ${status.out}`;
		if (
			status.out ||
			git(repo.dir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]).ok
		)
			return `${repo.key}: the parent checkout has uncommitted changes or a merge in progress`;
		const head = git(repo.dir, ["rev-parse", "HEAD"]);
		if (!head.ok) return `${repo.key}: could not read parent HEAD: ${head.out}`;
		targets.push({ repo, base, head: head.out });
	}

	const started: ((typeof targets)[number] & { committed: boolean })[] = [];
	try {
		for (const target of targets) {
			const { repo } = target;
			const merge = git(repo.dir, [
				"merge",
				"--no-ff",
				"--no-commit",
				"--no-overwrite-ignore",
				branch,
			]);
			// An already merged branch succeeds without leaving a MERGE_HEAD.
			if (git(repo.dir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]).ok)
				started.push({ ...target, committed: false });
			if (!merge.ok)
				throw new Error(`${repo.key}: ${mergeFailure(repo.dir, merge.out)}`);
		}
		for (const target of started) {
			const { repo, base } = target;
			const commit = git(repo.dir, [
				"commit",
				"--quiet",
				"-m",
				`Merge ${task.id} (${feature.id}) into ${base}`,
			]);
			if (!commit.ok)
				throw new Error(`${repo.key}: git commit failed: ${commit.out}`);
			target.committed = true;
		}
	} catch (error) {
		const failures = [error instanceof Error ? error.message : String(error)];
		for (const { repo, head, committed } of started.reverse()) {
			const rollback = git(
				repo.dir,
				committed ? ["reset", "--merge", head] : ["merge", "--abort"],
			);
			if (!rollback.ok)
				failures.push(`${repo.key}: could not undo the merge: ${rollback.out}`);
		}
		return failures.join("\n");
	}
	return undefined;
}

function markTaskMerged(
	projectRoot: string,
	parent: NonNullable<RuntimeState["parent"]>,
	feature: Feature,
	task: PlanTask,
	branch: string,
	target: string,
): void {
	// The merge moved each workspace repo's feature branch: record its new
	// head, so the next Stop does not read the merge as someone else's work.
	const config = readProjectConfig(parent.root);
	const heads = config.repos
		? projectRepos(parent.root, config).flatMap((repo) => {
				const head = git(repo.dir, ["rev-parse", "HEAD"]);
				return head.ok ? [[repo.key, head.out] as const] : [];
			})
		: [];
	const proofs = readState(stateFilePath(projectRoot)).characterized;
	updateState(stateFilePath(parent.root), (main) => {
		if (!main.feature?.tasks) return;
		carryCharacterizationProofs(parent.root, main, proofs);
		for (const [key, head] of heads) {
			const recorded = main.feature.repos?.[key];
			if (recorded && main.feature.repos)
				main.feature.repos[key] = { ...recorded, lastCommit: head };
		}
		const tasks = main.feature.tasks.map((planTask) =>
			planTask.id === task.id ? { ...planTask, done: true } : planTask,
		);
		main.feature = {
			...main.feature,
			tasks,
			phase: tasks.every((planTask) => planTask.done)
				? "evaluate"
				: main.feature.phase,
		};
	});
	updateLocks(parent.root, (locks) => {
		const lock = locks[task.id];
		if (lock) locks[task.id] = { ...lock, merged: true };
	});
	appendTaskAudit(parent.root, {
		action: "worktree-merge",
		taskId: `${feature.id}-${task.id}`,
		reason: `merged ${branch} into ${target}`,
		targets: [branch],
	});
}

function removeEmptyDirectory(path: string): boolean {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry) return true;
	if (!entry.isDirectory()) return false;
	try {
		rmdirSync(path);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return true;
		if (code === "ENOTEMPTY" || code === "EEXIST") return false;
		throw error;
	}
}

function removeWorkspaceCopies(
	path: string,
	repos: Repo[],
	config: ProjectConfig,
): boolean {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry?.isDirectory()) return !entry;
	if (workspaceDirectory(path, join(path, ".trume")))
		removeTaskWorkspaceInstall(path);
	for (const dir of copiedDirs)
		rmSync(join(path, dir), { recursive: true, force: true });
	for (const cli of config.clis) {
		for (const role of agentRoles) {
			const file = join(path, agentFilePath(cli, role));
			if (
				workspaceDirectory(path, dirname(file)) &&
				lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
				readFileSync(file, "utf8").includes(agentMarker)
			)
				rmSync(file, { force: true });
		}
	}
	const parents = new Set(
		config.clis
			.flatMap((cli) => [
				`.${cli}/agents`,
				skillDir[cli],
				...(cli === "codex" ? [".codex/rules"] : []),
			])
			.flatMap((dir) => [join(path, dir), dirname(join(path, dir))]),
	);
	for (const repo of repos) {
		for (
			let dir = dirname(join(path, repo.prefix));
			dir !== path;
			dir = dirname(dir)
		)
			parents.add(dir);
	}
	for (const dir of [...parents].sort((a, b) => b.length - a.length))
		if (workspaceDirectory(path, dir)) removeEmptyDirectory(dir);
	return removeEmptyDirectory(path);
}

// Never follow a task directory that was replaced with a symlink or junction.
function workspaceDirectory(root: string, path: string): boolean {
	const parent = dirname(path);
	if (path !== root && (path === parent || !workspaceDirectory(root, parent)))
		return false;
	const entry = lstatSync(path, { throwIfNoEntry: false });
	return !entry || entry.isDirectory();
}

// ponytail: known build and dependency folders only; any other ignored folder
// (local-data/) may hold the only copy of its files. Extend when a tool's
// output folder keeps worktrees around.
const rebuiltFolders = new Set([
	"node_modules",
	"dist",
	"build",
	"out",
	"target",
	"coverage",
	".next",
	".turbo",
	".cache",
	"__pycache__",
	".venv",
	"venv",
]);

// Status lines that block a prune. Rebuilt output folders are skipped;
// every other ignored file or folder may be the only copy, so it counts.
function keptFiles(status: string): string[] {
	return status.split(/\r?\n/).filter((line) => {
		// An exclude pathspec does not hide the ignored .trume/ folder line.
		if (!line || line === "!! .trume/") return false;
		if (!(line.startsWith("!! ") && line.endsWith("/"))) return true;
		const folder = line.slice(3, -1).split("/").pop() ?? "";
		return !rebuiltFolders.has(folder);
	});
}

function pruneWorkspace(
	root: string,
	lock: Locks[string],
	config: ProjectConfig,
	left: string[],
): boolean {
	const workspace = resolve(lock.worktree);
	const suffix = /^trume\/([^/\\]+)$/.exec(lock.branch)?.[1];
	if (
		!suffix ||
		workspace !== resolve(dirname(root), `${basename(root)}.${suffix}`)
	)
		return false;
	if (!workspaceDirectory(workspace, workspace)) return false;
	const repoConfig =
		workspaceDirectory(workspace, join(workspace, "trume")) &&
		existsSync(join(workspace, "trume", "project.yaml"))
			? readProjectConfig(workspace)
			: config;
	const repos = projectRepos(root, repoConfig);
	checkWorkspaceRepoPaths(root, repos, repoConfig);
	let removed = true;
	const retained = `left ${lock.worktree}: it holds files trume did not create`;
	for (const repo of repos) {
		const path = join(workspace, repo.prefix);
		if (!workspaceDirectory(workspace, path)) {
			removed = false;
			continue;
		}
		if (existsSync(path)) {
			const current = git(path, ["symbolic-ref", "--short", "HEAD"]);
			const status = git(path, [
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--ignored=matching",
			]);
			const kept = status.ok ? keptFiles(status.out) : [];
			if (
				!current.ok ||
				current.out !== lock.branch ||
				!status.ok ||
				kept.length
			) {
				if (kept.length && !left.includes(retained)) left.push(retained);
				removed = false;
				continue;
			}
		}
		const worktree = git(repo.dir, ["worktree", "remove", "--force", path]);
		if (!worktree.ok && existsSync(path)) {
			removed = false;
			continue;
		}
		const branch = git(repo.dir, ["branch", "-d", lock.branch]);
		if (
			!branch.ok &&
			git(repo.dir, [
				"show-ref",
				"--verify",
				"--quiet",
				`refs/heads/${lock.branch}`,
			]).ok
		)
			removed = false;
	}
	if (!removed) return false;
	if (!removeWorkspaceCopies(workspace, repos, repoConfig)) left.push(retained);
	return true;
}

// Remove the worktrees and branches of merged tasks (never the one a session
// is running in: that session ends before the main checkout cleans up).
export function pruneMergedWorktrees(
	root: string,
	left: string[] = [],
): string[] {
	if (!Object.values(readLocks(root)).some((lock) => lock.merged)) return [];
	const config = readProjectConfig(root);
	return config.repos
		? withWorkspaceWorktrees(root, () => pruneWorktrees(root, config, left))
		: pruneWorktrees(root, config, left);
}

function pruneWorktrees(
	root: string,
	config: ProjectConfig,
	left: string[],
): string[] {
	const locks = readLocks(root);
	const removed: string[] = [];
	for (const [taskId, lock] of Object.entries(locks)) {
		if (!lock.merged) continue;
		if (config.repos) {
			if (pruneWorkspace(root, lock, config, left)) removed.push(taskId);
			continue;
		}
		if (existsSync(lock.worktree)) {
			const current = git(lock.worktree, ["symbolic-ref", "--short", "HEAD"]);
			const status = git(lock.worktree, [
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--ignored=matching",
				"--",
				".",
				":(exclude).trume",
				...generatedExcludes,
			]);
			// ponytail: an ignored folder (node_modules/, dist/) is rebuilt output;
			// an ignored file (.env.local) may be the only copy, so it is kept.
			const kept = keptFiles(status.out);
			if (
				!current.ok ||
				current.out !== lock.branch ||
				!status.ok ||
				kept.length
			) {
				left.push(`left ${lock.worktree}: it has changes that were not merged`);
				continue;
			}
		}
		const worktree = git(root, [
			"worktree",
			"remove",
			"--force",
			lock.worktree,
		]);
		if (!worktree.ok && existsSync(lock.worktree)) continue;
		// A commit added after the merge makes -d refuse: keep the lock so the
		// branch stays tracked instead of being forgotten.
		const branch = git(root, ["branch", "-d", lock.branch]);
		if (
			!branch.ok &&
			git(root, [
				"show-ref",
				"--verify",
				"--quiet",
				`refs/heads/${lock.branch}`,
			]).ok
		) {
			left.push(
				`left branch ${lock.branch}: it has commits that were not merged`,
			);
			continue;
		}
		removed.push(taskId);
	}
	// Delete only what was removed: a task started meanwhile keeps its entry.
	if (removed.length)
		updateLocks(root, (latest) => {
			for (const taskId of removed) {
				if (latest[taskId]?.merged) delete latest[taskId];
			}
		});
	return removed;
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
// opened in their own worktree now, and which are running.
export function multiTaskLine(
	root: string,
	feature: Feature,
): string | undefined {
	const left: string[] = [];
	pruneMergedWorktrees(root, left);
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
		.slice(0, Math.max(0, config.maxParallel - running.length));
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
	if (!ready.length) {
		const line =
			running.length || blocked.length
				? `trume (execution: multi): no more tasks can start yet.${runningPart} ${blockedPart}`
				: undefined;
		return [...left, line].filter(Boolean).join("\n") || undefined;
	}
	const command = `${trumeCommand()} task worktree`;
	const target = workspace ? "the workspace feature branches" : "this branch";
	const line = `trume (execution: multi): tasks ready now: ${ready.map((task) => task.id).join(", ")}. Commit the current changes, then for each task run \`${command} <Txx>\`. Use the task workspace for TEST with the tester → CODE with the implementer → REVIEW with the independent reviewer. Only tasks with satisfied dependencies can start, up to maxParallel. Each passed task merges into ${target}. The orchestrator coordinates and handles blockers in plain words.${runningPart} ${blockedPart}`;
	return [...left, line].join("\n");
}

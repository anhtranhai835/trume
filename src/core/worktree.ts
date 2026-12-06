import { cpSync, existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { installMissingAgents } from "../install/agents.ts";
import {
	installSettingsPaths,
	setupTaskWorkspaceInstall,
} from "../install/project-install.ts";
import { git, isDefaultBranch } from "./git.ts";
import { plannedFilesOverlap } from "./globs.ts";
import { isInstallAsset, skillDir } from "./install-paths.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { prepareTaskRepos, projectRepos, type Repo } from "./repos.ts";
import {
	type Feature,
	readState,
	stateFilePath,
	writeAtomic,
} from "./state.ts";
import { startTask } from "./task.ts";
import {
	branchFor,
	readLocks,
	runningLocks,
	updateLocks,
	withWorkspaceWorktrees,
} from "./task-locks.ts";
import { catalog, catalogBase, generatedExcludes } from "./worktree-merge.ts";
import { workspaceDirectory } from "./worktree-paths.ts";
import { removeWorkspaceCopies } from "./worktree-prune.ts";

export type PlanTask = NonNullable<Feature["tasks"]>[number];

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
		const gitDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
		if (
			!current.ok ||
			current.out !== branch ||
			git(path, gitDir).out !== git(root, gitDir).out
		)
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

export const copiedDirs = ["trume", ".trume"];

export function checkWorkspaceRepoPaths(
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
	const workspace = resolve(path);
	const reopening = existsSync(workspace);
	if (reopening) {
		const safe = copiedDirs.every((dir) =>
			workspaceDirectory(workspace, join(path, dir)),
		);
		const parent = safe ? readState(stateFilePath(path)).parent : undefined;
		if (parent?.root !== root || parent.task !== task.id)
			throw new Error(`${path} is not a workspace for ${branch}.`);
	} else {
		mkdirSync(path);
	}
	const added: { repo: Repo; hadBranch: boolean }[] = [];
	const config = readProjectConfig(root);
	try {
		for (const repo of repos) {
			const child = join(path, repo.prefix);
			if (!workspaceDirectory(workspace, child))
				throw new Error(`${repo.key}: ${child} is not a workspace directory.`);
			const base = feature.repos?.[repo.key]?.lastCommit;
			if (!base)
				throw new Error(`${repo.key}: no feature branch was recorded.`);
			const existing = git(repo.dir, ["branch", "--list", branch]);
			if (!existing.ok)
				throw new Error(`${repo.key}: git branch failed: ${existing.out}`);
			const hadBranch = Boolean(existing.out);
			// Record newly attached checkouts before Git can partially create them.
			const childExists = existsSync(child);
			if (!childExists) added.push({ repo, hadBranch });
			if (hadBranch || childExists) {
				reattachTaskWorktree(repo.dir, child, branch, base);
				continue;
			}
			const result = git(repo.dir, [
				"worktree",
				"add",
				"-b",
				branch,
				child,
				base,
			]);
			if (!result.ok)
				throw new Error(`${repo.key}: git worktree add failed: ${result.out}`);
		}
		cpSync(join(root, "trume"), join(path, "trume"), {
			recursive: true,
			filter: (source) =>
				!isInstallAsset(relative(root, source).replaceAll("\\", "/")),
		});
		// The catalog the task started from, to merge its entries back.
		mkdirSync(join(path, ".trume"), { recursive: true });
		const catalogFile = join(root, catalog);
		if (existsSync(catalogFile)) cpSync(catalogFile, join(path, catalogBase));
		if (!reopening) setupTaskWorkspaceInstall(path, config);
		seedTaskWorktree(path, feature, task, root, "workspace");
	} catch (error) {
		for (const { repo, hadBranch } of added.reverse()) {
			const child = join(path, repo.prefix);
			const removed = git(repo.dir, ["worktree", "remove", "--force", child]);
			if (!hadBranch && (removed.ok || !existsSync(child)))
				git(repo.dir, ["branch", "-d", branch]);
		}
		if (!reopening) removeWorkspaceCopies(path, repos, config);
		throw error;
	}
}

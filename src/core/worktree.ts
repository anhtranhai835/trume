import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { installMissingAgents } from "../install/agents.ts";
import { setupTaskWorkspaceInstall } from "../install/project-install.ts";
import { carryCharacterizationProofs } from "./characterize.ts";
import { git, isDefaultBranch } from "./git.ts";
import { plannedFilesOverlap } from "./globs.ts";
import { sha256 } from "./hash.ts";
import { isInstallAsset } from "./install-paths.ts";
import { stagePath } from "./layout.ts";
import type { PlanTask } from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { prepareTaskRepos, projectRepos, type Repo } from "./repos.ts";
import {
	type Feature,
	type RuntimeState,
	readState,
	stateFilePath,
	writeAtomic,
} from "./state.ts";
import { startTask } from "./task.ts";
import {
	branchFor,
	type Locks,
	readLocks,
	runningLocks,
	updateLocks,
	withWorkspaceWorktrees,
} from "./task-locks.ts";
import { hashFile, startFromHead } from "./test-lock.ts";
import {
	catalog,
	catalogBase,
	checkWorkspaceRepoPaths,
	copiedDirs,
	generatedExcludes,
	planBase,
	rootBase,
	workspaceDirectory,
} from "./worktree-paths.ts";
import { removeWorkspaceCopies } from "./worktree-prune.ts";
import {
	copyWorkspaceRootFiles,
	removeWorkspaceRootFiles,
	workspaceRootFiles,
	workspaceRootInput,
} from "./worktree-root.ts";

// `trume task worktree <Txx>` in the main checkout.
export function startTaskWorktree(
	root: string,
	taskId: string,
): { path: string; branch: string } {
	const config = readProjectConfig(root);
	if (!existsSync(stateFilePath(root)))
		throw new Error("No feature is at the Implement step.");
	if (config.execution !== "multi")
		throw new Error("Task worktrees require execution: multi.");
	return withWorkspaceWorktrees(root, () =>
		startWorktree(root, taskId, config),
	);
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
	const repos = config.repos ? projectRepos(root, config) : undefined;
	const base = repos ? undefined : singleRepoBase(root, config);
	const parentBranch = base?.branch;
	const prefix = base?.prefix ?? "";
	const repoRoot = prefix
		? resolve(root, ...prefix.split("/").map(() => ".."))
		: root;
	let checkout = join(
		dirname(repoRoot),
		`${basename(repoRoot)}.${feature.id}-${taskId}`,
	);
	const kept = readLocks(root)[taskId];
	const merged = kept?.merged && kept.branch === branch ? kept : undefined;
	if (repos) {
		if (merged) checkout = merged.worktree;
		if (
			state.retainedWorkspaces?.some((path) => !relative(path, checkout)) &&
			existsSync(checkout)
		) {
			const original = checkout;
			for (
				let index = 2;
				lstatSync(checkout, { throwIfNoEntry: false });
				index++
			)
				checkout = `${original}.${index}`;
		}
	}
	const path = prefix ? join(checkout, prefix) : checkout;
	if (repos) {
		checkWorkspaceRepoPaths(root, repos, config);
		feature.repos = prepareTaskRepos(root, repos, feature);
	}
	// Reserve the task's files before the slow git work, so a second session
	// sees them taken.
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
			addWorkspaceWorktrees(path, repos, branch, feature, task, root, merged);
		} else if (
			git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok
		) {
			// A reopened task: its merged branch (and maybe its worktree, kept for
			// an ignored file) is still there, so reattach and catch it up.
			reattachTaskWorktree(root, checkout, branch, parentBranch ?? "", merged);
			seedTaskWorktree(path, feature, task, root, parentBranch ?? "");
		} else {
			const added = git(root, ["worktree", "add", "-b", branch, checkout]);
			if (!added.ok) throw new Error(`git worktree add failed: ${added.out}`);
			try {
				seedTaskWorktree(path, feature, task, root, parentBranch ?? "");
			} catch (error) {
				// A half-made worktree would block the retry as already running.
				const removed = git(root, ["worktree", "remove", "--force", checkout]);
				if (removed.ok || !existsSync(checkout))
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

function singleRepoBase(
	root: string,
	config: ProjectConfig,
): { branch: string; prefix: string } {
	const dirty = git(root, [
		"status",
		"--porcelain",
		"--",
		".",
		":(exclude).trume",
		...generatedExcludes(root),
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
	if (isDefaultBranch(root, head.out, config.mainBranch)) {
		throw new Error(
			`The main checkout is on ${head.out}; task worktrees merge into the feature branch, never into ${head.out}. Create or switch to the feature branch, then run this again.`,
		);
	}
	const prefix = git(root, ["rev-parse", "--show-prefix"]);
	return {
		branch: head.out,
		prefix: prefix.ok ? prefix.out.replace(/\/+$/, "") : "",
	};
}

function reattachTaskWorktree(
	root: string,
	path: string,
	branch: string,
	parentBranch: string,
	merged: Locks[string] | undefined,
	key = "default",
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
	}
	const ancestor = git(root, [
		"merge-base",
		"--is-ancestor",
		branch,
		parentBranch,
	]).ok;
	// Squash and rebase merges lose ancestry. Never discard work added
	// after delivery. Older locks recorded only the merged flag, so they
	// cannot show whether such work exists.
	if (
		!ancestor &&
		merged?.mergedHeads?.[key] !== git(root, ["rev-parse", branch]).out
	)
		throw new Error(
			`${branch} has commits that are not in ${parentBranch}. Merge or delete it, then run this again.`,
		);
	if (!existsSync(path)) {
		// A folder deleted by hand is still registered and would block the add.
		git(root, ["worktree", "remove", path]);
		const added = git(root, ["worktree", "add", path, branch]);
		if (!added.ok) throw new Error(`git worktree add failed: ${added.out}`);
	}
	const caughtUp = git(
		path,
		ancestor
			? ["merge", "--ff-only", parentBranch]
			: ["reset", "--keep", parentBranch],
	);
	if (!caughtUp.ok)
		throw new Error(`Could not fast-forward ${branch}: ${caughtUp.out}`);
}

function seedTaskWorktree(
	path: string,
	feature: Feature,
	task: PlanTask,
	root: string,
	parentBranch: string,
	workspaceRootCopies?: RuntimeState["workspaceRootCopies"],
): void {
	// The worktree has the committed trume/ files but no runtime state yet.
	mkdirSync(join(path, ".trume"), { recursive: true });
	const state: RuntimeState = {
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
			...(feature.layeredPlan && { layeredPlan: feature.layeredPlan }),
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
		...(workspaceRootCopies && { workspaceRootCopies }),
	};
	carryCharacterizationProofs(
		path,
		state,
		readState(stateFilePath(root)).characterized,
		root,
	);
	writeAtomic(stateFilePath(path), `${JSON.stringify(state)}\n`);
	startTask(path, {
		id: `${feature.id}-${task.id}`,
		reqs: task.reqs,
		files: task.files,
	});
	startFromHead(path);
	installMissingAgents(path);
}

function addWorkspaceWorktrees(
	path: string,
	repos: Repo[],
	branch: string,
	feature: Feature,
	task: PlanTask,
	root: string,
	merged: Locks[string] | undefined,
): void {
	const workspace = resolve(path);
	const reopening = existsSync(workspace);
	if (reopening) {
		const safe = copiedDirs.every((dir) =>
			workspaceDirectory(workspace, join(path, dir)),
		);
		const previous = safe ? readState(stateFilePath(path)) : undefined;
		const parent = previous?.parent;
		if (!parent || relative(parent.root, root) || parent.task !== task.id)
			throw new Error(`${path} is not a workspace for ${branch}.`);
		const digest = (file: string) =>
			existsSync(join(path, file)) ? hashFile(join(path, file)) : sha256("");
		const base = previous?.mergedWorktreeDocs?.[catalog] ?? digest(catalogBase);
		if (digest(catalog) !== base)
			throw new Error(
				`Save the unmerged edits to ${catalog} in ${path} and restore the workspace copy before restarting ${task.id}.`,
			);
		// The copy below replaces every other document the parent has too.
		const edited = readdirSync(join(root, "trume"), {
			recursive: true,
			encoding: "utf8",
		})
			.map((name) => `trume/${name.replaceAll("\\", "/")}`)
			.filter(
				(file) =>
					file !== catalog &&
					!isInstallAsset(file) &&
					lstatSync(join(path, file), { throwIfNoEntry: false })?.isFile() &&
					![
						previous?.mergedWorktreeDocs?.[file],
						previous?.workspaceRootCopies?.[file],
						hashFile(join(root, file)),
					].includes(hashFile(join(path, file))),
			);
		if (edited.length)
			throw new Error(
				`Move the unmerged edits to ${edited.join(", ")} in ${path} into the main checkout, then copy its version over the workspace copy before restarting ${task.id}.`,
			);
	} else {
		mkdirSync(path);
	}
	const added: { repo: Repo; hadBranch: boolean }[] = [];
	const config = readProjectConfig(root);
	const copied: Record<string, string> = {};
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
				reattachTaskWorktree(repo.dir, child, branch, base, merged, repo.key);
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
		if (reopening) {
			const previous = readState(stateFilePath(path));
			removeWorkspaceRootFiles(
				workspace,
				previous.workspaceRootCopies ?? {},
				previous.mergedWorktreeDocs,
			);
		}
		copyWorkspaceRootFiles(
			root,
			workspace,
			workspaceRootFiles(root, config, repos, task.files, true),
			copied,
		);
		rmSync(join(path, rootBase), { recursive: true, force: true });
		for (const file of Object.keys(copied)) {
			if (!workspaceRootInput(file, config, task.files)) continue;
			const base = join(path, rootBase, file);
			mkdirSync(dirname(base), { recursive: true });
			cpSync(join(path, file), base);
		}
		cpSync(join(root, "trume"), join(path, "trume"), {
			recursive: true,
			filter: (source) => {
				const file = relative(root, source).replaceAll("\\", "/");
				if (isInstallAsset(file) || Object.hasOwn(copied, file)) return false;
				// Prune and a restart tell an untouched copy from an edited one.
				if (lstatSync(source).isFile()) copied[file] = hashFile(source);
				return true;
			},
		});
		// The catalog the task started from, to merge its entries back.
		mkdirSync(join(path, ".trume"), { recursive: true });
		const plan = join(root, stagePath(feature, "plan"));
		if (existsSync(plan)) cpSync(plan, join(path, planBase));
		const catalogFile = join(root, catalog);
		if (existsSync(catalogFile)) cpSync(catalogFile, join(path, catalogBase));
		if (!reopening) setupTaskWorkspaceInstall(path, config);
		seedTaskWorktree(path, feature, task, root, "workspace", copied);
	} catch (error) {
		removeWorkspaceRootFiles(workspace, copied);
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

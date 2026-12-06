import {
	existsSync,
	lstatSync,
	readFileSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { removeTaskWorkspaceInstall } from "../install/project-install.ts";
import { git } from "./git.ts";
import { skillDir } from "./install-paths.ts";
import { agentFilePath, agentMarker, agentRoles } from "./models.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { projectRepos, type Repo } from "./repos.ts";
import {
	type Locks,
	readLocks,
	updateLocks,
	withWorkspaceWorktrees,
} from "./task-locks.ts";
import { checkWorkspaceRepoPaths, copiedDirs } from "./worktree.ts";
import { generatedExcludes } from "./worktree-merge.ts";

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

export function removeWorkspaceCopies(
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
function workspaceDirectory(root: string, target: string): boolean {
	// A trailing slash ("api/") would skip the check of "api" itself, and lstat
	// of "file/" throws ENOTDIR on POSIX.
	const path = resolve(target);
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

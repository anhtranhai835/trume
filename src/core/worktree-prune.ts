import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { removeTaskWorkspaceInstall } from "../install/project-install.ts";
import { git, gitOutput } from "./git.ts";
import { isInstallAsset, skillDir } from "./install-paths.ts";
import { stagePath } from "./layout.ts";
import { agentFilePath, agentMarker, agentRoles } from "./models.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { projectRepos, type Repo } from "./repos.ts";
import { readState, stateFilePath } from "./state.ts";
import {
	type Locks,
	readLocks,
	updateLocks,
	withWorkspaceWorktrees,
} from "./task-locks.ts";
import {
	catalog,
	checkWorkspaceRepoPaths,
	copiedDirs,
	generatedExcludes,
	workspaceDirectory,
} from "./worktree-paths.ts";

function removeEmptyDirectory(path: string): boolean {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry) return true;
	if (!entry.isDirectory()) return false;
	try {
		rmdirSync(path);
		return true;
	} catch (error) {
		// A folder that is not empty, or is in use, stays.
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function sameContent(a: string, b: string): boolean {
	try {
		return readFileSync(a).equals(readFileSync(b));
	} catch {
		return false;
	}
}

// Delete the task's copy of trume/, but keep each file the merge did not carry
// back to the main checkout. The plan and catalog are merged entry by entry;
// installed assets are regenerated.
function removeTaskDocs(path: string, root: string): void {
	let plan: string | undefined;
	try {
		const feature = readState(stateFilePath(path)).feature;
		plan = feature && stagePath(feature, "plan");
	} catch {
		// An unreadable state leaves the plan to the comparison below.
	}
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(path, dir), { withFileTypes: true })) {
			const file = posix.join(dir, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (
				file === catalog ||
				file === plan ||
				isInstallAsset(file) ||
				sameContent(join(path, file), join(root, file))
			)
				rmSync(join(path, file), { force: true });
		}
		removeEmptyDirectory(join(path, dir));
	};
	walk("trume");
}

// root: the main checkout the task merged into. With it, task-local files in
// trume/ that the merge did not carry back stay; without it, everything goes.
export function removeWorkspaceCopies(
	path: string,
	repos: Repo[],
	config: ProjectConfig,
	root?: string,
): boolean {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry?.isDirectory()) return !entry;
	if (workspaceDirectory(path, join(path, ".trume")))
		removeTaskWorkspaceInstall(path);
	for (const dir of copiedDirs) {
		const folder = join(path, dir);
		if (
			root &&
			dir === "trume" &&
			lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()
		)
			removeTaskDocs(path, root);
		else rmSync(folder, { recursive: true, force: true });
	}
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
function keptFiles(status: string, runtimeIgnore = "!! .trume/"): string[] {
	return status.split(/\r?\n/).filter((line) => {
		// An exclude pathspec does not hide the ignored .trume/ folder line.
		if (!line || line === runtimeIgnore) return false;
		if (!(line.startsWith("!! ") && line.endsWith("/"))) return true;
		const folder = line.slice(3, -1).split("/").pop() ?? "";
		return !rebuiltFolders.has(folder);
	});
}

// The branch the task merged into, as its worktree recorded it; undefined
// when the worktree or that branch is gone.
function receivingBranch(root: string, worktree: string): string | undefined {
	try {
		const branch = readState(stateFilePath(worktree)).parent?.branch;
		if (!branch) return undefined;
		const ref = `refs/heads/${branch}`;
		return git(root, ["show-ref", "--verify", "--quiet", ref]).ok
			? branch
			: undefined;
	} catch {
		return undefined;
	}
}

function workspaceReceivingBranches(workspace: string) {
	try {
		return readState(stateFilePath(workspace)).feature?.repos;
	} catch {
		// With unreadable task state, use Git's normal safe deletion target.
		return undefined;
	}
}

function branchMerged(root: string, branch: string, target: string): boolean {
	return git(root, [
		"merge-base",
		"--is-ancestor",
		`refs/heads/${branch}`,
		target,
	]).ok;
}

const unmergedBranch = (branch: string) =>
	`left branch ${branch}: it has commits that were not merged`;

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
	const recorded = workspaceReceivingBranches(workspace);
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
		const ref = `refs/heads/${lock.branch}`;
		const receiving = recorded?.[repo.key]?.branch;
		const exists = git(repo.dir, ["show-ref", "--verify", "--quiet", ref]).ok;
		const receivingRef = receiving ? `refs/heads/${receiving}` : undefined;
		const target =
			receivingRef &&
			git(repo.dir, ["show-ref", "--verify", "--quiet", receivingRef]).ok
				? receivingRef
				: undefined;
		if (exists) {
			const upstream =
				target ??
				gitOutput(repo.dir, [
					"rev-parse",
					"--verify",
					"--quiet",
					`${lock.branch}@{upstream}`,
				])
					?.toString()
					.trim();
			if (!branchMerged(repo.dir, lock.branch, upstream ?? "HEAD")) {
				left.push(`${repo.key}: ${unmergedBranch(lock.branch)}`);
				removed = false;
				continue;
			}
		}
		const worktree = git(repo.dir, ["worktree", "remove", "--force", path]);
		if (!worktree.ok && existsSync(path)) {
			left.push(`left ${path}: ${worktree.out}`);
			removed = false;
			continue;
		}
		// Let Git recheck ancestry at deletion, using a per-command upstream
		// for the recorded receiving branch even when HEAD is elsewhere.
		if (
			exists &&
			!git(repo.dir, [
				...(target
					? [
							"-c",
							`branch.${lock.branch}.remote=.`,
							"-c",
							`branch.${lock.branch}.merge=${target}`,
						]
					: []),
				"branch",
				"-d",
				lock.branch,
			]).ok
		) {
			left.push(`${repo.key}: ${unmergedBranch(lock.branch)}`);
			removed = false;
		}
	}
	if (!removed) return false;
	if (!removeWorkspaceCopies(workspace, repos, repoConfig, root))
		left.push(retained);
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
	return withWorkspaceWorktrees(root, () => pruneWorktrees(root, config, left));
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
		const prefix = gitOutput(root, ["rev-parse", "--show-prefix"])
			?.toString("utf8")
			.replace(/\r?\n$/, "");
		if (prefix === undefined) continue;
		const projectParts = prefix.split("/").filter(Boolean);
		const checkout = resolve(lock.worktree, ...projectParts.map(() => ".."));
		let receiving: string | undefined;
		if (existsSync(checkout)) {
			const current = git(checkout, ["symbolic-ref", "--short", "HEAD"]);
			const status = git(checkout, [
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--ignored=matching",
				"--",
				".",
				`:(exclude,literal)${prefix}.trume`,
				...generatedExcludes(lock.worktree).map((spec) =>
					spec.startsWith(":(exclude,glob)")
						? spec.replace(")", `)${prefix.replace(/[\\*?[\]]/g, "\\$&")}`)
						: spec.replace(":(exclude)", `:(exclude,literal)${prefix}`),
				),
			]);
			// ponytail: an ignored folder (node_modules/, dist/) is rebuilt output;
			// an ignored file (.env.local) may be the only copy, so it is kept.
			const kept = keptFiles(status.out, `!! ${prefix}.trume/`);
			if (
				!current.ok ||
				current.out !== lock.branch ||
				!status.ok ||
				kept.length
			) {
				left.push(`left ${lock.worktree}: it has changes that were not merged`);
				continue;
			}
			receiving = receivingBranch(root, lock.worktree);
		}
		// Not -d: it compares with the branch's upstream (or the checked-out
		// branch), not the branch the task merged into. Check before the checkout
		// is removed, so a commit added after the merge keeps both.
		if (
			receiving &&
			!branchMerged(root, lock.branch, `refs/heads/${receiving}`)
		) {
			left.push(unmergedBranch(lock.branch));
			continue;
		}
		const worktree = git(root, ["worktree", "remove", "--force", checkout]);
		if (!worktree.ok && existsSync(checkout)) continue;
		// A commit added after the merge makes -d refuse: keep the lock so the
		// branch stays tracked instead of being forgotten.
		const branch = git(root, ["branch", receiving ? "-D" : "-d", lock.branch]);
		if (
			!branch.ok &&
			git(root, [
				"show-ref",
				"--verify",
				"--quiet",
				`refs/heads/${lock.branch}`,
			]).ok
		) {
			left.push(unmergedBranch(lock.branch));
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

import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { removeTaskWorkspaceInstall } from "../install/project-install.ts";
import { git, gitOutput, unsavedRepos } from "./git.ts";
import { escapeGitGlob } from "./globs.ts";
import { sha256 } from "./hash.ts";
import { isInstallAsset, skillDir, skillDirs } from "./install-paths.ts";
import { agentFilePath, agentMarker, agentRoles } from "./models.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { projectRepos, type Repo } from "./repos.ts";
import { readState, stateFilePath, updateState } from "./state.ts";
import {
	type Locks,
	readLocks,
	updateLocks,
	withWorkspaceWorktrees,
} from "./task-locks.ts";
import {
	agentPaths,
	checkWorkspaceRepoPaths,
	copiedDirs,
	generatedExcludes,
	workspaceDirectory,
} from "./worktree-paths.ts";
import { removeWorkspaceRootFiles } from "./worktree-root.ts";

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

function sameContent(
	a: string,
	b: string,
	known: (string | undefined)[],
): boolean {
	try {
		const contents = readFileSync(a);
		return known.includes(sha256(contents)) || contents.equals(readFileSync(b));
	} catch {
		return false;
	}
}

// Delete the task's copy of trume/, but keep each file the merge did not carry
// back to the main checkout. The plan and catalog are merged entry by entry;
// installed assets are regenerated.
function removeTaskDocs(path: string, root: string): void {
	let state: ReturnType<typeof readState> | undefined;
	try {
		state = readState(stateFilePath(path));
	} catch {
		// With no saved version only an identical parent copy proves safety.
	}
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(path, dir), { withFileTypes: true })) {
			const file = posix.join(dir, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (
				isInstallAsset(file) ||
				sameContent(join(path, file), join(root, file), [
					state?.mergedWorktreeDocs?.[file],
					state?.workspaceRootCopies?.[file],
				])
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
	if (workspaceDirectory(path, join(path, ".trume"))) {
		let state: ReturnType<typeof readState> | undefined;
		try {
			state = readState(stateFilePath(path));
		} catch {
			// Unreadable state cannot establish which root files were copied.
		}
		if (state)
			removeWorkspaceRootFiles(
				path,
				state.workspaceRootCopies ?? {},
				state.mergedWorktreeDocs,
			);
		removeTaskWorkspaceInstall(path);
	}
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
				dirname(agentFilePath(cli, "reviewer")),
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

const hostFolders = new Set(
	[...agentPaths, ...skillDirs].map((path) => path.split("/")[0]),
);

// Status paths that block a prune. Rebuilt output folders and trume's own
// ignored install folders are skipped; every other ignored file or folder may
// be the only copy, so it counts.
function hasKeptFiles(status: Buffer, checkout: string, prefix = ""): boolean {
	// A project that ignores .claude/ lists the folder, not what trume put in it.
	const generated = (folder: string): boolean =>
		readdirSync(join(checkout, prefix, folder), { withFileTypes: true }).every(
			(entry) => {
				const rel = `${folder}/${entry.name}`;
				if (isInstallAsset(rel)) return true;
				if (entry.isDirectory()) return generated(rel);
				return (
					agentPaths.includes(rel) &&
					readFileSync(join(checkout, prefix, rel), "utf8").includes(
						agentMarker,
					)
				);
			},
		);
	return status
		.toString("utf8")
		.split("\0")
		.some((entry) => {
			if (!entry) return false;
			const path = entry.slice(3);
			if (!entry.startsWith("!! ") || !path.endsWith("/")) return true;
			const folderPath = path.slice(0, -1);
			// An exclude pathspec does not hide an ignored folder's own line.
			if (folderPath.startsWith(prefix)) {
				const rel = folderPath.slice(prefix.length);
				if (rel === ".trume" || isInstallAsset(rel)) return false;
				if (hostFolders.has(rel.split("/")[0] ?? "")) return !generated(rel);
			}
			return !rebuiltFolders.has(posix.basename(folderPath));
		});
}

function pruneStatus(
	checkout: string,
	paths: string[] = [],
): Buffer | undefined {
	return gitOutput(checkout, [
		"status",
		"--porcelain=v1",
		"-z",
		"--no-renames",
		"--untracked-files=all",
		"--ignored=matching",
		"--",
		...paths,
	]);
}

// The branch the task merged into, as its worktree recorded it.
function receivingBranch(worktree: string): string | undefined {
	try {
		return readState(stateFilePath(worktree)).parent?.branch;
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

function removeBranchWorktree(
	repoDir: string,
	branch: string,
	checkout: string,
	displayPath: string,
	receiving: string | undefined,
	left: string[],
	prefix = "",
): boolean {
	const ref = `refs/heads/${branch}`;
	const exists = git(repoDir, ["show-ref", "--verify", "--quiet", ref]).ok;
	const receivingRef = receiving ? `refs/heads/${receiving}` : undefined;
	const target =
		receivingRef &&
		git(repoDir, ["show-ref", "--verify", "--quiet", receivingRef]).ok
			? receivingRef
			: undefined;
	if (exists) {
		const upstream =
			target ??
			gitOutput(repoDir, [
				"rev-parse",
				"--verify",
				"--quiet",
				`${branch}@{upstream}`,
			])
				?.toString()
				.trim();
		if (!branchMerged(repoDir, branch, upstream ?? "HEAD")) {
			left.push(`${prefix}${unmergedBranch(branch)}`);
			return false;
		}
	}
	const worktree = git(repoDir, ["worktree", "remove", "--force", checkout]);
	if (!worktree.ok && existsSync(checkout)) {
		if (git(checkout, ["rev-parse", "--git-dir"]).ok) {
			left.push(`left ${displayPath}: ${worktree.out}`);
			return false;
		}
		// On Windows, a file that a program holds open stops the deletion after
		// Git has unregistered the worktree, so no later prune could finish it.
		// The caller checked that nothing in it needs keeping.
		try {
			rmSync(checkout, { recursive: true, force: true });
		} catch {
			left.push(
				`left ${displayPath}: a program has a file in it open. Close the program, then delete the folder.`,
			);
		}
	}
	// Let Git recheck ancestry at deletion, using a per-command upstream
	// for the recorded receiving branch even when HEAD is elsewhere.
	if (
		exists &&
		!git(repoDir, [
			...(target
				? [
						"-c",
						`branch.${branch}.remote=.`,
						"-c",
						`branch.${branch}.merge=${target}`,
					]
				: []),
			"branch",
			"-d",
			branch,
		]).ok &&
		git(repoDir, ["show-ref", "--verify", "--quiet", ref]).ok
	) {
		left.push(`${prefix}${unmergedBranch(branch)}`);
		return false;
	}
	return true;
}

function pruneWorkspace(
	root: string,
	lock: Locks[string],
	config: ProjectConfig,
	left: string[],
): boolean {
	const workspace = resolve(lock.worktree);
	const suffix = /^trume\/([^/\\]+)$/.exec(lock.branch)?.[1];
	if (!suffix) return false;
	const expected = resolve(dirname(root), `${basename(root)}.${suffix}`);
	// Windows sessions can disagree on the drive letter's case.
	if (
		relative(expected, workspace) &&
		relative(expected, workspace.replace(/\.(?:[2-9]|[1-9]\d+)$/, ""))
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
		if (!removeEmptyDirectory(path)) {
			const current = git(path, ["symbolic-ref", "--short", "HEAD"]);
			const status = pruneStatus(path);
			const kept =
				status &&
				(hasKeptFiles(status, path) || unsavedRepos(path, repo.dir).length > 0);
			if (!current.ok || current.out !== lock.branch || !status || kept) {
				if (kept && !left.includes(retained)) left.push(retained);
				removed = false;
				continue;
			}
		}
		if (
			!removeBranchWorktree(
				repo.dir,
				lock.branch,
				path,
				path,
				recorded?.[repo.key]?.branch,
				left,
				`${repo.key}: `,
			)
		) {
			removed = false;
		}
	}
	if (!removed) return false;
	if (!removeWorkspaceCopies(workspace, repos, repoConfig, root)) {
		left.push(retained);
		updateState(stateFilePath(root), (state) => {
			state.retainedWorkspaces = [
				...new Set([...(state.retainedWorkspaces ?? []), workspace]),
			];
		});
	}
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
		// Windows can empty a folder that is still open and leave it behind.
		if (!removeEmptyDirectory(checkout)) {
			const current = git(checkout, ["symbolic-ref", "--short", "HEAD"]);
			const status = pruneStatus(checkout, [
				".",
				`:(exclude,literal)${prefix}.trume`,
				...generatedExcludes(lock.worktree).map((spec) =>
					spec.startsWith(":(exclude,glob)")
						? spec.replace(")", `)${escapeGitGlob(prefix)}`)
						: spec.replace(":(exclude)", `:(exclude,literal)${prefix}`),
				),
			]);
			// ponytail: an ignored folder (node_modules/, dist/) is rebuilt output;
			// an ignored file (.env.local) may be the only copy, so it is kept.
			if (
				!current.ok ||
				current.out !== lock.branch ||
				!status ||
				hasKeptFiles(status, checkout, prefix) ||
				unsavedRepos(lock.worktree, root).length
			) {
				left.push(`left ${lock.worktree}: it has changes that were not merged`);
				continue;
			}
			receiving = receivingBranch(lock.worktree);
		}
		if (
			!removeBranchWorktree(
				root,
				lock.branch,
				checkout,
				lock.worktree,
				receiving,
				left,
			)
		)
			continue;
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

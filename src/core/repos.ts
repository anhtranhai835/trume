// A workspace (`repos:` in project.yaml) holds several child git repos, each
// with its own checks; a plain project is its own single repo. Paths trume
// shows and stores are workspace-relative, so a repo's files carry its folder.
import { join, posix } from "node:path";
import { git, gitOutput, isDefaultBranch } from "./git.ts";
import { sha256 } from "./hash.ts";
import { installPathspecs } from "./install-paths.ts";
import { featureKey } from "./layout.ts";
import {
	type ProjectConfig,
	type RepoConfig,
	readProjectConfig,
} from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import type { Feature } from "./state.ts";
import { readState, stateFilePath, updateState } from "./state.ts";

export type Repo = {
	key: string;
	dir: string;
	// "" for the project root, otherwise "frontend/".
	prefix: string;
	mainBranch?: string;
	commands: RepoConfig["commands"];
};

// "." for the root, otherwise a posix path without a trailing slash.
export function repoPath(path: string): string {
	return posix.normalize(path.replaceAll("\\", "/")).replace(/\/+$/, "");
}

export function projectRepos(root: string, config: ProjectConfig): Repo[] {
	if (!config.repos)
		return [
			{
				key: "default",
				dir: root,
				prefix: "",
				...(config.mainBranch && { mainBranch: config.mainBranch }),
				commands: config.commands,
			},
		];
	return Object.entries(config.repos).map(([key, repo]) => {
		const rel = repoPath(repo.path);
		return {
			key,
			dir: join(root, rel),
			prefix: rel === "." ? "" : `${rel}/`,
			...(repo.mainBranch && { mainBranch: repo.mainBranch }),
			commands: repo.commands,
		};
	});
}

export const repoPathKey = (path: string) =>
	process.platform === "win32" ? path.toLowerCase() : path;

export function repoOf(
	root: string,
	config: ProjectConfig,
	file: string,
): { repo: Repo | undefined; path: string } {
	const key = repoPathKey(file);
	let owner: Repo | undefined;
	for (const repo of projectRepos(root, config)) {
		if (
			key.startsWith(repoPathKey(repo.prefix)) &&
			(!owner || repo.prefix.length > owner.prefix.length)
		) {
			owner = repo;
		}
	}
	return { repo: owner, path: file.slice(owner?.prefix.length ?? 0) };
}

const text = (out: Buffer | undefined) => out?.toString("utf8").trim();

const statusArgs = [
	"status",
	"--porcelain",
	"--",
	".",
	":(exclude).trume",
	...installPathspecs,
];
const hasChanges = (repo: Repo) =>
	Boolean(text(gitOutput(repo.dir, statusArgs)));

const featureBranchName = (feature: Feature) => `feat/${featureKey(feature)}`;

function featureBranch(
	repo: Repo,
	feature: Feature,
	current: string | undefined,
	committed?: string,
): string | undefined {
	if (
		current !== undefined &&
		!isDefaultBranch(repo.dir, current, repo.mainBranch)
	)
		return current;
	const branch = featureBranchName(feature);
	// switch -c keeps uncommitted changes on the new branch for single mode.
	if (
		!git(repo.dir, ["switch", "-c", branch]).ok &&
		((committed &&
			!git(repo.dir, ["merge-base", "--is-ancestor", committed, branch]).ok) ||
			!git(repo.dir, ["switch", branch]).ok)
	)
		return undefined;
	return branch;
}

function auditRepoBranch(
	root: string,
	repo: Repo,
	feature: Feature,
	current: string,
	branch: string,
): void {
	appendTaskAudit(root, {
		action: "repo-branch",
		taskId: feature.id,
		reason: `${repo.key} moved from ${current} to ${branch}`,
		targets: [repo.prefix || "."],
	});
}

export function prepareTaskRepos(
	root: string,
	repos: Repo[],
	feature: Feature,
): NonNullable<Feature["repos"]> {
	// Check every checkout before switching any branch.
	const heads = repos.map((repo) => {
		const status = git(repo.dir, [
			"status",
			"--porcelain",
			"--untracked-files=normal",
			"--",
			".",
			":(exclude).trume",
			...installPathspecs,
		]);
		if (!status.ok)
			throw new Error(`${repo.key}: git status failed: ${status.out}`);
		if (status.out)
			throw new Error(`${repo.key} has uncommitted changes; commit first.`);
		const named = git(repo.dir, ["symbolic-ref", "--short", "HEAD"]);
		const current = named.ok ? named.out : undefined;
		const before = repoHead(repo);
		const original =
			current !== undefined
				? ["switch", current]
				: ["switch", "--detach", before];
		const expected = feature.repos?.[repo.key]?.branch;
		if (
			expected &&
			(current ?? "HEAD") !== expected &&
			expected !== "HEAD" &&
			!isDefaultBranch(repo.dir, expected, repo.mainBranch) &&
			(expected !== featureBranchName(feature) ||
				(current !== undefined &&
					!isDefaultBranch(repo.dir, current, repo.mainBranch)))
		)
			throw new Error(
				`${repo.key}: switch from ${current ?? "detached HEAD"} to the feature branch ${expected} first.`,
			);
		return { repo, current, before, original };
	});
	const recorded: NonNullable<Feature["repos"]> = {};
	const switched: typeof heads = [];
	try {
		for (const checkout of heads) {
			const { repo, current, before } = checkout;
			const branch = featureBranch(repo, feature, current);
			if (!branch)
				throw new Error(
					`${repo.key}: could not switch from ${current ?? "detached HEAD"} to the feature branch.`,
				);
			if (branch !== current) {
				switched.push(checkout);
				auditRepoBranch(
					root,
					repo,
					feature,
					current ?? "detached HEAD",
					branch,
				);
			}
			const head = git(repo.dir, ["rev-parse", "HEAD"]);
			if (!head.ok)
				throw new Error(`${repo.key}: could not read HEAD: ${head.out}`);
			const known = feature.repos?.[repo.key];
			recorded[repo.key] = {
				branch,
				lastCommit: head.out,
				...(known ? known.base && { base: known.base } : { base: before }),
			};
		}
		updateState(stateFilePath(root), (state) => {
			if (
				state.feature?.id !== feature.id ||
				state.feature.phase !== "implement"
			)
				throw new Error(`${feature.id} is no longer at the Implement step.`);
			state.feature.repos = { ...state.feature.repos, ...recorded };
		});
	} catch (error) {
		// Every checkout was clean, so switching back loses nothing; a retry
		// would otherwise find them on a branch the state never recorded.
		for (const { repo, original } of switched.reverse())
			git(repo.dir, original);
		throw error;
	}
	return recorded;
}

function repoHead(repo: Repo): string {
	const head = git(repo.dir, ["rev-parse", "--verify", "HEAD"]);
	if (!head.ok)
		throw new Error(`${repo.key}: could not read HEAD: ${head.out}`);
	return head.out;
}

// When a feature starts: workspace repos that already have uncommitted work,
// which would move onto the feature branch with the feature's first change.
export function dirtyRepos(root: string): string[] {
	const config = readProjectConfig(root);
	if (!config.repos) return [];
	return projectRepos(root, config)
		.filter(hasChanges)
		.map((repo) => repo.key);
}

// Stop in a workspace with a feature open: a repo the feature changes for
// the first time moves to `feat/<feature folder>` (from its main branch,
// keeping the changes); later stops track its last commit and report once
// when that commit is no longer in the history (reset, rebase, force-pull).
export function syncRepoBranches(root: string): string | undefined {
	const config = readProjectConfig(root);
	const { feature, parent } = readState(stateFilePath(root));
	if (
		!config.repos ||
		parent ||
		feature?.route !== "feature" ||
		feature.phase === "closed"
	)
		return undefined;
	const recorded = { ...feature.repos };
	const warnings: string[] = [];
	for (const repo of projectRepos(root, config)) {
		const known = recorded[repo.key];
		const changed = hasChanges(repo);
		const reportHistoryLoss = (head: string) => {
			if (
				!known?.lastCommit ||
				gitOutput(repo.dir, [
					"merge-base",
					"--is-ancestor",
					known.lastCommit,
					head,
				])
			)
				return false;
			warnings.push(
				`${repo.key}: commit ${known.lastCommit.slice(0, 7)} that ${feature.id} built on is no longer in ${known.branch}'s history (reset, rebase or force-pull). Check that no work was lost`,
			);
			return true;
		};
		// A watched repo still on its main branch (or detached HEAD) moves with
		// its first change or follows a branch switch before Stop.
		if (
			!known ||
			known.branch === "HEAD" ||
			isDefaultBranch(repo.dir, known.branch, repo.mainBranch)
		) {
			const head = text(gitOutput(repo.dir, ["rev-parse", "--verify", "HEAD"]));
			if (head === undefined) continue;
			const current = text(
				gitOutput(repo.dir, ["symbolic-ref", "--short", "HEAD"]),
			);
			let committed =
				known &&
				(current ?? "HEAD") === known.branch &&
				head !== known.lastCommit
					? head
					: undefined;
			if (
				committed &&
				known &&
				reportHistoryLoss(committed) &&
				gitOutput(repo.dir, [
					"merge-base",
					"--is-ancestor",
					head,
					known.lastCommit,
				])
			) {
				if (!changed) {
					// A pure rewind of an untouched repo ships no feature work.
					recorded[repo.key] = {
						...known,
						lastCommit: head,
						base: known.base === known.lastCommit ? head : known.base,
					};
					continue;
				}
				committed = undefined;
			}
			if (changed || committed) {
				const branch = featureBranch(repo, feature, current, committed);
				if (!branch) {
					const expected = featureBranchName(feature);
					warnings.push(
						`${repo.key}: could not switch to ${expected}; the changes stay on ${current ?? "detached HEAD"}`,
					);
					// Retry a clean commit on the next Stop until the switch succeeds.
					if (committed) continue;
					recorded[repo.key] = {
						branch: current ?? "HEAD",
						lastCommit: head,
						base: known?.base ?? head,
					};
					continue;
				}
				if (branch !== current)
					auditRepoBranch(
						root,
						repo,
						feature,
						current ?? "detached HEAD",
						branch,
					);
				const commit =
					branch !== current
						? (text(gitOutput(repo.dir, ["rev-parse", "HEAD"])) ?? head)
						: head;
				// Keep the baseline from before the branch switch. The feature
				// branch may already have commits that Delivery needs to see.
				const base = known?.base ?? head;
				recorded[repo.key] = { branch, lastCommit: commit, base };
				continue;
			}
			if (!known) {
				// Watch a clean repo from here: work committed before the next
				// Stop moves its branch past base, so Delivery still lists it.
				recorded[repo.key] = {
					branch: current ?? "HEAD",
					lastCommit: head,
					base: head,
				};
				continue;
			}
			if (
				current !== undefined &&
				!isDefaultBranch(repo.dir, current, repo.mainBranch)
			) {
				recorded[repo.key] = {
					branch: current,
					lastCommit: head,
					...(known.base && { base: known.base }),
				};
				continue;
			}
		}
		// The recorded branch, not the checkout: switching to main for a while
		// does not drop the feature's commits.
		const ref = known.branch === "HEAD" ? "HEAD" : `refs/heads/${known.branch}`;
		const head = text(gitOutput(repo.dir, ["rev-parse", ref])) ?? "";
		if (!head || head === known.lastCommit) continue;
		reportHistoryLoss(head);
		recorded[repo.key] = { ...known, lastCommit: head };
	}
	updateState(stateFilePath(root), (state) => {
		if (state.feature?.id !== feature.id) return;
		if (!warnings.length) delete state.repoWarned;
		const latest = { ...state.feature.repos };
		for (const [key, repo] of Object.entries(recorded)) {
			// A parallel task may have recorded or merged into this repo since
			// this Stop read the feature.
			if (JSON.stringify(latest[key]) === JSON.stringify(feature.repos?.[key]))
				latest[key] = repo;
		}
		state.feature.repos = latest;
	});
	return warnings.length ? `trume: ${warnings.join("; ")}.` : undefined;
}

// A repo that cannot switch gives the same warning at every Stop. It sends the
// agent back once; more would never end.
export function newRepoWarning(root: string, warning: string): boolean {
	const version = sha256(warning);
	return updateState(stateFilePath(root), (state) => {
		if (state.repoWarned === version) return false;
		state.repoWarned = version;
		return true;
	});
}

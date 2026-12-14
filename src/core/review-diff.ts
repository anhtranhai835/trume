import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { gitOutput } from "./git.ts";
import { installPathspecs } from "./install-paths.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { projectRepos, type Repo } from "./repos.ts";
import {
	type Feature,
	readState,
	stateFilePath,
	type TaskState,
	writeAtomic,
} from "./state.ts";
import { emptyTree } from "./task-changes.ts";
import {
	inGitCheckout,
	suiteFingerprint,
	testConfiguration,
} from "./test-runner.ts";
import { specReviewVersion } from "./user-turn.ts";
import { workspaceRootFiles } from "./worktree-root.ts";

export const reviewDiffFile = ".trume/review-diff.patch";

// The read-only reviewer cannot run git on Claude Code, so the diff it
// reviews (with deletions, and the new files to read in full) is written
// for it when the task enters REVIEW.

function baseRef(repo: Repo, task?: TaskState): string {
	return (
		task?.baseCommits?.[repo.key] ??
		(gitOutput(repo.dir, ["rev-parse", "--verify", "HEAD"])
			? "HEAD"
			: emptyTree)
	);
}

// Keep the history of parked paths through resume separate from subsequent
// edits, which can undo intervening work even on those same paths.
function reviewDiff(repo: Repo, task: TaskState | undefined, args: string[]) {
	const base = baseRef(repo, task);
	const parked = task?.parkedReview;
	const diff = (refs: string[], paths: string[]) =>
		gitOutput(repo.dir, [
			"diff",
			...refs,
			...args,
			...paths,
			":(exclude).trume",
			...installPathspecs,
		]);
	const later = diff([base], ["."]);
	if (!parked || !later) return later;
	const intervals = [...(parked.earlier ?? []), parked];
	const parts: Buffer[] = [];
	for (const [index, { commits, files }] of intervals.entries()) {
		const from = commits[repo.key];
		const to = intervals[index + 1]?.commits[repo.key] ?? base;
		if (!from || from === to) continue;
		const own = files
			.filter((file) => file.startsWith(repo.prefix))
			.map((file) => `:(literal)${file.slice(repo.prefix.length)}`);
		if (!own.length) continue;
		const part = diff([from, to], own);
		if (!part) return undefined;
		parts.push(part);
	}
	return Buffer.concat([...parts, later]);
}

// Returns why the diff is incomplete (Git failed or the diff outgrew the
// output limit): a task must not reach REVIEW on a partial diff.
export function writeReviewDiff(
	projectRoot: string,
	task?: TaskState,
): string | undefined {
	const diffs: string[] = [];
	const added: string[] = [];
	const failures: string[] = [];
	const config = readProjectConfig(projectRoot);
	const repos = projectRepos(projectRoot, config);
	if (config.repos) {
		// Root copies have hashes but no Git history. Review edits in full.
		const copies = readState(stateFilePath(projectRoot)).workspaceRootCopies;
		const inputs = workspaceRootFiles(projectRoot, config, repos, copies);
		for (const [file, hash] of Object.entries(inputs))
			if (copies?.[file] !== hash) added.push(file);
	}
	// Workspace repos prefix their paths with the repo folder.
	for (const repo of repos) {
		const base = baseRef(repo, task);
		const where = repo.prefix || ".";
		// Outside Git there is no diff to give; inside Git a failure is a gap.
		const inGit = Boolean(gitOutput(repo.dir, ["rev-parse", "--git-dir"]));
		const diff = reviewDiff(repo, task, [
			"--no-color",
			"--no-ext-diff",
			`--src-prefix=a/${repo.prefix}`,
			`--dst-prefix=b/${repo.prefix}`,
			"--",
		]);
		if (inGit && !diff) failures.push(`git diff ${base} failed in ${where}`);
		diffs.push(
			diff?.toString("utf8") ?? `(git diff ${base} failed in ${where})\n`,
		);
		const untracked = gitOutput(repo.dir, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			"--",
			".",
			":(exclude).trume",
			...installPathspecs,
		]);
		if (inGit && !untracked) failures.push(`git ls-files failed in ${where}`);
		for (const file of untracked?.toString("utf8").split("\0") ?? []) {
			if (file && !file.startsWith(".trume/"))
				added.push(`${repo.prefix}${file}`);
		}
	}
	const diff = diffs.join("\n");
	writeAtomic(
		join(projectRoot, reviewDiffFile),
		`${diff}\n# New files and workspace root edits (read them in full):\n${added.map((file) => `# ${file}`).join("\n") || "# (none)"}\n`,
	);
	return failures.length ? failures.join("; ") : undefined;
}

// The product code a task changed, without trume's own documents: the plan
// checklist and the review report change after a pass, the code must not.
// Undefined outside Git or when Git fails.
export function productSnapshot(
	projectRoot: string,
	task: TaskState,
	rootInputs?: Record<string, string>,
): string | undefined {
	const hash = createHash("sha256");
	const where = [
		"--",
		".",
		":(exclude).trume",
		":(exclude)trume",
		...installPathspecs,
	];
	const config = readProjectConfig(projectRoot);
	const repos = projectRepos(projectRoot, config);
	if (config.repos) {
		const inputs =
			rootInputs ??
			workspaceRootFiles(
				projectRoot,
				config,
				repos,
				readState(stateFilePath(projectRoot)).workspaceRootCopies,
			);
		hash.update(JSON.stringify(inputs));
	}
	for (const repo of repos) {
		const diff = reviewDiff(repo, task, [
			"--name-only",
			"--relative",
			"--no-ext-diff",
			"--no-renames",
			"-z",
			"--",
			":(exclude)trume",
		]);
		const untracked = gitOutput(repo.dir, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			...where,
		]);
		if (!diff || !untracked) return undefined;
		// A path can move from untracked to the diff when Git stages it.
		const names = new Set(
			`${diff.toString("utf8")}\0${untracked.toString("utf8")}`
				.split("\0")
				.map((name) => name.replace(/\/$/, "")),
		);
		names.delete("");
		const entries: [string, string | number][] = [];
		const files: string[] = [];
		try {
			for (const name of [...names].sort()) {
				const path = resolve(repo.dir, name);
				const entry = lstatSync(path, { throwIfNoEntry: false });
				if (entry?.isFile()) {
					entries.push([name, entry.mode & 0o100]);
					// Use absolute paths because Git may run from the checkout root.
					files.push(
						`"${path.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"\n`,
					);
				} else if (entry?.isSymbolicLink()) {
					entries.push([name, `link:${readlinkSync(path)}`]);
				} else if (entry?.isDirectory() && existsSync(join(path, ".git"))) {
					const head = gitOutput(path, ["rev-parse", "--verify", "HEAD"]);
					if (!head) return undefined;
					entries.push([name, `gitlink:${head.toString("utf8").trim()}`]);
				} else entries.push([name, "deleted"]);
			}
		} catch {
			return undefined;
		}
		const contents = files.length
			? gitOutput(
					repo.dir,
					["hash-object", "--stdin-paths", "--no-filters"],
					files.join(""),
				)
			: Buffer.alloc(0);
		if (!contents) return undefined;
		hash.update(JSON.stringify([repo.prefix, entries])).update(contents);
	}
	return hash.digest("hex");
}

// True when the checkout moved since the reviewer got its diff, or when a
// Git checkout gave no fingerprint to compare (nothing ties the pass to it).
export function reviewedCodeChanged(
	projectRoot: string,
	task: TaskState,
): boolean {
	const config = readProjectConfig(projectRoot);
	if (
		reviewContractChanged(
			projectRoot,
			readState(stateFilePath(projectRoot)).feature,
			task,
			config,
		)
	)
		return true;
	if (!task.reviewFingerprint) return inGitCheckout(projectRoot, config);
	return suiteFingerprint(projectRoot, config, true) !== task.reviewFingerprint;
}

export function reviewContractChanged(
	root: string,
	feature: Feature | undefined,
	task: TaskState,
	config: ProjectConfig,
): boolean {
	return (
		task.reviewContract !== undefined &&
		task.reviewContract !== reviewContract(root, feature, config)
	);
}

export function reviewContract(
	root: string,
	feature: Feature | undefined,
	config: ProjectConfig,
): string {
	const spec =
		feature?.route === "feature" ? specReviewVersion(root, feature) : "";
	return createHash("sha256")
		.update(JSON.stringify([spec, testConfiguration(config)]))
		.digest("hex");
}

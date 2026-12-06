import { createHash } from "node:crypto";
import { join } from "node:path";
import { gitOutput } from "./git.ts";
import { installPathspecs } from "./install-paths.ts";
import { readProjectConfig } from "./project.ts";
import { projectRepos, type Repo } from "./repos.ts";
import { type TaskState, writeAtomic } from "./state.ts";
import { emptyTree } from "./task-changes.ts";
import { inGitCheckout, suiteFingerprint } from "./test-runner.ts";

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

// Returns why the diff is incomplete (Git failed or the diff outgrew the
// output limit): a task must not reach REVIEW on a partial diff.
export function writeReviewDiff(
	projectRoot: string,
	task?: TaskState,
): string | undefined {
	const diffs: string[] = [];
	const added: string[] = [];
	const failures: string[] = [];
	// Workspace repos prefix their paths with the repo folder.
	for (const repo of projectRepos(
		projectRoot,
		readProjectConfig(projectRoot),
	)) {
		const base = baseRef(repo, task);
		const where = repo.prefix || ".";
		// Outside Git there is no diff to give; inside Git a failure is a gap.
		const inGit = Boolean(gitOutput(repo.dir, ["rev-parse", "--git-dir"]));
		const diff = gitOutput(repo.dir, [
			"diff",
			base,
			"--no-color",
			"--no-ext-diff",
			`--src-prefix=a/${repo.prefix}`,
			`--dst-prefix=b/${repo.prefix}`,
			"--",
			".",
			":(exclude).trume",
			...installPathspecs,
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
		`${diff}\n# New files, not in the diff above (read them in full):\n${added.map((file) => `# ${file}`).join("\n") || "# (none)"}\n`,
	);
	return failures.length ? failures.join("; ") : undefined;
}

// The product code a task changed, without trume's own documents: the plan
// checklist and the review report change after a pass, the code must not.
// Undefined outside Git or when Git fails.
export function productSnapshot(
	projectRoot: string,
	task: TaskState,
): string | undefined {
	const hash = createHash("sha256");
	const where = [
		"--",
		".",
		":(exclude).trume",
		":(exclude)trume",
		...installPathspecs,
	];
	for (const repo of projectRepos(
		projectRoot,
		readProjectConfig(projectRoot),
	)) {
		const diff = gitOutput(repo.dir, [
			"diff",
			baseRef(repo, task),
			"--no-color",
			"--no-ext-diff",
			...where,
		]);
		const untracked = gitOutput(repo.dir, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			...where,
		]);
		const added = untracked?.toString("utf8").split("\0").filter(Boolean);
		// New files are not in the diff: hash their content.
		const contents = added?.length
			? gitOutput(repo.dir, ["hash-object", "--", ...added])
			: Buffer.alloc(0);
		if (!diff || !untracked || !contents) return undefined;
		hash.update(diff).update(untracked).update(contents);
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
	if (!task.reviewFingerprint) return inGitCheckout(projectRoot, config);
	return suiteFingerprint(projectRoot, config, true) !== task.reviewFingerprint;
}

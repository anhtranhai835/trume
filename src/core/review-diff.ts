import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { gitOutput } from "./git.ts";
import { plannedFile } from "./globs.ts";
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
import { workspaceRootFiles, workspaceRootInput } from "./worktree-root.ts";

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
	const config = readProjectConfig(projectRoot);
	const repos = projectRepos(projectRoot, config);
	if (config.repos) {
		const copies =
			task?.baseRootFiles ??
			readState(stateFilePath(projectRoot)).workspaceRootCopies;
		if (copies) {
			// Root files have baseline hashes but no Git history for a patch.
			const files = workspaceRootFiles(projectRoot, config, repos, task?.files);
			for (const [file, hash] of Object.entries(files)) {
				if (!Object.hasOwn(copies, file)) added.push(file);
				else if (hash !== copies[file])
					diffs.push(`# Modified: ${file} (read in full)\n`);
			}
			for (const file of Object.keys(copies)) {
				if (
					!Object.hasOwn(files, file) &&
					workspaceRootInput(file, config, task?.files)
				)
					diffs.push(`# Deleted: ${file}\n`);
			}
		}
	}
	// Workspace repos prefix their paths with the repo folder.
	for (const repo of repos) {
		const base = baseRef(repo, task);
		const where = repo.prefix || ".";
		// Outside Git there is no diff to give; inside Git a failure is a gap.
		const inGit = Boolean(gitOutput(repo.dir, ["rev-parse", "--git-dir"]));
		const appendDiff = (ref: string, paths: string[]) => {
			const diff = gitOutput(repo.dir, [
				"diff",
				ref,
				"--no-color",
				"--no-ext-diff",
				`--src-prefix=a/${repo.prefix}`,
				`--dst-prefix=b/${repo.prefix}`,
				"--",
				...paths,
				":(exclude).trume",
				...installPathspecs,
			]);
			if (inGit && !diff) failures.push(`git diff ${ref} failed in ${where}`);
			diffs.push(
				diff?.toString("utf8") ?? `(git diff ${ref} failed in ${where})\n`,
			);
		};
		const resumed = task?.resumeCommits?.[repo.key];
		if (resumed && resumed !== base) {
			const committed = gitOutput(repo.dir, [
				"diff",
				"--name-only",
				"--relative",
				"--no-renames",
				"-z",
				base,
				resumed,
				"--",
				".",
			]);
			if (!committed) failures.push(`git diff ${base} failed in ${where}`);
			const files = [
				...(task?.files ?? []),
				...Object.keys(task?.testReqs ?? {}),
			];
			const owned = (committed?.toString().split("\0") ?? []).filter(
				(file) =>
					file &&
					(task?.parkedFiles?.includes(repo.prefix + file) ||
						plannedFile(repo.prefix + file, files)),
			);
			if (owned.length)
				appendDiff(
					base,
					owned.map((file) => `:(literal)${file}`),
				);
			appendDiff(resumed, [
				".",
				...owned.map((file) => `:(exclude,literal)${file}`),
			]);
		} else appendDiff(base, ["."]);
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
	const config = readProjectConfig(projectRoot);
	const repos = projectRepos(projectRoot, config);
	if (config.repos) {
		const files = workspaceRootFiles(
			projectRoot,
			config,
			repos,
			task.files,
			true,
		);
		hash.update(JSON.stringify(files));
	}
	for (const repo of repos) {
		const diff = gitOutput(repo.dir, [
			"diff",
			baseRef(repo, task),
			"--name-only",
			"--relative",
			"--no-ext-diff",
			"--no-renames",
			"-z",
			...where,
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
	product = task.reviewedProduct && productSnapshot(projectRoot, task),
): boolean {
	const config = readProjectConfig(projectRoot);
	if (config.repos && product !== task.reviewedProduct) return true;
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

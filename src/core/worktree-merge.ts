import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { carryCharacterizationProofs } from "./characterize.ts";
import { git, isDefaultBranch } from "./git.ts";
import { skillIgnores, vendorDir } from "./install-paths.ts";
import { stagePath, taskReview } from "./layout.ts";
import { copyTaskBlock, type PlanTask } from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { projectRepos, type Repo } from "./repos.ts";
import {
	type Feature,
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
	writeAtomic,
} from "./state.ts";
import {
	branchFor,
	readLocks,
	updateLocks,
	withWorkspaceWorktrees,
} from "./task-locks.ts";
import { featureTestReqs } from "./test-lock.ts";
import { agentPaths, catalog, catalogBase } from "./worktree-paths.ts";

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

// Stage everything but the runtime folder and the files trume regenerates in
// every worktree (agents, installed skills, vendor copy). `:(exclude).trume`
// exits 1 when .trume is gitignored, so it cannot tell a real add failure apart.
const unstaged = [
	".trume",
	vendorDir,
	...skillIgnores.map((path) => `:(glob)${path}**`),
	...agentPaths,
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
				if (lock?.merged && lock.branch === branch) return undefined;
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
				// Every report of the task: a resumed task numbers them past the
				// first attempts, and a failed one keeps its earlier reports.
				const first = taskReview(feature, `${feature.id}-${task.id}`, 1);
				const reportDir = dirname(first);
				const stem = basename(first, ".md");
				const isReport = (file: string) =>
					first.startsWith("trume/") &&
					file.startsWith(stem) &&
					/^(?:-\d+)?\.md$/.test(file.slice(stem.length));
				const source = join(projectRoot, reportDir);
				const reports = existsSync(source) ? readdirSync(source) : [];
				for (const name of reports.filter(isReport)) {
					const destination = join(parent.root, reportDir, name);
					mkdirSync(dirname(destination), { recursive: true });
					writeAtomic(destination, readFileSync(join(source, name)));
				}
				if (plan !== undefined) writeAtomic(parentPlan, plan);
				const catalogFailure = mergeCatalog(projectRoot, parent.root);
				if (catalogFailure) return catalogFailure;
				return markTaskMerged(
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
	if (
		isDefaultBranch(
			parent.root,
			parent.branch,
			readProjectConfig(parent.root).mainBranch,
		)
	) {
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
	return markTaskMerged(
		projectRoot,
		parent,
		feature,
		task,
		branch,
		parent.branch,
	);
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
		if (isDefaultBranch(repo.dir, base, repo.mainBranch))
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
): string | undefined {
	// The merge moved each workspace repo's feature branch: record its new
	// head, so the next Stop does not read the merge as someone else's work.
	const config = readProjectConfig(parent.root);
	const heads = config.repos
		? projectRepos(parent.root, config).flatMap((repo) => {
				const head = git(repo.dir, ["rev-parse", "HEAD"]);
				return head.ok ? [[repo.key, head.out] as const] : [];
			})
		: [];
	const child = readState(stateFilePath(projectRoot));
	const recorded = updateState(stateFilePath(parent.root), (main) => {
		if (
			main.feature?.id !== feature.id ||
			!main.feature.tasks?.some(({ id }) => id === task.id)
		)
			return false;
		carryCharacterizationProofs(parent.root, main, child.characterized);
		for (const [key, head] of heads) {
			const recorded = main.feature.repos?.[key];
			if (recorded && main.feature.repos)
				main.feature.repos[key] = { ...recorded, lastCommit: head };
		}
		const tasks = main.feature.tasks.map((planTask) =>
			planTask.id === task.id ? { ...planTask, done: true } : planTask,
		);
		const testReqs = featureTestReqs(main.feature, child.task);
		main.feature = {
			...main.feature,
			tasks,
			...(testReqs !== undefined && { testReqs }),
			phase: tasks.every((planTask) => planTask.done)
				? "evaluate"
				: main.feature.phase,
		};
		return true;
	});
	if (!recorded)
		return `the parent no longer tracks ${feature.id} task ${task.id}`;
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
	return undefined;
}

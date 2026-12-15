import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { carryCharacterizationProofs } from "./characterize.ts";
import { git, gitOutput, isDefaultBranch } from "./git.ts";
import { sha256 } from "./hash.ts";
import { skillIgnores, vendorDir } from "./install-paths.ts";
import { stagePath, taskReview } from "./layout.ts";
import { copyTaskBlock, type PlanTask, taskRevision } from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { projectRepos, type Repo } from "./repos.ts";
import { productSnapshot, reviewContractChanged } from "./review-diff.ts";
import {
	type Feature,
	invalidateTaskReview,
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
import { featureTestEvidence, recordTestPaths } from "./test-lock.ts";
import { testConfiguration } from "./test-runner.ts";
import { specReviewVersion } from "./user-turn.ts";
import {
	agentPaths,
	architecture,
	architectureBase,
	catalog,
	catalogBase,
	planBase,
} from "./worktree-paths.ts";
import {
	mergeWorkspaceRootFiles,
	workspaceMergeInputs,
	workspaceRootFiles,
	workspaceRootInput,
} from "./worktree-root.ts";

// Workspace tasks edit copies. For a conflicted Git merge use the index
// versions instead of the parent's file containing conflict markers.
function mergeCatalog(
	taskRoot: string,
	parentRoot: string,
	ours: string,
	index?: { base: string; parent: string },
): string | undefined {
	const read = (file: string) =>
		existsSync(file) ? readFileSync(file, "utf8") : "";
	const base = index?.base ?? read(join(taskRoot, catalogBase));
	if (!index && ours === base) return undefined;
	const target = join(parentRoot, catalog);
	const theirs = index?.parent ?? read(target);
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
	const prefix = gitOutput(dir, ["rev-parse", "--show-prefix"])
		?.toString("utf8")
		.replace(/\r?\n$/, "");
	if (
		prefix &&
		!gitOutput(dir, [
			"diff",
			"--cached",
			"--quiet",
			"--",
			":(top)",
			`:(exclude,top,literal)${prefix.slice(0, -1)}`,
		])
	)
		return {
			ok: false,
			out: "the Git index contains files outside the project",
		};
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
	sessionId?: string,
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
				const copies = state.workspaceRootCopies ?? {};
				const inputs = workspaceMergeInputs(
					projectRoot,
					config,
					projectRepos(projectRoot, config),
					copies,
					state.workspaceRootModes ? undefined : parent.root,
				);
				if (typeof inputs === "string") {
					invalidateTaskReview(projectRoot, `${feature.id}-${task.id}`, inputs);
					return inputs;
				}
				const stale = taskEvidenceProblem(
					projectRoot,
					parent.root,
					state,
					main,
					config,
					inputs,
				);
				if (stale) return stale;
				// Shared copies are evidence only. Never deliver install-generated edits.
				for (const file of Object.keys(inputs))
					if (!workspaceRootInput(file, config)) delete inputs[file];
				// The ticks and reasons were written in the task's copy of the plan;
				// without a place for them in the parent, cleanup would lose them.
				const planFile = stagePath(feature, "plan");
				const parentPlan = join(parent.root, planFile);
				const taskPlan = join(projectRoot, planFile);
				const read = (file: string) =>
					existsSync(file) ? readFileSync(file, "utf8") : undefined;
				const taskText = read(taskPlan) ?? "";
				const plan = copyTaskBlock(
					read(parentPlan) ?? "",
					taskText,
					task.id,
					read(join(projectRoot, planBase)) ?? "",
				);
				// copyTaskBlock(x, x) only asks whether the task copy has the block.
				if (
					plan === undefined &&
					copyTaskBlock(taskText, taskText, task.id) !== undefined
				)
					return `merge conflict: ${planFile}. Restore or reconcile ${task.id} with the main checkout and repeat verification and review.`;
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
				const taskCatalog = read(join(projectRoot, catalog)) ?? "";
				const parentArchitecture = join(parent.root, architecture);
				const taskArchitecture = read(join(projectRoot, architecture));
				const base = read(join(projectRoot, architectureBase));
				// Undefined unless the task changed the architecture document.
				const update = taskArchitecture !== base ? taskArchitecture : undefined;
				const mergedHeads: Record<string, string> = {};
				const failure = mergeWorkspaceRepos(
					projectRoot,
					parent.root,
					config,
					feature,
					task,
					branch,
					mergedHeads,
					copies,
					inputs,
					(mergedCopies) => {
						const names = reports.filter(isReport);
						const originals = new Map<string, Buffer | undefined>();
						for (const file of [
							...names.map((name) => join(parent.root, reportDir, name)),
							parentPlan,
							join(parent.root, catalog),
							...(update !== undefined ? [parentArchitecture] : []),
						]) {
							const entry = lstatSync(file, { throwIfNoEntry: false });
							// A folder in the way fails the write below; leave it alone.
							if (entry && !entry.isFile()) continue;
							originals.set(file, entry ? readFileSync(file) : undefined);
						}
						const parentText = originals.get(parentArchitecture)?.toString();
						if (
							update !== undefined &&
							(!originals.has(parentArchitecture) || parentText !== base)
						)
							return `merge conflict: ${architecture}`;
						let complete = false;
						try {
							for (const name of names) {
								const destination = join(parent.root, reportDir, name);
								mkdirSync(dirname(destination), { recursive: true });
								writeAtomic(destination, readFileSync(join(source, name)));
							}
							if (plan !== undefined) writeAtomic(parentPlan, plan);
							if (update !== undefined) writeAtomic(parentArchitecture, update);
							const catalogFailure = mergeCatalog(
								projectRoot,
								parent.root,
								taskCatalog,
							);
							if (catalogFailure) return catalogFailure;
							const failure = markTaskMerged(
								projectRoot,
								parent,
								feature,
								task,
								sessionId,
								{
									...mergedCopies,
									[planFile]: sha256(taskText),
									[catalog]: sha256(taskCatalog),
									...(update !== undefined && {
										[architecture]: sha256(update),
									}),
								},
								copies,
							);
							complete = !failure;
							return failure;
						} finally {
							if (!complete) {
								for (const [file, original] of originals) {
									if (original === undefined) rmSync(file, { force: true });
									else writeAtomic(file, original);
								}
							}
						}
					},
				);
				if (failure) return failure;
				publishMerged(
					parent.root,
					feature,
					task,
					branch,
					"the workspace feature branches",
					mergedHeads,
				);
				return undefined;
			});
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}
	try {
		// One merge at a time: a parallel task's failure must not abort ours.
		return withWorkspaceWorktrees(parent.root, () =>
			mergeIntoParent(
				projectRoot,
				state,
				parent,
				feature,
				task,
				branch,
				sessionId,
			),
		);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function taskEvidenceProblem(
	root: string,
	parent: string,
	state: RuntimeState,
	feature: Feature,
	config: ProjectConfig,
	inputs?: Record<string, string>,
): string | undefined {
	if (
		state.feature &&
		specReviewVersion(root, state.feature) !==
			specReviewVersion(parent, feature)
	)
		return "the parent spec or its supporting documents changed; refresh the task and repeat verification and review";
	const parentConfig = readProjectConfig(parent);
	if (testConfiguration(config) !== testConfiguration(parentConfig))
		return "the parent test command or test scope changed; refresh the task and repeat verification and review";
	if (config.repos && state.workspaceRootCopies) {
		const copies = state.workspaceRootCopies;
		const mainInputs = workspaceRootFiles(
			parent,
			parentConfig,
			projectRepos(parent, parentConfig),
			copies,
		);
		for (const file of new Set([
			...Object.keys(copies),
			...Object.keys(mainInputs),
		])) {
			// Only verified installation output can differ from a shared copy.
			if (!workspaceRootInput(file, config) && inputs?.[file] !== copies[file])
				continue;
			if (
				copies[file] !== mainInputs[file] &&
				// A task copy that already matches the parent is reconciled.
				(inputs === undefined || inputs[file] !== mainInputs[file])
			)
				return `the workspace root test inputs differ from the parent: ${file}; refresh the task and repeat verification and review`;
			if (inputs && !Object.hasOwn(inputs, file))
				return `Cannot merge a deleted or renamed workspace root input: ${file}. Restore it before merging.`;
		}
	}
	const task = state.task;
	if (task && reviewContractChanged(root, state.feature, task, config))
		return "the spec or test command changed after verification; repeat verification and review";
	if (
		task?.reviewedProduct &&
		productSnapshot(root, task, inputs) !== task.reviewedProduct
	)
		return "the task code changed after review; repeat verification and review";
}

function commitTask(
	projectRoot: string,
	feature: Feature,
	task: PlanTask,
	branch: string,
): string | undefined {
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
}

function mergeIntoParent(
	projectRoot: string,
	state: RuntimeState,
	parent: NonNullable<RuntimeState["parent"]>,
	feature: Feature,
	task: PlanTask,
	branch: string,
	sessionId: string | undefined,
): string | undefined {
	const lock = readLocks(parent.root)[task.id];
	if (lock?.merged && lock.branch === branch) return undefined;
	// A closed feature drops its locks; a late worktree must not finish a
	// task of the same id in the next feature.
	const main = readState(stateFilePath(parent.root)).feature;
	if (lock?.branch !== branch || lock.merged || main?.id !== feature.id)
		return `${task.id} no longer has an active lock for ${feature.id}`;
	const stale = taskEvidenceProblem(
		projectRoot,
		parent.root,
		state,
		main,
		readProjectConfig(projectRoot),
	);
	if (stale) return stale;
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
	const commitFailure = commitTask(projectRoot, feature, task, branch);
	if (commitFailure) return commitFailure;
	const head = git(projectRoot, ["rev-parse", "HEAD"]).out;
	if (
		head !== state.task?.baseCommits?.default &&
		alreadyIntegrated(parent.root, parent.branch, head)
	)
		return "the task branch was integrated outside trume; review the integration before completing the task";
	const before = git(parent.root, ["rev-parse", "HEAD"]);
	if (!before.ok) return `could not read parent HEAD: ${before.out}`;
	const merge = git(parent.root, [
		"merge",
		"--no-ff",
		"--no-edit",
		"--no-overwrite-ignore",
		"-m",
		`Merge ${task.id} (${feature.id}) into ${parent.branch}`,
		head,
	]);
	if (!merge.ok) {
		if (!git(parent.root, mergeHead).ok)
			return mergeFailure(parent.root, merge.out);
		try {
			const failure = mergeTaskDocs(
				projectRoot,
				parent.root,
				stagePath(feature, "plan"),
				task.id,
				merge.out,
			);
			if (failure) return failure;
		} finally {
			if (git(parent.root, mergeHead).ok)
				git(parent.root, ["merge", "--abort"]);
		}
	}
	const merged = git(parent.root, ["rev-parse", "HEAD"]).out;
	try {
		const failure = markTaskMerged(
			projectRoot,
			parent,
			feature,
			task,
			sessionId,
		);
		if (failure) throw new Error(failure);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		if (merged === before.out) return reason;
		if (
			git(parent.root, ["symbolic-ref", "--short", "HEAD"]).out !==
				parent.branch ||
			git(parent.root, ["rev-parse", "HEAD"]).out !== merged
		)
			return `${reason}\ncould not undo the merge because the branch or HEAD changed`;
		const undo = git(parent.root, ["reset", "--merge", before.out]);
		if (!undo.ok) return `${reason}\ncould not undo the merge: ${undo.out}`;
		return reason;
	}
	publishMerged(parent.root, feature, task, branch, parent.branch, {
		default: head,
	});
	return undefined;
}

function mergeTaskDocs(
	taskRoot: string,
	root: string,
	plan: string,
	id: string,
	output: string,
): string | undefined {
	const prefix = gitOutput(root, ["rev-parse", "--show-prefix"])
		?.toString()
		.replace(/\r?\n$/, "");
	const conflicts = gitOutput(root, [
		"diff",
		"--name-only",
		"--diff-filter=U",
		"-z",
	])
		?.toString()
		.split("\0")
		.filter(Boolean);
	if (
		prefix === undefined ||
		!conflicts?.length ||
		conflicts.some(
			(file) => file !== prefix + catalog && file !== prefix + plan,
		)
	)
		return mergeFailure(root, output);
	for (const file of conflicts) {
		const stage = (n: number) =>
			gitOutput(root, ["show", `:${n}:${file}`])?.toString();
		const parent = stage(2);
		const child = stage(3);
		if (parent === undefined || child === undefined)
			return mergeFailure(root, output);
		if (file === prefix + catalog) {
			const failure = mergeCatalog(taskRoot, root, child, {
				base: stage(1) ?? "",
				parent,
			});
			if (failure) return failure;
		} else {
			const merged = copyTaskBlock(parent, child, id, stage(1) ?? "");
			if (merged === undefined)
				return `merge conflict: ${plan}. Reconcile the plan with the main checkout and repeat verification and review.`;
			writeAtomic(join(root, plan), merged);
		}
	}
	const paths = conflicts.map((file) => file.slice(prefix.length));
	const added = git(root, ["add", "--", ...paths]);
	if (!added.ok) return `git add failed: ${added.out}`;
	const commit = git(root, ["commit", "--quiet", "--no-edit"]);
	if (!commit.ok) return `git commit failed: ${commit.out}`;
}

function alreadyIntegrated(
	root: string,
	branch: string,
	taskHead: string,
): boolean {
	return git(root, ["merge-base", "--is-ancestor", taskHead, branch]).ok;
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
	mergedHeads: Record<string, string>,
	copies: Record<string, string>,
	inputs: Record<string, string>,
	recordMerge: (merged: Record<string, string>) => string | undefined,
): string | undefined {
	const targets: {
		repo: Repo;
		base: string;
		head: string;
		taskHead: string;
	}[] = [];
	for (const repo of projectRepos(root, config)) {
		const child = join(path, repo.prefix);
		const recorded = feature.repos?.[repo.key];
		if (!recorded) return `${repo.key}: no feature branch was recorded`;
		const commitFailure = commitTask(child, feature, task, branch);
		if (commitFailure) return `${repo.key}: ${commitFailure}`;
		const childHead = git(child, ["rev-parse", "HEAD"]);
		if (!childHead.ok)
			return `${repo.key}: could not read task HEAD: ${childHead.out}`;
		mergedHeads[repo.key] = childHead.out;
		if (childHead.out === recorded.lastCommit) continue;

		const base = recorded.branch;
		if (alreadyIntegrated(repo.dir, base, childHead.out))
			return `${repo.key}: the task branch was integrated outside trume; review the integration before completing the task`;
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
		targets.push({ repo, base, head: head.out, taskHead: childHead.out });
	}

	const stillOn = (
		{ repo, base, head }: (typeof targets)[number],
		expected = head,
	) =>
		git(repo.dir, ["symbolic-ref", "--quiet", "HEAD"]).out ===
			`refs/heads/${base}` &&
		git(repo.dir, ["rev-parse", "HEAD"]).out === expected;
	const started: ((typeof targets)[number] & { committed?: string })[] = [];
	try {
		for (const target of targets) {
			const { repo } = target;
			if (!stillOn(target))
				throw new Error(
					`${repo.key}: the parent branch or HEAD changed after merge preflight`,
				);
			const merge = git(repo.dir, [
				"merge",
				"--no-ff",
				"--no-commit",
				"--no-overwrite-ignore",
				target.taskHead,
			]);
			// An already merged branch succeeds without leaving a MERGE_HEAD.
			if (git(repo.dir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]).ok)
				started.push(target);
			if (!merge.ok)
				throw new Error(`${repo.key}: ${mergeFailure(repo.dir, merge.out)}`);
		}
		for (const target of started) {
			const { repo, base } = target;
			if (!stillOn(target))
				throw new Error(
					`${repo.key}: the parent branch or HEAD changed before the merge commit`,
				);
			const commit = git(repo.dir, [
				"commit",
				"--quiet",
				"-m",
				`Merge ${task.id} (${feature.id}) into ${base}`,
			]);
			if (!commit.ok)
				throw new Error(`${repo.key}: git commit failed: ${commit.out}`);
			target.committed = git(repo.dir, ["rev-parse", "HEAD"]).out;
		}
		const failure = mergeWorkspaceRootFiles(
			root,
			path,
			copies,
			inputs,
			recordMerge,
		);
		if (failure) throw new Error(failure);
	} catch (error) {
		const failures = [error instanceof Error ? error.message : String(error)];
		for (const target of started.reverse()) {
			const { repo, head, committed } = target;
			if (!stillOn(target, committed)) {
				failures.push(
					`${repo.key}: could not undo the merge because the branch or HEAD changed`,
				);
				continue;
			}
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
	sessionId?: string,
	mergedWorktreeDocs?: RuntimeState["mergedWorktreeDocs"],
	copies?: RuntimeState["workspaceRootCopies"],
): string | undefined {
	// The merge moved each workspace repo's feature branch: record its new
	// head, so the next Stop does not read the merge as someone else's work.
	const config = readProjectConfig(parent.root);
	const repos = config.repos ? projectRepos(parent.root, config) : [];
	const child = updateState(stateFilePath(projectRoot), (child) => {
		if (child.feature) {
			child.feature.tasks = child.feature.tasks?.map((entry) =>
				entry.id === task.id ? { ...entry, done: true } : entry,
			);
			child.feature.lastSession = sessionId;
		}
		child.mergedWorktreeDocs = mergedWorktreeDocs;
		if (copies && !child.workspaceRootModes) {
			child.workspaceRootCopies = copies;
			child.workspaceRootModes = true;
		}
		return child;
	});
	const recorded = updateState(stateFilePath(parent.root), (main) => {
		if (
			main.feature?.id !== feature.id ||
			!main.feature.tasks?.some(({ id }) => id === task.id)
		)
			return false;
		carryCharacterizationProofs(
			parent.root,
			main,
			child.characterized,
			projectRoot,
		);
		for (const repo of repos) {
			const recorded = main.feature.repos?.[repo.key];
			if (!recorded) continue;
			const head = git(repo.dir, [
				"rev-parse",
				"--verify",
				`refs/heads/${recorded.branch}`,
			]);
			if (head.ok) recorded.lastCommit = head.out;
		}
		const completed = child.feature?.tasks?.find(({ id }) => id === task.id);
		const tasks = main.feature.tasks.map((planTask) =>
			planTask.id === task.id
				? { ...planTask, ...taskRevision(completed ?? task), done: true }
				: planTask,
		);
		main.feature = {
			...main.feature,
			tasks,
			...featureTestEvidence(parent.root, main.feature, child.task),
			phase: tasks.every((planTask) => planTask.done)
				? "evaluate"
				: main.feature.phase,
		};
		if (child.task?.phase === "done")
			recordTestPaths(main.feature, Object.keys(child.task.lockedTests));
		return true;
	});
	if (!recorded)
		return `the parent no longer tracks ${feature.id} task ${task.id}`;
}

function publishMerged(
	root: string,
	feature: Feature,
	task: PlanTask,
	branch: string,
	target: string,
	mergedHeads: Record<string, string>,
): void {
	updateLocks(root, (locks) => {
		const lock = locks[task.id];
		if (lock) locks[task.id] = { ...lock, merged: true, mergedHeads };
	});
	appendTaskAudit(root, {
		action: "worktree-merge",
		taskId: `${feature.id}-${task.id}`,
		reason: `merged ${branch} into ${target}`,
		targets: [branch],
	});
}

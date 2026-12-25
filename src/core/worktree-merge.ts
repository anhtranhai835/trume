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
import { installDigest } from "../install/install-assets.ts";
import { taskInstallFiles } from "../install/project-install.ts";
import { carryCharacterizationProofs } from "./characterize.ts";
import { readDoc } from "./feature-documents.ts";
import { feedbackFile, withFeedback } from "./feedback.ts";
import { git, gitOutput, isDefaultBranch, unsavedRepos } from "./git.ts";
import { sha256 } from "./hash.ts";
import { isInstallAsset, skillIgnores, vendorDir } from "./install-paths.ts";
import { stagePath, taskEscalation, taskReview } from "./layout.ts";
import { agentMarker } from "./models.ts";
import {
	copyTaskBlock,
	finishedScope,
	type PlanTask,
	planTestCases,
	taskRevision,
	testCaseChange,
} from "./plan.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit } from "./raw-log.ts";
import { projectRepos, type Repo } from "./repos.ts";
import { productSnapshot, reviewContractChanged } from "./review-diff.ts";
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
import { featureTestReqs, hashFile } from "./test-lock.ts";
import { testConfiguration } from "./test-runner.ts";
import { sameSpecDocuments } from "./user-turn.ts";
import {
	agentPaths,
	catalog,
	catalogBase,
	planBase,
	rootBase,
} from "./worktree-paths.ts";
import {
	mergeWorkspaceRootFiles,
	rootFileHash,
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
	// An agent file without the marker is the user's own, so it is merged.
	const generated = agentPaths.filter((path) => {
		const file = join(dir, path);
		return (
			!existsSync(file) || readFileSync(file, "utf8").includes(agentMarker)
		);
	});
	// While a merge is open, the merged branch has the newer generated files.
	const from = git(dir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]).ok
		? "MERGE_HEAD"
		: "HEAD";
	return added.ok
		? git(dir, ["reset", "-q", from, "--", ...unstaged, ...generated])
		: added;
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
				const inputs = workspaceRootFiles(
					projectRoot,
					config,
					projectRepos(projectRoot, config),
					task.files,
				);
				const upgraded: Record<string, string> = {};
				const stale = taskEvidenceProblem(
					projectRoot,
					parent.root,
					state,
					main,
					config,
					{ inputs, upgraded },
				);
				const unsupported =
					stale ??
					sharedEdit(projectRoot, state, config) ??
					undeliveredDocument(projectRoot, parent.root, state, config);
				if (unsupported) return unsupported;
				// The ticks and reasons were written in the task's copy of the plan;
				// without a place for them in the parent, cleanup would lose them.
				const planFile = stagePath(feature, "plan");
				const parentPlan = join(parent.root, planFile);
				const taskPlan = join(projectRoot, planFile);
				const read = (file: string) =>
					existsSync(file) ? readFileSync(file, "utf8") : "";
				const taskText = read(taskPlan);
				const basePlan = join(projectRoot, planBase);
				const plan = copyTaskBlock(
					read(parentPlan),
					taskText,
					task.id,
					existsSync(basePlan) ? read(basePlan) : undefined,
				);
				// copyTaskBlock(x, x) only asks whether the task copy has the block.
				if (
					plan === undefined &&
					copyTaskBlock(taskText, taskText, task.id) !== undefined
				)
					return `merge conflict: ${task.id} is missing from ${planFile} in the main checkout, or both copies changed; reconcile them so the task's checklist is not lost`;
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
				const taskCatalog = read(join(projectRoot, catalog));
				const mergedHeads: Record<string, string> = {};
				const failure = mergeWorkspaceRepos(
					projectRoot,
					parent.root,
					config,
					feature,
					task,
					branch,
					mergedHeads,
					{ ...state.workspaceRootCopies, ...upgraded },
					inputs,
					(mergedCopies) =>
						keepOnFailure(
							[
								...reports
									.filter(isReport)
									.map((name) => join(parent.root, reportDir, name)),
								parentPlan,
								join(parent.root, catalog),
								join(parent.root, feedbackFile),
							],
							() => {
								for (const name of reports.filter(isReport)) {
									const destination = join(parent.root, reportDir, name);
									mkdirSync(dirname(destination), { recursive: true });
									writeAtomic(destination, readFileSync(join(source, name)));
								}
								if (plan !== undefined) writeAtomic(parentPlan, plan);
								const catalogFailure = mergeCatalog(
									projectRoot,
									parent.root,
									taskCatalog,
								);
								if (catalogFailure) return catalogFailure;
								const feedback = read(join(projectRoot, feedbackFile));
								const parentFeedback = join(parent.root, feedbackFile);
								if (feedback)
									writeAtomic(
										parentFeedback,
										withFeedback(read(parentFeedback), feedback),
									);
								return markTaskMerged(
									projectRoot,
									parent,
									feature,
									task,
									sessionId,
									{
										...upgraded,
										...mergedCopies,
										[planFile]: sha256(taskText),
										[catalog]: sha256(taskCatalog),
										...(feedback && { [feedbackFile]: sha256(feedback) }),
									},
								);
							},
						),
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

// Restore the files when the merge is not recorded.
function keepOnFailure(
	files: string[],
	run: () => string | undefined,
): string | undefined {
	// A folder in the way fails the write in run; leave it alone.
	const originals = files.flatMap((file) => {
		const entry = lstatSync(file, { throwIfNoEntry: false });
		if (entry && !entry.isFile()) return [];
		return [{ file, contents: entry && readFileSync(file) }];
	});
	let complete = false;
	try {
		const failure = run();
		complete = !failure;
		return failure;
	} finally {
		if (!complete)
			for (const { file, contents } of originals) {
				if (contents) writeAtomic(file, contents);
				else rmSync(file, { force: true });
			}
	}
}

// Shared root files outside the task's Files are not delivered, so an edit to
// one would be lost. Workspace setup changes some of them itself.
function sharedEdit(
	workspace: string,
	state: RuntimeState,
	config: ProjectConfig,
): string | undefined {
	const installed = taskInstallFiles(workspace);
	const edited = Object.entries(state.workspaceRootCopies ?? {}).find(
		([file, hash]) => {
			if (
				file.startsWith("trume/") ||
				workspaceRootInput(file, config, state.task?.files)
			)
				return false;
			const path = join(workspace, file);
			if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return true;
			return (
				![rootFileHash(path), hashFile(path)].includes(hash) &&
				installDigest(readFileSync(path)) !== installed?.[file]
			);
		},
	);
	return (
		edited &&
		`the task changed the shared root file ${edited[0]}, which it does not deliver. Restore it and make the change in a later task that lists it in Files; if a command generates it, add it to .gitignore`
	);
}

// The merge carries back the plan, the catalog, feedback, review reports and
// the documents in Files. An edit to any other document would be left behind.
function undeliveredDocument(
	workspace: string,
	root: string,
	{ feature, parent, workspaceRootCopies: copies, task }: RuntimeState,
	config: ProjectConfig,
): string | undefined {
	if (!feature || !parent || !copies) return undefined;
	const records = `${stagePath(feature, "implement")}/`;
	const own = [
		stagePath(feature, "plan"),
		catalog,
		feedbackFile,
		taskEscalation(feature, `${feature.id}-${parent.task}`),
	];
	const edited = readdirSync(join(workspace, "trume"), {
		recursive: true,
		encoding: "utf8",
	})
		.map((name) => `trume/${name.replaceAll("\\", "/")}`)
		.find((file) => {
			const path = join(workspace, file);
			if (
				!/\.(?:md|ya?ml)$/.test(file) ||
				own.includes(file) ||
				// A new file next to the review reports is a local note.
				(file.startsWith(records) && !Object.hasOwn(copies, file)) ||
				isInstallAsset(file) ||
				workspaceRootInput(file, config, task?.files) ||
				!lstatSync(path).isFile()
			)
				return false;
			const main = join(root, file);
			return ![copies[file], existsSync(main) && hashFile(main)].includes(
				hashFile(path),
			);
		});
	return (
		edited &&
		`the task changed ${edited}, which a workspace task does not deliver. Make the change in ${join(root, edited)} and copy that file here, or restore this copy`
	);
}

function currentAssignment(parent: Feature, child: Feature | undefined) {
	return (
		parent.phase === "implement" &&
		parent.legacyVersion === child?.legacyVersion &&
		JSON.stringify([...(parent.migrationUnits ?? [])].sort()) ===
			JSON.stringify([...(child?.migrationUnits ?? [])].sort())
	);
}

function taskEvidenceProblem(
	root: string,
	parent: string,
	state: RuntimeState,
	feature: Feature,
	config: ProjectConfig,
	workspace?: {
		inputs: Record<string, string>;
		upgraded: Record<string, string>;
	},
): string | undefined {
	if (!currentAssignment(feature, state.feature))
		return "the parent plan or migration assignment changed; restart the task after planning";
	const approved = state.feature?.tasks?.find(
		({ id }) => id === state.parent?.task,
	);
	if (approved?.testCaseVersion && state.feature) {
		const local = readDoc(root, state.feature, "plan");
		const main = readDoc(parent, feature, "plan");
		const change =
			testCaseChange(approved, planTestCases(local)) ??
			testCaseChange(approved, planTestCases(main));
		if (change) return change;
	}
	if (state.feature && !sameSpecDocuments(root, state.feature, parent, feature))
		return "the parent spec or its supporting documents changed; refresh the task and repeat verification and review";
	const parentConfig = readProjectConfig(parent);
	if (parentConfig.execution !== "multi" || config.execution !== "multi")
		return "task worktrees require execution: multi in both the parent and task checkout";
	if (testConfiguration(config) !== testConfiguration(parentConfig))
		return "the parent test command or test scope changed; refresh the task and repeat verification and review";
	if (workspace && state.workspaceRootCopies) {
		const copies = state.workspaceRootCopies;
		const mainInputs = workspaceRootFiles(
			parent,
			parentConfig,
			projectRepos(parent, parentConfig),
			state.task?.files,
		);
		for (const file of new Set([
			...Object.keys(copies),
			...Object.keys(mainInputs),
		])) {
			const current = mainInputs[file];
			if (
				!workspaceRootInput(file, config, state.task?.files) ||
				copies[file] === current
			)
				continue;
			// Parent and task agree on content and executable bits: the task copied
			// the parent's change, or its older record hashed only content.
			if (current && workspace.inputs[file] === current) {
				workspace.upgraded[file] = current;
				continue;
			}
			// Another task of this feature delivered it, and this task left it
			// alone or the merge combines both: independent tasks merge in any order.
			if (
				current !== undefined &&
				feature.deliveredFiles?.[file] === current &&
				(workspace.inputs[file] === copies[file] ||
					existsSync(join(root, rootBase, file)))
			)
				continue;
			return `the workspace root test inputs differ from the parent: ${file}; refresh the task and repeat verification and review`;
		}
	}
	const task = state.task;
	if (task && reviewContractChanged(root, state.feature, task, config))
		return "the spec or test command changed after verification; repeat verification and review";
	if (
		task?.reviewedProduct &&
		productSnapshot(root, task) !== task.reviewedProduct
	)
		return "the task code changed after review; repeat verification and review";
}

function commitTask(
	projectRoot: string,
	parentRoot: string,
	feature: Feature,
	task: PlanTask,
	branch: string,
): string | undefined {
	const taskBranch = git(projectRoot, ["symbolic-ref", "--short", "HEAD"]);
	if (!taskBranch.ok || taskBranch.out !== branch)
		return `the task worktree must be on ${branch}`;
	const added = stageAll(projectRoot);
	if (!added.ok) return `git add failed: ${added.out}`;
	const [unsaved] = unsavedRepos(projectRoot, parentRoot);
	if (unsaved)
		return `${unsaved} is a separate Git repository with work that only this worktree has. If it is a submodule, push its commits; if this task created it, delete ${unsaved}/.git and run git rm --cached -f ${unsaved}`;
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
	const commitFailure = commitTask(
		projectRoot,
		parent.root,
		feature,
		task,
		branch,
	);
	if (commitFailure) return commitFailure;
	const head = git(projectRoot, ["rev-parse", "HEAD"]).out;
	const subject = `Merge ${task.id} (${feature.id}) into ${parent.branch}`;
	if (
		head !== state.task?.baseCommits?.default &&
		alreadyIntegrated(parent.root, parent.branch, head) &&
		!mergedByTrume(parent.root, parent.branch, head, subject)
	)
		return "the task branch was integrated outside trume; review the integration before completing the task";
	const before = git(parent.root, ["rev-parse", "HEAD"]);
	if (!before.ok) return `could not read parent HEAD: ${before.out}`;
	const overwritten = ignoredFilesProblem(parent.root, head);
	if (overwritten) return overwritten;
	const merge = git(parent.root, [
		"merge",
		"--no-ff",
		"--no-edit",
		"-m",
		subject,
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
			(file) =>
				![catalog, plan, feedbackFile].some((doc) => file === prefix + doc),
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
		} else if (file === prefix + feedbackFile) {
			writeAtomic(join(root, feedbackFile), withFeedback(parent, child));
		} else {
			const merged = copyTaskBlock(parent, child, id, stage(1) ?? "");
			if (merged === undefined) return mergeFailure(root, output);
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

// The branch only caught up with the feature branch since the task started. A
// commit of its own, or a missing reflog, still counts as outside work.
function onlyFastForwarded(dir: string, branch: string, base: string): boolean {
	const moves =
		gitOutput(dir, ["log", "-g", "--format=%H %gs", `refs/heads/${branch}`])
			?.toString("utf8")
			.trim()
			.split("\n") ?? [];
	const start = moves.findIndex((move) => move.startsWith(base));
	return (
		start > 0 &&
		moves.slice(0, start).every((move) => move.endsWith(": Fast-forward"))
	);
}

// trume's own merge commit of this task: a Stop that was killed after the
// commit left it without a record.
function mergedByTrume(
	root: string,
	branch: string,
	taskHead: string,
	subject: string,
): boolean {
	const log = git(root, [
		"log",
		"--first-parent",
		"--merges",
		"--format=%P %s",
		`${taskHead}..refs/heads/${branch}`,
	]);
	return (
		log.ok &&
		log.out
			.split(/\r?\n/)
			.some(
				(line) =>
					line.slice(line.indexOf(" ") + 1) === `${taskHead} ${subject}`,
			)
	);
}

// Git overwrites ignored files in a merge that is not a fast-forward, whatever
// --no-overwrite-ignore says, and aborting the merge then deletes them.
function ignoredFilesProblem(root: string, head: string): string | undefined {
	const top = git(root, ["rev-parse", "--show-toplevel"]).out;
	const changed = (...args: string[]) =>
		gitOutput(top, ["diff", "--name-only", "--no-renames", "-z", ...args])
			?.toString("utf8")
			.split("\0");
	const added = changed("--diff-filter=A", "HEAD", head);
	// A file that only the feature branch removed is not the task's to add.
	const own = new Set(changed(`HEAD...${head}`));
	if (!added) return "could not list the files the merge adds";
	const present = added.filter(
		(file) =>
			file &&
			own.has(file) &&
			lstatSync(join(top, file), { throwIfNoEntry: false }),
	);
	if (!present.length) return undefined;
	const ignored = git(top, [
		"--literal-pathspecs",
		"-c",
		"core.quotePath=false",
		"ls-files",
		"--others",
		"--ignored",
		"--exclude-standard",
		"--",
		...present,
	]);
	if (ignored.ok && !ignored.out) return undefined;
	return `the merge would overwrite files that Git ignores in the main checkout: ${ignored.out.split(/\r?\n/).join(", ")}. Ask the user to move them away, then stop again`;
}

function mergeFailure(root: string, output: string): string {
	const conflicts = git(root, [
		"-c",
		"core.quotePath=false",
		"diff",
		"--name-only",
		"--diff-filter=U",
	]).out;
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
		const commitFailure = commitTask(child, repo.dir, feature, task, branch);
		if (commitFailure) return `${repo.key}: ${commitFailure}`;
		const childHead = git(child, ["rev-parse", "HEAD"]);
		if (!childHead.ok)
			return `${repo.key}: could not read task HEAD: ${childHead.out}`;
		mergedHeads[repo.key] = childHead.out;
		if (childHead.out === recorded.lastCommit) continue;

		const base = recorded.branch;
		if (alreadyIntegrated(repo.dir, base, childHead.out)) {
			if (
				onlyFastForwarded(child, branch, recorded.lastCommit) ||
				mergedByTrume(
					repo.dir,
					base,
					childHead.out,
					`Merge ${task.id} (${feature.id}) into ${base}`,
				)
			)
				continue;
			return `${repo.key}: the task branch was integrated outside trume; review the integration before completing the task`;
		}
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
		const overwritten = ignoredFilesProblem(repo.dir, childHead.out);
		if (overwritten) return `${repo.key}: ${overwritten}`;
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
		// Startup also copies shared files that per-repository runs do not merge.
		const originals = Object.fromEntries(
			Object.entries(copies).filter(([file]) =>
				workspaceRootInput(file, config, task.files),
			),
		);
		const failure = mergeWorkspaceRootFiles(
			root,
			path,
			originals,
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
		return child;
	});
	const recorded = updateState(stateFilePath(parent.root), (main) => {
		if (
			main.feature?.id !== feature.id ||
			!currentAssignment(main.feature, feature) ||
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
				? {
						...planTask,
						...taskRevision(completed ?? task),
						...finishedScope(readDoc(projectRoot, feature, "plan"), planTask),
						done: true,
						testReqs: child.task?.testReqs,
					}
				: planTask,
		);
		const testReqs = featureTestReqs(main.feature, child.task);
		main.feature = {
			...main.feature,
			tasks,
			...(mergedWorktreeDocs && {
				deliveredFiles: {
					...main.feature.deliveredFiles,
					...mergedWorktreeDocs,
				},
			}),
			...(testReqs !== undefined && { testReqs }),
			phase: tasks.every((planTask) => planTask.done)
				? "evaluate"
				: main.feature.phase,
		};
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

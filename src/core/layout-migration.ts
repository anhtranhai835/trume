import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { emptyInputIndex } from "./inputs.ts";
import {
	type FeatureLocation,
	featureKey,
	inputIndex,
	isLegacyFeature,
	legacyFeatures,
	migratedFeaturePath,
	runtimeEscalation,
	runtimeReviews,
	runtimeState,
	type Stage,
	stageDirectory,
	stagedFeature,
	stagePath,
	stages,
	taskEscalation,
	taskReview,
	workspaceDirectory,
} from "./layout.ts";
import { approvedSpecRevision } from "./plan.ts";
import {
	readState,
	stateFilePath,
	type TaskState,
	updateState,
} from "./state.ts";

const descriptions: Record<Stage, string> = {
	inputs:
		"Drop requirement documents, designs and references here.\nYou own the inputs. The agent maintains INDEX.md from the first digest and any refresh you request.",
	baseline:
		"Input digests, backlog.md and source-map.md live here.\nIn Inherit and Migration, the agent writes the baseline and approves it after an independent review.",
	research:
		"Cited findings and options for each feature live here.\nThe agent writes cited research using input digests, the backlog, repo history and outside references.",
	grill:
		"Decisions and answers from the feature interview live here.\nThe agent asks hard decisions in plain words and records user answers and its own decisions with sources.",
	spec: "Requirements, contracts and acceptance criteria live here.\nThe agent drafts the spec and approves it after an independent review.",
	design:
		"UI grill notes, design decisions and HTML options live here.\nThe agent prepares three previews, asks the user to choose in plain words, then records their choice.",
	plan: "Tasks, dependencies and checklists live here.\nThe agent plans after the foundation is ready and input headings are mapped. Independent tasks get separate workspaces in multi mode.",
	implement:
		"Task reviews, escalations and migration parity evidence live here.\nThe agent follows Test, Code and independent Review. Trume records the results. The agent records parity runs where applicable.",
	evaluation:
		"Requirement coverage and feature evaluation results live here.\nTrume assembles the report. The agent records the shipped commit, branch, PR and green CI, then gives the user the same report.",
};

export const stageScaffold = [
	...(Object.keys(stages) as Stage[]).map(
		(stage) =>
			[
				`${stageDirectory(stage)}/README.md`,
				`# ${stages[stage]}\n\n${descriptions[stage]}\n`,
			] as const,
	),
	[inputIndex, emptyInputIndex] as const,
];

export type LayoutMove = { from: string; to: string; tracked: boolean };

function directories(root: string, path: string): string[] {
	if (!lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory())
		return [];
	return readdirSync(join(root, path), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
}

function files(root: string, folder: string, empty: string[]): string[] {
	const entries = readdirSync(join(root, folder), { withFileTypes: true });
	empty.push(folder);
	return entries.flatMap((entry) => {
		const path = `${folder}/${entry.name}`;
		return entry.isDirectory() ? files(root, path, empty) : [path];
	});
}

function git(root: string, args: string[]): Buffer {
	const result = spawnSync("git", args, {
		cwd: root,
		windowsHide: true,
		maxBuffer: 16 * 1024 * 1024,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	if (result.status !== 0)
		throw new Error(result.error?.message ?? result.stderr.toString().trim());
	return result.stdout;
}

function trackedFiles(root: string): Set<string> {
	const repo = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
		cwd: root,
		windowsHide: true,
		encoding: "utf8",
	});
	if (repo.stdout?.trim() !== "true") {
		if (existsSync(join(root, ".git")))
			throw new Error(
				`Could not inspect Git before moving trume documents: ${repo.error?.message ?? repo.stderr?.trim() ?? "unknown error"}`,
			);
		return new Set();
	}
	const dirty = git(root, [
		"status",
		"--porcelain",
		"--untracked-files=no",
		"--",
		workspaceDirectory,
	]);
	if (dirty.length)
		throw new Error(
			"trume/ has uncommitted changes in tracked files. Commit or stash those changes before upgrading the layout.",
		);
	return new Set(
		git(root, ["ls-files", "-z", "--", workspaceDirectory, ".trume"])
			.toString("utf8")
			.split("\0"),
	);
}

function assertDestination(root: string, path: string) {
	if (lstatSync(join(root, path), { throwIfNoEntry: false }))
		throw new Error(
			`Cannot migrate trume layout because ${path} already exists.`,
		);
	for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
		const entry = lstatSync(join(root, parent), { throwIfNoEntry: false });
		if (entry && !entry.isDirectory())
			throw new Error(`Cannot migrate trume layout through ${parent}.`);
	}
}

// A task's recorded paths follow the files the migration moved.
function remapTask(
	task: TaskState,
	remap: (file: string) => string,
): TaskState {
	const files = (entries?: Record<string, string>) =>
		entries &&
		Object.fromEntries(
			Object.entries(entries).map(([file, digest]) => [remap(file), digest]),
		);
	return {
		...task,
		...(task.lastReviewFile && { lastReviewFile: remap(task.lastReviewFile) }),
		...(task.files && { files: task.files.map(remap) }),
		...(task.baseChanges && { baseChanges: files(task.baseChanges) }),
		baseTestSnapshots: files(task.baseTestSnapshots) ?? {},
		lockedTests: files(task.lockedTests) ?? {},
	};
}

export function planLayoutMigration(root: string) {
	const path = stateFilePath(root);
	const empty: string[] = [];
	const oldDirs = directories(root, legacyFeatures).filter((name) =>
		/^F\d+(?:-.+)?$/i.test(name),
	);
	const state =
		oldDirs.length || existsSync(path) ? readState(path) : undefined;
	const active = state?.feature;
	const oldActiveDir =
		active && isLegacyFeature(active) ? active.dir : undefined;
	const byId = new Map<string, FeatureLocation>();
	const destinations = new Map<string, string>();
	for (const name of oldDirs) {
		const id = name.split("-")[0]?.toUpperCase() ?? name;
		const feature = stagedFeature(id, name);
		byId.set(id, feature);
		const folder = `${legacyFeatures}/${name}`;
		for (const file of files(root, folder, empty))
			destinations.set(
				file,
				migratedFeaturePath(feature, file.slice(folder.length + 1)),
			);
	}
	if (oldDirs.length) empty.unshift(legacyFeatures);

	const nextFeature =
		active && oldActiveDir
			? stagedFeature(active.id, featureKey(active))
			: undefined;
	if (nextFeature) byId.set(nextFeature.id, nextFeature);
	for (const taskId of directories(root, runtimeReviews)) {
		const feature = byId.get(taskId.split("-")[0] ?? "");
		if (!feature || !/^F\d+-T\d+$/.test(taskId)) continue;
		const folder = `${runtimeReviews}/${taskId}`;
		for (const file of files(root, folder, empty)) {
			const attempt = /\/review-(\d+)\.md$/.exec(file)?.[1];
			if (attempt)
				destinations.set(file, taskReview(feature, taskId, Number(attempt)));
		}
	}
	// The escalation belongs to the blocked task, in progress or parked.
	const blockedId =
		state?.task?.phase === "blocked"
			? state.task.id
			: active?.tasks?.find((item) => item.blockedTask)?.blockedTask?.id;
	if (nextFeature && blockedId && existsSync(join(root, runtimeEscalation))) {
		const to = taskEscalation(nextFeature, blockedId);
		if (to !== runtimeEscalation) destinations.set(runtimeEscalation, to);
	}

	const tracked =
		oldDirs.length || destinations.size || nextFeature
			? trackedFiles(root)
			: new Set<string>();
	const targets = new Set<string>();
	const moves = [...destinations].map(([from, to]) => {
		const key = process.platform === "win32" ? to.toLowerCase() : to;
		if (targets.has(key))
			throw new Error(`Multiple legacy documents would move to ${to}.`);
		targets.add(key);
		assertDestination(root, to);
		return { from, to, tracked: tracked.has(from) };
	});
	return {
		moves,
		updatePath: nextFeature ? runtimeState : undefined,
		apply() {
			const moved: LayoutMove[] = [];
			const move = ({ from, to, tracked }: LayoutMove) => {
				mkdirSync(dirname(join(root, to)), { recursive: true });
				if (tracked) git(root, ["mv", "--", from, to]);
				else renameSync(join(root, from), join(root, to));
			};
			const applyMoves = () => {
				for (const entry of moves) {
					assertDestination(root, entry.to);
					move(entry);
					moved.push(entry);
				}
			};
			try {
				if (nextFeature && active) {
					updateState(path, (current) => {
						if (JSON.stringify(state) !== JSON.stringify(current))
							throw new Error(
								"The trume workflow changed during upgrade. Run the command again when hooks are idle.",
							);
						const spec = join(root, stagePath(active, "spec"));
						const oldSpec = existsSync(spec)
							? readFileSync(spec, "utf8")
							: undefined;
						applyMoves();
						const remap = (file: string) => destinations.get(file) ?? file;
						current.feature = {
							...active,
							dir: nextFeature.dir,
							...(oldSpec &&
								!/^## User Stories\b/m.test(oldSpec) && { legacySpec: true }),
							...(oldSpec &&
								active.approvals?.spec &&
								!active.specRevision && {
									specRevision: approvedSpecRevision(
										oldSpec,
										active.approvals.spec,
									),
								}),
							...(active.tasks && {
								tasks: active.tasks.map((item) => ({
									...item,
									files: item.files.map(remap),
									...(item.blockedTask && {
										blockedTask: remapTask(item.blockedTask, remap),
									}),
								})),
							}),
						};
						if (current.task) current.task = remapTask(current.task, remap);
					});
				} else applyMoves();
			} catch (error) {
				const failures = [];
				for (const entry of moved.reverse()) {
					try {
						move({ ...entry, from: entry.to, to: entry.from });
					} catch (rollbackError) {
						failures.push(rollbackError);
					}
				}
				if (failures.length)
					throw new AggregateError(
						[error, ...failures],
						"Layout migration could not complete or restore all moved files.",
					);
				throw error;
			}
			for (const folder of [...empty].reverse()) {
				const absolute = join(root, folder);
				if (!readdirSync(absolute).length) rmdirSync(absolute);
			}
		},
	};
}

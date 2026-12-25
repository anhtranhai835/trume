import {
	existsSync,
	lstatSync,
	readdirSync,
	realpathSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import {
	matchesAnyGlob,
	matchesGlob,
	plannedFile,
	plannedFilesOverlap,
} from "../core/globs.ts";
import { appliedVersionFile } from "../core/install-paths.ts";
import { designFiles, stagePath, workspaceDirectory } from "../core/layout.ts";
import type { AgentRole } from "../core/models.ts";
import { defaultIgnoreGlobs, defaultTestGlobs } from "../core/project.ts";
import {
	isClosingTask,
	type RuntimeState,
	type TaskState,
} from "../core/state.ts";
import { parkedTests } from "../core/test-lock.ts";
import { featureOrder, workflowFile } from "../core/workflow.ts";
import type { HookEvent } from "./event.ts";
import type { GuardOptions } from "./guard.ts";
import {
	inlineWriteTargets,
	isInlineInterpreter,
	type shellDeleteActions,
	type shellWriteTargets,
} from "./shell.ts";

const designDocFiles = new Set(designFiles);
const featureDocSteps = new Set<string>(featureOrder);

// Why the feature flow refuses a write: before Implement only trume/ may
// change; inside the feature folder only the flow's own files may exist.
// `fold` matches the filesystem's case rule: on Windows `Trume/` is `trume/`.
function featureWriteReason(
	path: string,
	feature: RuntimeState["feature"],
	fold: (value: string) => string,
): "outside" | "stray" | undefined {
	if (feature?.route !== "feature") return undefined;
	const rel = fold(path);
	const under = (folder: string) => rel.startsWith(`${fold(folder)}/`);
	if (featureDocSteps.has(feature.phase) && !under(workspaceDirectory)) {
		return "outside";
	}
	const designFolder = stagePath(feature, "design");
	if (under(designFolder)) {
		const file = path.slice(designFolder.length + 1);
		return feature.phase === "design" &&
			[...designDocFiles].some((name) => fold(name) === fold(file))
			? undefined
			: "stray";
	}
	return undefined;
}

const protectedPaths = [
	".trume",
	"trume/overlays",
	"trume/project.yaml",
	appliedVersionFile,
	workflowFile,
];

export const ignoredTargets = new Set([
	"/dev/null",
	"$null",
	"nul",
	"&1",
	"&2",
]);

// A target that starts with a shell variable ($path, ${dir}, $env:F) is not
// expanded here, so its real path is unknown: only read-only roles still block it.
// Env:, Variable: and the like are PowerShell drives, not files.
const shellVariable = /^\$|^(?:env|variable|function|alias):/i;
const unknownPath = (target: string) =>
	/^~(?:[/\\]|$)/.test(target) || shellVariable.test(target);

export const slashes = (path: string) => path.replaceAll("\\", "/");
const escapePattern = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function contains(parent: string, path: string): boolean {
	return (
		path === parent ||
		path.startsWith(parent.endsWith("/") ? parent : `${parent}/`)
	);
}

function inlineTargets(
	code: string,
	root: string,
	protectedNames: string[],
): string[] {
	const names = protectedNames.map(escapePattern).join("|");
	const prefix = escapePattern(root.endsWith("/") ? root : `${root}/`);
	const mentions = new RegExp(
		`(?<![\\w./:-])(?:${prefix}|(?:\\.{1,2}/)*)(?:${names})(?:/[^\\s'"(),;\\x60]*)?(?![\\w./:-])`,
		"gi",
	);
	return [...slashes(code.replace(/\\+/g, "\\")).matchAll(mentions)].map(
		(match) => match[0],
	);
}

// open("a") and open("a", "r") only read. replace() changes a string, unless
// Python's os, pathlib or fileinput gives it a file.
const inlineWriteCall =
	/\bopen\w*\s*\((?!\s*r?(['"])[^'"]*\1\s*(?:,\s*(?:mode\s*=\s*)?(['"])r[bt]?\2\s*)?(?:,\s*(?:encoding|errors|newline)\s*=\s*(['"])[^'"]*\3\s*)*\))|\b(?:(?<!\bstd(?:out|err)\.)write|append|copy|cp|rename|rm|unlink|truncate|create|move|save|touch|chmod)\w*\s*\(|\b(?:Bun\.write|os\.replace)\s*\(|\b(?:pathlib|import\s+replace|inplace)\b[\s\S]*(?<!\bread(?:_text)?\([^)]*\)\.)\breplace\s*\(/i;

export function guardPaths(cwd: string, projectRoot: string) {
	const windows = process.platform === "win32";
	const path =
		windows ||
		/^(?:[A-Z]:[\\/]|\\\\)/i.test(cwd) ||
		/^(?:[A-Z]:[\\/]|\\\\)/i.test(projectRoot)
			? win32
			: posix;
	// Resolve existing aliases while retaining the names a write will create.
	const canonicalize = (absolute: string) => {
		if (path === win32 && !windows) return absolute;
		let prefix = absolute;
		const tail: string[] = [];
		for (;;) {
			try {
				return slashes(path.join(realpathSync(prefix), ...tail.reverse()));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return absolute;
				const parent = slashes(path.dirname(prefix));
				if (parent === prefix) return absolute;
				tail.push(path.basename(prefix));
				prefix = parent;
			}
		}
	};
	const root = canonicalize(slashes(path.resolve(projectRoot)));
	// Git Bash on Windows writes C:\proj as /c/proj and its temp folder as
	// /tmp; resolved as Windows paths they would land in C:\c\proj.
	const hostPath = (target: string) => {
		const value = slashes(target);
		if (path !== win32) return value;
		const drive = /^\/([a-z])(?=\/|$)/i.exec(value)?.[1];
		if (drive) return `${drive.toUpperCase()}:${value.slice(2) || "/"}`;
		return /^\/tmp(?=\/|$)/.test(value)
			? `${slashes(tmpdir())}${value.slice(4)}`
			: value;
	};
	// Case folding follows the filesystem the hook runs on, not the path style.
	const compare = (value: string) => (windows ? value.toLowerCase() : value);
	const rootKey = compare(root);
	const resolve = (target: string, base = cwd) =>
		canonicalize(slashes(path.resolve(base, hostPath(target))));
	const relative = (absolute: string) =>
		slashes(path.relative(root, absolute)) || ".";
	return { compare, hostPath, path, relative, resolve, root, rootKey };
}

type TargetContext = {
	activeTask: TaskState | undefined;
	agentRole: AgentRole | undefined;
	command: string | undefined;
	dangerousActions: ReturnType<typeof shellDeleteActions>;
	enforceReadOnly: boolean;
	extraPathChecks: {
		target: string;
		via: string;
		isDelete: boolean;
		names?: string[];
	}[];
	needsTester: boolean;
	options: GuardOptions;
	patchDeletes: string[];
	paths: ReturnType<typeof guardPaths>;
	readOnlyRole: boolean;
	scopedRole: "planner" | "tester" | undefined;
	scopedShellWrites: ReturnType<typeof shellWriteTargets>;
	shellPathChecks: string[];
	subagent: boolean;
	writes: ReturnType<typeof shellWriteTargets>;
};

export function collectGuardTargets(
	event: Extract<HookEvent, { kind: "tool-pre" }>,
	context: TargetContext,
) {
	const { cwd, tool } = event;
	const {
		activeTask,
		agentRole,
		command,
		dangerousActions,
		enforceReadOnly,
		extraPathChecks,
		needsTester,
		options,
		patchDeletes,
		paths,
		readOnlyRole,
		scopedRole,
		scopedShellWrites,
		shellPathChecks,
		subagent,
		writes,
	} = context;
	const { state } = options;
	const { feature, task } = state;
	const { compare, hostPath, path, relative, resolve, root, rootKey } = paths;
	const protectedAbsolute = protectedPaths.map((name) =>
		compare(resolve(name, root)),
	);
	const protectsPath = (key: string) =>
		protectedAbsolute.some((name) => contains(name, key));
	const lockedNames = [
		...new Set([
			// A task that just passed review keeps its locks until Stop closes it.
			...Object.keys(
				(activeTask ?? (isClosingTask(task, feature) ? task : undefined))
					?.lockedTests ?? {},
			),
			// An open task may edit the older tests that a parked one also locked.
			...(activeTask
				? Object.keys(parkedTests(feature?.tasks))
				: (feature?.tasks ?? []).flatMap((planTask) =>
						Object.keys(planTask.blockedTask?.lockedTests ?? {}),
					)),
		]),
	];
	const lockedEntries = lockedNames.map((rel) => ({
		rel,
		key: compare(resolve(rel, root)),
	}));
	const testGlobs = options.paths?.tests ?? defaultTestGlobs;
	const ignoreGlobs = options.paths?.ignore ?? defaultIgnoreGlobs;
	const trumeTargets = new Map<string, string>();
	const trumeMethods = new Set<string>();
	const lockedTargets = new Map<string, string>();
	// Creating a folder that exists leaves the files in it alone.
	// `find . -name __pycache__ -delete` reaches only paths with that name.
	const checkLocked = (
		key: string,
		createsFolder = false,
		names: string[] = [],
	) => {
		for (const entry of lockedEntries) {
			const parts = entry.rel.toLowerCase().split("/");
			if (
				names.some(
					(name) =>
						!parts.some((part) => matchesGlob(part, name.toLowerCase())),
				)
			)
				continue;
			if (
				contains(entry.key, key) ||
				(!createsFolder && contains(key, entry.key))
			)
				lockedTargets.set(entry.key, entry.rel);
		}
	};
	// The shell expands `test/*.ts` itself. Deleting or moving a folder the
	// pattern names also takes the files inside it.
	const expandsTo = (pattern: string, file: string, wholeFolder: boolean) =>
		command !== undefined &&
		/[*?[{]/.test(pattern) &&
		(matchesGlob(file, pattern) ||
			(wholeFolder && matchesGlob(file, `${pattern}/**`)));
	const sourceTargets = new Map<string, string>();
	const phaseWriteTargets = new Map<string, string>();
	const reviewerWriteTargets = new Map<string, string>();
	const scopedTargets = new Set<string>();
	const folderCommand = /^(?:mkdir|md|new-item)$/;
	// The main thread can save an improvement draft during any task step.
	const isOverlayDraft = (relKey: string, via = "") =>
		!event.agentId &&
		!readOnlyRole &&
		(/^\.trume\/overlay-drafts\/(?:skill|template)--[a-z0-9_-]+\.md$/.test(
			relKey,
		) ||
			(relKey === ".trume/overlay-drafts" && folderCommand.test(via)));
	// `find test | xargs sed -i` names the folder, not the files in it.
	const isFolder = (rel: string) => {
		const folder = resolve(rel, root);
		return existsSync(folder) && statSync(folder).isDirectory();
	};
	// A test folder itself can be created or deleted, not just the files in it.
	const isTestPath = (rel: string, folderOp: boolean) =>
		matchesAnyGlob(rel, testGlobs) ||
		(matchesAnyGlob(`${rel}/_`, testGlobs) && (folderOp || isFolder(rel)));
	const checkScope = (target: string, via?: string) => {
		if (ignoredTargets.has(target.toLowerCase()) || shellVariable.test(target))
			return;
		const absolute = resolve(target);
		const key = compare(absolute);
		const rel = relative(absolute);
		if (isOverlayDraft(compare(rel), via)) return;
		const allowed =
			contains(rootKey, key) &&
			!/^~(?:[/\\]|$)/.test(target) &&
			(scopedRole === "planner"
				? contains(workspaceDirectory, compare(rel))
				: !needsTester &&
					activeTask?.phase === "test" &&
					isTestPath(rel, folderCommand.test(via ?? "")));
		if (!allowed) scopedTargets.add(rel);
	};
	if (scopedRole) {
		if (command === undefined) {
			for (const target of [...tool.writes, ...patchDeletes])
				checkScope(target);
		} else {
			for (const { target, via } of scopedShellWrites) checkScope(target, via);
		}
	}
	if (enforceReadOnly) {
		for (const target of shellPathChecks) {
			if (!ignoredTargets.has(target.toLowerCase())) {
				const display = slashes(target);
				reviewerWriteTargets.set(compare(display), display);
			}
		}
	}
	const wrongEditor =
		activeTask?.phase === "refactor"
			? !subagent || agentRole !== "code-simplifier"
			: activeTask?.phase === "code" &&
				(options.execution === "single"
					? subagent
					: !event.agentId || agentRole !== "implementer");
	const isReviewPhase = activeTask?.phase === "review";
	const frozenWrite = (rel: string) =>
		isReviewPhase || (wrongEditor && !matchesAnyGlob(rel, ignoreGlobs));
	const editableFeature =
		feature?.route === "feature" && feature.phase !== "closed"
			? feature
			: undefined;
	const featureSpec =
		editableFeature && compare(stagePath(editableFeature, "spec"));
	const featurePlan =
		editableFeature && compare(stagePath(editableFeature, "plan"));
	const canRevise =
		options.execution === "single" &&
		!subagent &&
		!readOnlyRole &&
		!state.parent;
	const checkPhaseWrite = (rel: string, folderOp = false, isDelete = false) => {
		const key = compare(rel);
		const ownSpec = key === featureSpec;
		if ((ownSpec || key === featurePlan) && canRevise && !isDelete) return;
		if (
			activeTask?.phase === "test" &&
			(ownSpec ||
				(!isTestPath(rel, folderOp) && !matchesAnyGlob(rel, ignoreGlobs)))
		)
			sourceTargets.set(key, rel);
		if (frozenWrite(rel)) phaseWriteTargets.set(key, rel);
	};
	const guardsFeature = feature?.route === "feature";
	const featureTargets = new Map<string, string>();
	const featureReasons = new Set<"outside" | "stray">();
	// Files entries may be folders or globs, so match each one, not a lookup.
	const owners = Object.entries(options.otherTaskFiles ?? {}).map(
		([file, task]) => [compare(slashes(file)), task] as const,
	);
	const otherTaskTargets = new Map<string, string>();
	const legacyTargets = new Map<string, string>();
	// Moving or deleting a folder also takes the files another task owns in it.
	const ownsInside = (rel: string, file: string) =>
		rel !== "." &&
		contains(
			compare(rel),
			(file.split(/[*?[{]/)[0] ?? "").replace(/^(?:\.\/)+/, ""),
		);
	const ownedDescendant = (
		rel: string,
		candidates: typeof owners,
	): string | undefined => {
		const folder = resolve(rel, root);
		if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())
			return undefined;
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const child = relative(path.join(folder, entry.name));
			const key = compare(child);
			const owner = candidates.find(([file]) => plannedFile(key, [file]))?.[1];
			if (owner) return owner;
			if (!entry.isDirectory()) continue;
			const nested = candidates.filter(([file]) =>
				plannedFilesOverlap(`${key}/`, file),
			);
			const descendant = nested.length && ownedDescendant(child, nested);
			if (descendant) return descendant;
		}
		return undefined;
	};
	const checkFeature = (rel: string, wholeFolder = false) => {
		const foundationFile =
			options.foundationPending &&
			/^(?:.*\/)?(?:package\.json|(?:bun|uv|poetry|Cargo)\.lockb?|(?:pnpm-lock|yarn\.lock)\.ya?ml|package-lock\.json|yarn\.lock|pyproject\.toml|requirements[^/]*\.txt|go\.(?:mod|sum)|Cargo\.toml|(?:vite|vitest|jest)\.config\.[\w.]+)$/.test(
				rel,
			);
		if (rel && !foundationFile && options.needsCharacterization?.(rel))
			legacyTargets.set(compare(rel), rel);
		const directOwner =
			rel &&
			owners.find(
				([file]) =>
					plannedFile(compare(rel), [file]) ||
					(wholeFolder && ownsInside(rel, file)),
			)?.[1];
		const candidates =
			wholeFolder && !directOwner
				? owners.filter(([file]) =>
						plannedFilesOverlap(rel === "." ? "**" : `${compare(rel)}/`, file),
					)
				: [];
		const owner =
			directOwner || (candidates.length && ownedDescendant(rel, candidates));
		if (owner) otherTaskTargets.set(compare(rel), `${rel} (${owner})`);
		const reason =
			rel && !foundationFile && featureWriteReason(rel, feature, compare);
		if (!reason) return;
		featureTargets.set(compare(rel), rel);
		featureReasons.add(reason);
	};
	const pathChecks: (ReturnType<typeof shellWriteTargets>[number] & {
		isDelete?: boolean;
		names?: string[];
	})[] = [...writes, ...extraPathChecks];
	for (const { target, via, dir, isDelete, names } of pathChecks) {
		if (isInlineInterpreter(via)) {
			// Relative literals start where a previous cd left the script.
			const base = dir === undefined ? cwd : path.resolve(cwd, hostPath(dir));
			const homeDir = dir !== undefined && /^~(?:[/\\]|$)/.test(dir);
			for (const mention of inlineTargets(target, root, protectedPaths)) {
				const display = relative(resolve(mention, base));
				if (
					// Inline code mentions match case-insensitively on every OS.
					!protectedPaths.some((name) =>
						contains(name.toLowerCase(), display.toLowerCase()),
					) ||
					isOverlayDraft(compare(display))
				)
					continue;
				trumeTargets.set(compare(display), display);
				trumeMethods.add(via);
			}
			if (lockedNames.length && inlineWriteCall.test(target)) {
				for (const mention of inlineTargets(target, root, lockedNames)) {
					checkLocked(compare(resolve(mention, base)));
				}
			}
			for (const { path: raw, removes } of inlineWriteTargets(target)) {
				const literal = slashes(raw);
				if (!literal || literal === "/dev/null") continue;
				const home =
					literal.startsWith("~") ||
					(homeDir && !path.isAbsolute(hostPath(literal)));
				const absolute = home ? literal : resolve(literal, base);
				const key = compare(absolute);
				if (home || !contains(rootKey, key)) continue;
				const rel = relative(absolute);
				const relKey = compare(rel);
				const overlayDraft = isOverlayDraft(relKey);
				if (protectsPath(key) && !overlayDraft) {
					trumeTargets.set(relKey, rel);
					trumeMethods.add(via);
				}
				checkLocked(key);
				if (overlayDraft) continue;
				checkFeature(rel);
				checkPhaseWrite(rel, false, removes);
			}
			if (enforceReadOnly && inlineWriteCall.test(target)) {
				reviewerWriteTargets.set(compare(via), via);
			}
			continue;
		}
		if (ignoredTargets.has(target.toLowerCase())) continue;
		if (enforceReadOnly) {
			const display = slashes(target);
			reviewerWriteTargets.set(compare(display), display);
		}
		if (unknownPath(target)) continue;

		const absolute = resolve(target);
		const key = compare(absolute);
		const rel = relative(absolute);
		const relKey = compare(rel);
		const overlayDraft = isOverlayDraft(relKey, via);
		const inProject = contains(rootKey, key);
		if (inProject) checkLocked(key, folderCommand.test(via), names);
		const movesOrGit = /^(?:mv|move|move-item|ren|rni|rename-item|git)$/.test(
			via,
		);
		const wholeFolder = isDelete || movesOrGit;
		for (const entry of lockedEntries)
			if (expandsTo(rel, entry.rel, wholeFolder))
				lockedTargets.set(entry.key, entry.rel);
		const expanded = protectedPaths.filter(
			(name) =>
				(wholeFolder || /\.\w+$/.test(name)) &&
				expandsTo(rel, name, wholeFolder),
		);
		for (const name of expanded) {
			trumeTargets.set(compare(name), name);
			trumeMethods.add(via);
		}
		if (protectsPath(key) && !overlayDraft) {
			trumeTargets.set(relKey, rel);
			trumeMethods.add(via);
			continue;
		}
		if (!inProject || overlayDraft) continue;
		checkFeature(rel, wholeFolder);
		checkPhaseWrite(
			rel,
			Boolean(isDelete) || folderCommand.test(via),
			wholeFolder || patchDeletes.includes(target),
		);
	}

	const deleteTargets = dangerousActions.flatMap(({ targets }) =>
		targets.filter((target) => !unknownPath(target)),
	);
	// Deleting is writing too for the feature flow.
	if (guardsFeature || owners.length || options.needsCharacterization) {
		for (const target of deleteTargets) {
			const absolute = resolve(target);
			if (contains(rootKey, compare(absolute))) {
				checkFeature(relative(absolute), true);
			}
		}
		for (const target of patchDeletes) {
			checkFeature(relative(resolve(target)));
		}
	}

	if (wrongEditor || isReviewPhase) {
		for (const target of deleteTargets) {
			const absolute = resolve(target);
			const key = compare(absolute);
			if (!contains(rootKey, key)) continue;
			const rel = relative(absolute);
			if (frozenWrite(rel)) phaseWriteTargets.set(compare(rel), rel);
		}
	}

	// Also catch `find <dir> -delete` covering locked test files during code
	// phase, or production paths during test phase. Stop rechecks every locked
	// test hash, so a `git reset`/`git clean` that touches one fails there.
	if (lockedEntries.length) {
		for (const action of dangerousActions) {
			if (action.via !== "find") continue;
			for (const target of action.targets) {
				const absolute = resolve(target);
				const key = compare(absolute);
				checkLocked(key, false, action.names);
			}
		}
	}
	if (activeTask?.phase === "test") {
		for (const action of dangerousActions) {
			if (action.via !== "find") continue;
			for (const target of action.targets) {
				const absolute = resolve(target);
				const key = compare(absolute);
				if (!contains(rootKey, key)) continue;
				const rel = relative(absolute);
				if (rel === ".") {
					sourceTargets.set(compare(rel), rel);
				} else if (
					!matchesAnyGlob(rel, testGlobs) &&
					!matchesAnyGlob(`${rel}/_`, testGlobs) &&
					!matchesAnyGlob(rel, ignoreGlobs) &&
					!matchesAnyGlob(`${rel}/_`, ignoreGlobs)
				) {
					sourceTargets.set(compare(rel), rel);
				}
			}
		}
	}
	return {
		featureReasons,
		featureTargets,
		legacyTargets,
		lockedTargets,
		otherTaskTargets,
		phaseWriteTargets,
		reviewerWriteTargets,
		scopedTargets,
		sourceTargets,
		trumeMethods,
		trumeTargets,
	};
}

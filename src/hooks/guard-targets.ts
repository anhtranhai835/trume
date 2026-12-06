import { tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { matchesAnyGlob, plannedFile } from "../core/globs.ts";
import {
	appliedVersionFile,
	isProjectSkillPath,
	skillDirs,
	vendorDir,
} from "../core/install-paths.ts";
import { designFiles, stagePath, workspaceDirectory } from "../core/layout.ts";
import type { AgentRole } from "../core/models.ts";
import {
	defaultClis,
	defaultIgnoreGlobs,
	defaultTestGlobs,
} from "../core/project.ts";
import {
	isClosingTask,
	type RuntimeState,
	type TaskState,
} from "../core/state.ts";
import { featureOrder, workflowFile } from "../core/workflow.ts";
import type { HookEvent } from "./event.ts";
import type { GuardOptions } from "./guard.ts";
import {
	inlineWritePaths,
	isInlineInterpreter,
	type shellDeleteActions,
	type shellWriteTargets,
} from "./shell.ts";
import type { HookCli } from "./types.ts";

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
	vendorDir,
];
const protectedCliPaths = {
	claude: [
		".claude/settings.json",
		".claude/settings.local.json",
		".claude/agents",
		"CLAUDE.md",
	],
	codex: [
		".codex/hooks.json",
		".codex/rules/trume.rules",
		".codex/agents",
		"AGENTS.md",
	],
} satisfies Record<HookCli, string[]>;

export const ignoredTargets = new Set([
	"/dev/null",
	"$null",
	"nul",
	"&1",
	"&2",
]);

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
	projectSkillDirs: readonly string[] = [],
): string[] {
	const patterns = protectedNames.map(escapePattern);
	for (const dir of projectSkillDirs) {
		patterns.push(`${escapePattern(dir)}/trume-[\\w.-]+`);
	}
	const names = patterns.join("|");
	const prefix = escapePattern(root.endsWith("/") ? root : `${root}/`);
	const mentions = new RegExp(
		`(?<![\\w./:-])(?:${prefix}|(?:\\.{1,2}/)*)(?:${names})(?:/[^\\s'"(),;\\x60]*)?(?![\\w./:-])`,
		"gi",
	);
	return [...slashes(code.replace(/\\+/g, "\\")).matchAll(mentions)].map(
		(match) => match[0],
	);
}

const inlineWriteCall =
	/\b(?:write|append|copy|cp|rename|rm|unlink|truncate|open|create|move|save|touch|replace|chmod)\w*\s*\(|\bBun\.write\s*\(/i;

function inlineWriteLiterals(code: string): string[] {
	return inlineWritePaths(code)
		.map(slashes)
		.filter((path) => Boolean(path) && path !== "/dev/null");
}

export function guardPaths(cwd: string, projectRoot: string) {
	const windows = process.platform === "win32";
	const path =
		windows ||
		/^(?:[A-Z]:[\\/]|\\\\)/i.test(cwd) ||
		/^(?:[A-Z]:[\\/]|\\\\)/i.test(projectRoot)
			? win32
			: posix;
	const root = slashes(path.resolve(projectRoot));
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
	return { compare, hostPath, path, root, rootKey };
}

type TargetContext = {
	activeTask: TaskState | undefined;
	agentRole: AgentRole | undefined;
	command: string | undefined;
	dangerousActions: ReturnType<typeof shellDeleteActions>;
	enforceReadOnly: boolean;
	extraPathChecks: { target: string; via: string; isDelete: boolean }[];
	needsTester: boolean;
	options: GuardOptions | undefined;
	patchDeletes: string[];
	paths: ReturnType<typeof guardPaths>;
	readOnlyRole: boolean;
	scopedRole: "planner" | "tester" | undefined;
	scopedShellWrites: ReturnType<typeof shellWriteTargets>;
	shellPathChecks: string[];
	state: RuntimeState;
	subagent: boolean;
	writes: ReturnType<typeof shellWriteTargets>;
};

export function collectGuardTargets(
	event: Extract<HookEvent, { kind: "tool-pre" }>,
	context: TargetContext,
) {
	const { cli, cwd, tool } = event;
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
		state,
		subagent,
		writes,
	} = context;
	const { compare, hostPath, path, root, rootKey } = paths;
	const clis = options?.clis ?? defaultClis;
	const names = [
		...protectedPaths,
		...clis.flatMap((host) =>
			protectedCliPaths[host].filter(
				(file) => host !== cli || !file.startsWith("."),
			),
		),
		...(cli === "claude" && clis.includes("codex") ? [".codex"] : []),
	];
	const projectSkillDirs = skillDirs.filter((dir) =>
		clis.includes(dir.startsWith(".claude/") ? "claude" : "codex"),
	);
	const isProtectedSkill = (relative: string) =>
		isProjectSkillPath(relative) &&
		projectSkillDirs.some((dir) => contains(dir, relative));
	const protectedAbsolute = names.map((name) =>
		compare(slashes(path.resolve(root, name))),
	);
	const protectsPath = (rel: string, key: string, via: string) =>
		isProtectedSkill(rel) ||
		(via !== "git" &&
			Boolean(rel) &&
			projectSkillDirs.some((dir) => contains(rel, dir))) ||
		protectedAbsolute.some(
			(name) =>
				contains(name, key) ||
				// Whole-project operations are checked by the delete and task rules.
				(via !== "git" &&
					key !== rootKey &&
					contains(rootKey, key) &&
					contains(key, name)),
		);
	const lockedNames = [
		...new Set([
			// A task that just passed review keeps its locks until Stop closes it.
			...Object.keys(
				(
					activeTask ??
					(isClosingTask(options?.task, state.feature)
						? options?.task
						: undefined)
				)?.lockedTests ?? {},
			),
			...(state.feature?.tasks ?? []).flatMap((task) =>
				Object.keys(task.blockedTask?.lockedTests ?? {}),
			),
		]),
	];
	const lockedEntries = lockedNames.map((rel) => ({
		rel,
		key: compare(slashes(path.resolve(root, rel))),
	}));
	const testGlobs = options?.paths?.tests ?? defaultTestGlobs;
	const ignoreGlobs = options?.paths?.ignore ?? defaultIgnoreGlobs;
	const trumeTargets = new Map<string, string>();
	const trumeMethods = new Set<string>();
	const lockedTargets = new Map<string, string>();
	const checkLocked = (key: string) => {
		for (const entry of lockedEntries) {
			if (contains(entry.key, key) || contains(key, entry.key))
				lockedTargets.set(entry.key, entry.rel);
		}
	};
	const sourceTargets = new Map<string, string>();
	const phaseWriteTargets = new Map<string, string>();
	const reviewerWriteTargets = new Map<string, string>();
	const scopedTargets = new Set<string>();
	const dynamicTarget = /\$(?:[\w{(])|%[^%]+%|\x60/;
	const folderCommand = /^(?:mkdir|md|new-item)$/;
	// A test folder itself can be created or deleted, not just the files in it.
	const isTestPath = (rel: string, folderOp: boolean) =>
		matchesAnyGlob(rel, testGlobs) ||
		(folderOp && matchesAnyGlob(`${rel}/_`, testGlobs));
	const checkScope = (target: string, via?: string) => {
		if (ignoredTargets.has(target.toLowerCase())) return;
		const absolute = slashes(path.resolve(cwd, hostPath(target)));
		const key = compare(absolute);
		const rel = slashes(path.relative(root, absolute)) || ".";
		const allowed =
			contains(rootKey, key) &&
			!dynamicTarget.test(target) &&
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
	const isNonImplementerInCode =
		activeTask?.phase === "code" &&
		(options?.execution === "single"
			? subagent
			: !event.agentId || agentRole !== "implementer");
	const isReviewPhase = activeTask?.phase === "review";
	// Review freezes every path; a non-implementer in Code skips ignored ones.
	const frozenWrite = (rel: string) =>
		isReviewPhase ||
		(isNonImplementerInCode && !matchesAnyGlob(rel, ignoreGlobs));
	const guardsFeature = options?.feature?.route === "feature";
	const featureTargets = new Map<string, string>();
	const featureReasons = new Set<"outside" | "stray">();
	// Files entries may be folders or globs, so match each one, not a lookup.
	const owners = Object.entries(options?.otherTaskFiles ?? {}).map(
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
	const checkFeature = (rel: string, wholeFolder = false) => {
		if (rel && options?.needsCharacterization?.(rel))
			legacyTargets.set(compare(rel), rel);
		const owner =
			rel &&
			owners.find(
				([file]) =>
					plannedFile(compare(rel), [file]) ||
					(wholeFolder && ownsInside(rel, file)),
			)?.[1];
		if (owner) otherTaskTargets.set(compare(rel), `${rel} (${owner})`);
		const foundationFile =
			options?.foundationPending &&
			/^(?:.*\/)?(?:package\.json|(?:bun|uv|poetry|Cargo)\.lockb?|(?:pnpm-lock|yarn\.lock)\.ya?ml|package-lock\.json|yarn\.lock|pyproject\.toml|requirements[^/]*\.txt|go\.(?:mod|sum)|Cargo\.toml|(?:vite|vitest|jest)\.config\.[\w.]+)$/.test(
				rel,
			);
		const reason =
			rel &&
			!foundationFile &&
			featureWriteReason(rel, options?.feature, compare);
		if (!reason) return;
		featureTargets.set(compare(rel), rel);
		featureReasons.add(reason);
	};
	const loweredCommand = slashes(command ?? "").toLowerCase();
	const mentionsProtected =
		names.some((name) => loweredCommand.includes(name.toLowerCase())) ||
		projectSkillDirs.some((dir) => loweredCommand.includes(`${dir}/trume-`));
	const mentionsLocked = lockedNames.some((name) =>
		loweredCommand.includes(name.toLowerCase()),
	);

	// The main thread can save an improvement draft, including during review.
	const isOverlayDraft = (relKey: string, via = "") =>
		!event.agentId &&
		!readOnlyRole &&
		(/^\.trume\/overlay-drafts\/(?:skill|template)--[a-z0-9_-]+\.md$/.test(
			relKey,
		) ||
			(relKey === ".trume/overlay-drafts" &&
				/^(?:mkdir|md|new-item)$/.test(via)));

	const pathChecks: {
		target: string;
		via: string;
		dir?: string;
		isDelete?: boolean;
	}[] = [...writes, ...extraPathChecks];
	for (const { target, via, dir, isDelete } of pathChecks) {
		if (isInlineInterpreter(via)) {
			// Relative literals start where a previous cd left the script.
			const base = dir === undefined ? cwd : path.resolve(cwd, hostPath(dir));
			const homeDir = dir !== undefined && /^~(?:[/\\]|$)/.test(dir);
			for (const mention of inlineTargets(
				target,
				root,
				names,
				projectSkillDirs,
			)) {
				const display = slashes(
					path.relative(root, path.resolve(base, hostPath(mention))),
				);
				if (
					// Inline code mentions match case-insensitively on every OS.
					(!names.some((name) =>
						contains(name.toLowerCase(), display.toLowerCase()),
					) &&
						!isProtectedSkill(display.toLowerCase())) ||
					isOverlayDraft(compare(display))
				)
					continue;
				trumeTargets.set(compare(display), display);
				trumeMethods.add(via);
			}
			if (lockedNames.length && inlineWriteCall.test(target)) {
				for (const mention of inlineTargets(target, root, lockedNames)) {
					const absolute = slashes(path.resolve(cwd, hostPath(mention)));
					checkLocked(compare(absolute));
				}
			}
			const phaseRules =
				activeTask?.phase === "test" || isNonImplementerInCode || isReviewPhase;
			for (const literal of inlineWriteLiterals(target)) {
				const home =
					literal.startsWith("~") ||
					(homeDir && !path.isAbsolute(hostPath(literal)));
				const absolute = home
					? literal
					: slashes(path.resolve(base, hostPath(literal)));
				const key = compare(absolute);
				if (home || !contains(rootKey, key)) continue;
				const rel = slashes(path.relative(root, absolute));
				const relKey = compare(rel);
				const overlayDraft = isOverlayDraft(relKey);
				if (protectsPath(relKey, key, via) && !overlayDraft) {
					trumeTargets.set(relKey, rel);
					trumeMethods.add(via);
				}
				checkLocked(key);
				if (!overlayDraft) checkFeature(rel);
				if (!phaseRules || !rel) continue;
				if (activeTask?.phase === "test") {
					if (
						!matchesAnyGlob(rel, ignoreGlobs) &&
						!matchesAnyGlob(rel, testGlobs)
					)
						sourceTargets.set(relKey, rel);
				} else if (!(isReviewPhase && overlayDraft) && frozenWrite(rel)) {
					phaseWriteTargets.set(relKey, rel);
				}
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
		if (dynamicTarget.test(target)) {
			// ponytail: an unexpanded variable is only flagged when the command
			// names a protected path (e.g. D=.trume; echo x > $D/f); expanding
			// variables for real would need a shell evaluator.
			if (mentionsProtected) {
				const display = slashes(target);
				trumeTargets.set(compare(display), display);
				trumeMethods.add(via);
			}
			if (mentionsLocked) {
				const display = slashes(target);
				lockedTargets.set(compare(display), display);
			}
			continue;
		}
		if (/^~(?:[/\\]|$)/.test(target)) continue;

		const normalized = slashes(target);
		const absolute = slashes(path.resolve(cwd, hostPath(normalized)));
		const key = compare(absolute);
		const relative = slashes(path.relative(root, absolute));
		const relKey = compare(relative);
		const overlayDraft = isOverlayDraft(relKey, via);
		if (protectsPath(relKey, key, via) && !overlayDraft) {
			const display = relative || ".";
			trumeTargets.set(compare(display), display);
			trumeMethods.add(via);
			continue;
		}
		if (!contains(rootKey, key)) continue;
		const wholeGitWorktree = via === "git" && key === rootKey;
		if (!(wholeGitWorktree && (activeTask?.phase === "test" || isReviewPhase)))
			checkLocked(key);
		if (contains(rootKey, key)) {
			const rel = wholeGitWorktree ? "." : relative;
			if (!overlayDraft)
				checkFeature(rel, isDelete || /^(?:mv|move|move-item|git)$/.test(via));
			if (
				activeTask?.phase === "test" &&
				rel &&
				!isTestPath(rel, Boolean(isDelete) || folderCommand.test(via)) &&
				!matchesAnyGlob(rel, ignoreGlobs)
			) {
				sourceTargets.set(compare(rel), rel);
			}
			if (rel && !(isReviewPhase && overlayDraft) && frozenWrite(rel)) {
				phaseWriteTargets.set(compare(rel), rel);
			}
		}
	}

	// Deleting is writing too for the feature flow.
	if (guardsFeature || owners.length || options?.needsCharacterization) {
		for (const action of dangerousActions) {
			for (const target of action.targets) {
				const absolute = slashes(path.resolve(cwd, hostPath(target)));
				if (contains(rootKey, compare(absolute))) {
					checkFeature(slashes(path.relative(root, absolute)), true);
				}
			}
		}
		for (const target of patchDeletes) {
			checkFeature(
				slashes(path.relative(root, path.resolve(cwd, hostPath(target)))),
			);
		}
	}

	if (isNonImplementerInCode || isReviewPhase) {
		for (const action of dangerousActions) {
			for (const target of action.targets) {
				const absolute = slashes(path.resolve(cwd, hostPath(target)));
				const key = compare(absolute);
				if (!contains(rootKey, key)) continue;
				const rel = slashes(path.relative(root, absolute)) || ".";
				if (frozenWrite(rel)) phaseWriteTargets.set(compare(rel), rel);
			}
		}
	}

	// Also catch `find <dir> -delete` covering locked test files during code
	// phase, or production paths during test phase. Stop rechecks every locked
	// test hash, so a `git reset`/`git clean` that touches one fails there.
	if (lockedEntries.length) {
		for (const action of dangerousActions) {
			if (action.via !== "find") continue;
			for (const target of action.targets) {
				const absolute = slashes(path.resolve(cwd, hostPath(target)));
				const key = compare(absolute);
				checkLocked(key);
			}
		}
	}
	if (activeTask?.phase === "test") {
		for (const action of dangerousActions) {
			if (action.via !== "find") continue;
			for (const target of action.targets) {
				const absolute = slashes(path.resolve(cwd, hostPath(target)));
				const key = compare(absolute);
				if (!contains(rootKey, key)) continue;
				const rel = slashes(path.relative(root, absolute));
				if (!rel) {
					sourceTargets.set(compare("."), ".");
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

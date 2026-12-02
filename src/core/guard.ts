import { tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { appliedVersionFile } from "./changelog.ts";
import type { HookDecision, HookEvent } from "./event.ts";
import { explainRisk, type RiskSummary } from "./explain.ts";
import { feedbackFile } from "./feedback.ts";
import { configuredTestCommand, parseTestCommandArgs } from "./foundation.ts";
import { handoffFile } from "./hygiene.ts";
import { digestedFiles } from "./inputs.ts";
import {
	isInstallAsset,
	isProjectSkillPath,
	skillDirs,
	vendorDir,
} from "./install-paths.ts";
import {
	designFiles,
	inputIndex,
	inputsDirectory,
	isLegacyFeature,
	legacyDocuments,
	stagePath,
	workspaceDirectory,
} from "./layout.ts";
import {
	matchesExpectedModel,
	resolveAgentRole,
	roleModel,
	subagentCall,
} from "./models.ts";
import {
	defaultClis,
	defaultIgnoreGlobs,
	defaultModels,
	defaultTestGlobs,
	type ModelsConfig,
	matchesAnyGlob,
	type ProjectConfig,
	plannedFile,
} from "./project.ts";
import {
	type DangerousAction,
	inlineWritePaths,
	isInlineInterpreter,
	isPlainCommandList,
	isSoleCommand,
	shellArguments,
	shellDangerousActions,
	shellGhPrActions,
	shellWriteTargets,
	trumeInvocations,
} from "./shell.ts";
import { isClosingTask, type RuntimeState, type TaskState } from "./state.ts";
import type { HookCli } from "./types.ts";
import { workflowFile } from "./workflow.ts";
import {
	approvalArgs,
	approvalTarget,
	hasDocumentReview,
	needsUserAnswer,
} from "./workflow-commands.ts";

export type GuardCategory =
	| RiskSummary["kind"]
	| "trume-command"
	| "locked-test"
	| "readonly-repository"
	| "task-guard"
	| "reviewer-readonly"
	| "model-mismatch"
	| "pr-review-gate";

export type GuardOptions = {
	clis?: readonly HookCli[];
	readOnly?: readonly string[];
	isNativePrompted?: (action: DangerousAction) => boolean;
	task?: TaskState;
	paths?: { tests: readonly string[]; ignore: readonly string[] };
	models?: ModelsConfig;
	feature?: RuntimeState["feature"];
	state?: RuntimeState;
	testConfig?: ProjectConfig;
	execution?: "single" | "multi";
	foundationPending?: boolean;
	// execution: multi: files of other running tasks (path -> task id).
	otherTaskFiles?: Record<string, string>;
	needsCharacterization?: (path: string) => boolean;
};

const featureDocFiles = new Set<string>(Object.values(legacyDocuments));
const designDocFiles = new Set(designFiles);
const featureDocSteps = new Set([
	"research",
	"grill",
	"spec",
	"design",
	"plan",
]);

// Why the feature flow refuses a write: before Implement only trume/ may
// change; inside the feature folder only the flow's own files may exist.
// `fold` matches the filesystem's case rule: on Windows `Trume/` is `trume/`.
function featureWriteReason(
	path: string,
	feature: RuntimeState["feature"],
	fold: (value: string) => string = (value) => value,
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
	if (isLegacyFeature(feature) && feature.dir && under(feature.dir)) {
		const name = fold(path.slice(feature.dir.length + 1));
		if (
			![...featureDocFiles].some((doc) => fold(doc) === name) &&
			!name.startsWith("tasks/")
		) {
			return "stray";
		}
	}
	return undefined;
}

export type GuardDecision =
	| Extract<HookDecision, { type: "allow" }>
	| (Extract<HookDecision, { type: "ask" | "block" }> & {
			category: GuardCategory;
			targets: string[];
			command?: string;
			requiresAuthorization?: true;
	  });

const protectedPaths = [
	".trume",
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

const promptCommands = new Set([
	"init",
	"agents",
	"resume",
	"override",
	"done",
	"revise",
	// The user asks for an overlay improvement and decides to reject one.
	"improve",
	"reject",
]);

export function needsPrompt(
	args: readonly string[],
	state: Pick<RuntimeState, "task" | "feature">,
	testConfig?: ProjectConfig,
): boolean {
	const [verb = "", next] = args;
	switch (verb) {
		case "approve":
			return ["design", "cutover"].includes(
				approvalArgs(args.slice(1))[0] ?? "",
			);
		case "overlay":
			return next === "apply" || next === "rollback";
		case "config": {
			const parsed = parseTestCommandArgs(args.slice(1));
			return Boolean(
				testConfig &&
					parsed &&
					configuredTestCommand(testConfig, parsed.target),
			);
		}
		case "inputs":
			return next === "digest";
		case "feature":
		case "fix":
			return Boolean(
				(state.feature && state.feature.phase !== "closed") ||
					(state.task && state.task.phase !== "done"),
			);
		default:
			return promptCommands.has(verb);
	}
}

const ignoredTargets = new Set(["/dev/null", "$null", "nul", "&1", "&2"]);

const slashes = (path: string) => path.replaceAll("\\", "/");
const escapePattern = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function contains(parent: string, path: string): boolean {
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
const outsidePath = /^(?:[A-Za-z]:\/|\/|~\/|\.\.\/)/;

// Absolute, home or parent-relative write targets in inline code.
function inlineOutsidePaths(code: string): string[] {
	return inlineWritePaths(code)
		.map(slashes)
		.filter((path) => outsidePath.test(path) && path !== "/dev/null");
}

function inlineWriteLiterals(code: string): string[] {
	return inlineWritePaths(code)
		.map(slashes)
		.filter((path) => Boolean(path) && path !== "/dev/null");
}

function shellCommand(input: unknown): string | undefined {
	if (
		typeof input === "object" &&
		input !== null &&
		"command" in input &&
		typeof input.command === "string"
	) {
		return input.command;
	}
}

function askDecision(
	risk: RiskSummary,
	targets: string[],
	fallbackDeny: boolean,
	step: string,
	command?: string,
): GuardDecision {
	return {
		type: "ask",
		category: risk.kind,
		targets,
		...(command !== undefined && { command }),
		reason: explainRisk(risk, fallbackDeny, step),
	};
}

export function guard(
	event: HookEvent,
	projectRoot: string,
	options?: GuardOptions,
): GuardDecision {
	if (event.kind !== "tool-pre") return { type: "allow" };

	const { cli, cwd, tool } = event;
	const fallbackDeny = cli === "codex";
	const models = options?.models ?? defaultModels;
	const agentRole = resolveAgentRole(
		event.agentType,
		projectRoot,
		cli,
		options?.clis ? { clis: options.clis } : undefined,
	);
	// Reviewer and debugger only read; Codex read-only sandboxes still let
	// apply_patch through, so the hook enforces it.
	const readOnlyRole = agentRole === "reviewer" || agentRole === "debugger";
	const command = tool.kind === "shell" ? shellCommand(tool.input) : undefined;
	// Codex prompt rules match only plain command lists.
	const isNativePrompted =
		command !== undefined && isPlainCommandList(command)
			? options?.isNativePrompted
			: undefined;
	const dangerousActions =
		command !== undefined ? shellDangerousActions(command) : [];
	const ghPrActions = command !== undefined ? shellGhPrActions(command) : [];

	const writes =
		command !== undefined
			? shellWriteTargets(command)
			: tool.kind === "patch"
				? tool.writes.map((target) => ({ target, via: "apply_patch" }))
				: tool.kind === "write" || tool.kind === "edit"
					? tool.writes.map((target) => ({ target, via: tool.name }))
					: [];

	// Every delete target (git rm, find -delete, nested scripts) gets the same
	// locked-test and trume-system checks as a write.
	const extraPathChecks = dangerousActions.flatMap((action) =>
		action.category === "delete"
			? action.targets.map((target) => ({
					target,
					via: action.via,
					isDelete: true,
				}))
			: [],
	);

	const patchDeletes = tool.kind === "patch" ? (tool.deletes ?? []) : [];
	// A blocked task still guards its locked tests until the user resumes it.
	const activeTask =
		options?.task && options.task.phase !== "done" ? options.task : undefined;
	const invocations = command === undefined ? [] : trumeInvocations(command);
	const state = options?.state ?? {
		attempts: {},
		feature: options?.feature,
		task: options?.task,
	};
	const step = (
		activeTask?.phase ??
		state.feature?.phase ??
		"setup"
	).toUpperCase();
	const blockDecision = (
		category: GuardCategory,
		targets: string[],
		rule: string,
		next: string,
	): Extract<GuardDecision, { type: "block" | "ask" }> => ({
		type: "block",
		category,
		targets,
		...(command !== undefined && { command }),
		reason: `trume: ${step} — ${rule}\nNext: ${next}`,
	});
	const userPrompt =
		event.sessionId && Object.hasOwn(state.userPrompts ?? {}, event.sessionId);
	const subagent = Boolean(event.agentId || event.agentType || agentRole);
	const isSimplifyPhase = activeTask?.phase === "simplify";
	const canSimplify =
		isSimplifyPhase &&
		(options?.execution === "multi" ? agentRole === "simplifier" : !subagent);
	const needsTester =
		activeTask?.phase === "test" &&
		options?.execution === "multi" &&
		agentRole !== "tester";
	const scopedRole =
		isSimplifyPhase || agentRole === "simplifier"
			? "simplifier"
			: needsTester || agentRole === "tester"
				? "tester"
				: agentRole === "planner"
					? "planner"
					: undefined;
	const commandBlock = invocations
		.map(
			(
				args,
			):
				| {
						verb: string;
						reason: string;
						next: string;
						requiresAuthorization?: true;
				  }
				| undefined => {
				const [verb = ""] = args;
				// Reviewer and debugger may only look: any other trume command
				// changes state or files.
				const readOnlyTrume =
					verb === "status" ||
					verb === "doctor" ||
					verb === "--version" ||
					verb === "--help" ||
					verb === "-h" ||
					(verb === "task" && args[1] === "status") ||
					(verb === "overlay" && args[1] === "show");
				if (readOnlyRole && !readOnlyTrume)
					return {
						verb,
						reason: "Reviewer and debugger runs are read-only.",
						next: "Report what should change in your final answer; the main agent runs the command.",
					};
				if (
					needsPrompt(args, state, options?.testConfig) &&
					(!userPrompt || subagent)
				)
					return {
						verb,
						reason:
							"This command requires the main agent to act in the user's turn.",
						next: needsUserAnswer,
						requiresAuthorization: true,
					};
				if (
					verb === "upgrade" ||
					// A task that passed review but is not closed yet still holds
					// its test locks: `task reopen-test` would drop them.
					(verb === "task" &&
						(activeTask || isClosingTask(options?.task, state.feature)) &&
						args[1] !== "status")
				)
					return {
						verb,
						reason: "This command needs the project operator.",
						next: "Explain the change needed and continue the current workflow step.",
					};
				if (
					verb === "approve" &&
					["baseline", "spec", "overlay"].includes(
						approvalArgs(args.slice(1))[0] ?? "",
					)
				) {
					const target = approvalTarget(args.slice(1), state);
					// A malformed overlay approval has nothing to review: let the
					// CLI report its usage error.
					const malformed =
						!target && approvalArgs(args.slice(1))[0] === "overlay";
					// The review is checked now, before the shell line runs: any
					// other command on the line could change the document first.
					if (command !== undefined && !isSoleCommand(command))
						return {
							verb,
							requiresAuthorization: true,
							reason: "Approval must run as its own command.",
							next: "Run the trume approve command alone, with nothing before or after it on the line.",
						};
					if (
						subagent ||
						(!target && !malformed) ||
						(target && !hasDocumentReview(projectRoot, state, target))
					)
						return {
							verb,
							requiresAuthorization: true,
							reason:
								"Approval requires a passing review of the current version.",
							next: `The main agent must run the independent reviewer on ${target ?? "the document"} and get VERDICT: pass for the current version first.`,
						};
				}
				return undefined;
			},
		)
		.find((result) => result !== undefined);

	const codexExpectedModel =
		cli === "codex" && agentRole !== undefined
			? roleModel(models, "codex", agentRole)
			: undefined;
	const codexModelMismatch =
		codexExpectedModel !== undefined &&
		(!event.model ||
			!matchesExpectedModel("codex", codexExpectedModel, event.model));

	let claudeSpawnMismatch:
		| { expected: string; actual: string; target: string }
		| undefined;
	let claudeBackgroundSpawn: string | undefined;
	if (
		cli === "claude" &&
		tool.name === "Agent" &&
		typeof tool.input === "object" &&
		tool.input !== null
	) {
		const rawInput = tool.input as Record<string, unknown>;
		const subagentType =
			typeof rawInput.subagent_type === "string"
				? rawInput.subagent_type
				: undefined;
		const requestedModel =
			typeof rawInput.model === "string" ? rawInput.model.trim() : "";
		const targetRole = resolveAgentRole(
			subagentType,
			projectRoot,
			cli,
			options?.clis ? { clis: options.clis } : undefined,
		);
		if (targetRole !== undefined && rawInput.run_in_background === true) {
			claudeBackgroundSpawn = subagentType ?? targetRole;
		}
		if (targetRole !== undefined && requestedModel.length > 0) {
			const expected = roleModel(models, "claude", targetRole);
			if (!matchesExpectedModel("claude", expected, requestedModel)) {
				claudeSpawnMismatch = {
					expected,
					actual: requestedModel,
					target: subagentType ?? targetRole,
				};
			}
		}
	}

	const scopedShellWrites =
		command !== undefined &&
		(scopedRole ||
			readOnlyRole ||
			options?.readOnly?.length ||
			dangerousActions.some((action) => action.category === "delete") ||
			/\bgit\b/i.test(command))
			? shellWriteTargets(command, true)
			: [];
	const shellPathChecks = scopedShellWrites.map(({ target }) => target);

	if (
		!shellPathChecks.length &&
		!writes.length &&
		!extraPathChecks.length &&
		!dangerousActions.length &&
		!patchDeletes.length &&
		!commandBlock &&
		!options?.state &&
		!ghPrActions.length &&
		!codexModelMismatch &&
		!claudeSpawnMismatch &&
		!claudeBackgroundSpawn
	) {
		return { type: "allow" };
	}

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
	const originalInput = (target: string, includeFolder: boolean) => {
		const relative = compare(
			slashes(path.relative(root, path.resolve(cwd, hostPath(target)))),
		);
		const directory = compare(inputsDirectory);
		return (
			contains(directory, relative) &&
			(includeFolder || relative !== directory) &&
			relative !== compare(inputIndex) &&
			relative !== compare(`${inputsDirectory}/README.md`)
		);
	};
	const readPaths =
		tool.kind === "read" &&
		typeof tool.input === "object" &&
		tool.input !== null
			? Object.values(tool.input).filter(
					(value): value is string => typeof value === "string",
				)
			: command === undefined
				? []
				: shellArguments(command);
	const initialInputs =
		state.feature &&
		["grill", "research", "spec", "design"].includes(state.feature.phase)
			? (state.feature.initialInputFiles ?? [])
			: [];
	// Grep on the inputs folder reads every original in it.
	const possibleInputs = readPaths.filter((target) =>
		originalInput(target, tool.name === "Grep"),
	);
	const indexed =
		possibleInputs.length && initialInputs.length
			? digestedFiles(projectRoot)
			: new Set<string>();
	const refresh = state.inputDigestSession === event.sessionId && userPrompt;
	const readDenied = refresh
		? []
		: possibleInputs.filter((target) => {
				const relative = slashes(
					path.relative(
						path.resolve(root, inputsDirectory),
						path.resolve(cwd, hostPath(target)),
					),
				);
				return !initialInputs.some(
					(file) => compare(file) === compare(relative) && !indexed.has(file),
				);
			});
	if (options?.state && readDenied.length) {
		return blockDecision(
			"readonly-repository",
			readDenied,
			"Original inputs are read-only after digestion.",
			"Use the input digests and backlog. To refresh originals, ask the user in plain words and run trume inputs digest in the turn where they ask for it.",
		);
	}
	const inputTargets = [
		...patchDeletes,
		...shellPathChecks,
		...writes.flatMap(({ target, via }) =>
			isInlineInterpreter(via) ? inlineWritePaths(target) : [target],
		),
	].filter((target) => {
		const absolute = slashes(path.resolve(cwd, hostPath(target)));
		if (!contains(rootKey, compare(absolute))) return false;
		const relative = compare(slashes(path.relative(root, absolute)));
		return (
			relative !== compare(inputIndex) &&
			contains(compare(inputsDirectory), relative)
		);
	});
	if (inputTargets.length)
		return blockDecision(
			"readonly-repository",
			[...new Set(inputTargets)],
			`Input documents in ${inputsDirectory}/ belong to the user.`,
			`Record digests in ${inputIndex}.`,
		);
	if (options?.readOnly?.length) {
		const repositoryWrites =
			command !== undefined
				? shellPathChecks
				: [...tool.writes, ...patchDeletes];
		const repositories = (options?.readOnly ?? []).map((repo) =>
			compare(slashes(path.resolve(root, slashes(repo)))),
		);
		const targets = new Set<string>();
		for (const target of repositoryWrites) {
			if (ignoredTargets.has(target.toLowerCase())) continue;
			const absolute = slashes(path.resolve(cwd, hostPath(target)));
			const key = compare(absolute);
			if (
				repositories.some((repo) => contains(repo, key) || contains(key, repo))
			) {
				targets.add(slashes(path.relative(root, absolute)) || ".");
			}
		}
		if (targets.size) {
			return blockDecision(
				"readonly-repository",
				[...targets],
				`This write would change a repository listed under readOnly in trume/project.yaml (${[...targets].join(", ")}).`,
				"Put migration changes in the target repository.",
			);
		}
	}
	const feedbackKey = compare(slashes(path.resolve(root, feedbackFile)));
	const modifiesFeedback = [
		...patchDeletes,
		...shellPathChecks,
		...writes.flatMap(({ target, via }) =>
			isInlineInterpreter(via) ? inlineWritePaths(target) : [target],
		),
	].some((target) => {
		const key = compare(slashes(path.resolve(cwd, hostPath(target))));
		return (
			key !== rootKey && contains(rootKey, key) && contains(key, feedbackKey)
		);
	});
	if (modifiesFeedback) {
		return blockDecision(
			"trume-system",
			[feedbackFile],
			`${feedbackFile} is append-only.`,
			'Use trume feedback "<text>".',
		);
	}
	const clis = options?.clis ?? defaultClis;
	const names = [
		...protectedPaths,
		...clis.flatMap((host) => protectedCliPaths[host]),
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
	const simplifyKeys = new Set(
		(activeTask?.simplifySnapshot ?? []).map((file) =>
			compare(slashes(path.resolve(root, file))),
		),
	);
	// Both CLIs already allow writes to the OS temp directory (measured
	// 2026-11-24), so writing there is not an outside-the-project risk.
	const tempKeys = [
		tmpdir(),
		process.env.TEMP,
		process.env.TMP,
		process.env.TMPDIR,
	]
		.filter((dir): dir is string => Boolean(dir))
		.map((dir) => compare(slashes(path.resolve(dir))))
		.filter((temp) => !contains(temp, rootKey));
	const insideAllowed = (key: string) =>
		contains(rootKey, key) || tempKeys.some((temp) => contains(temp, key));

	const trumeTargets = new Map<string, string>();
	const trumeMethods = new Set<string>();
	const outsideTargets = new Map<string, string>();
	const outsideMethods = new Set<string>();
	const lockedTargets = new Map<string, string>();
	const sourceTargets = new Map<string, string>();
	const phaseWriteTargets = new Map<string, string>();
	const reviewerWriteTargets = new Map<string, string>();
	const scopedTargets = new Set<string>();
	const dynamicTarget = /\$(?:[\w{(])|%[^%]+%|\x60/;
	const checkScope = (target: string, via?: string) => {
		if (ignoredTargets.has(target.toLowerCase())) return;
		const absolute = slashes(path.resolve(cwd, hostPath(target)));
		const key = compare(absolute);
		const rel = slashes(path.relative(root, absolute)) || ".";
		if (isSimplifyPhase) {
			for (const entry of lockedEntries) {
				if (contains(entry.key, key) || contains(key, entry.key)) {
					lockedTargets.set(entry.key, entry.rel);
				}
			}
		}
		const allowed =
			contains(rootKey, key) &&
			!dynamicTarget.test(target) &&
			!/^~(?:[/\\]|$)/.test(target) &&
			(scopedRole === "simplifier"
				? canSimplify && simplifyKeys.has(key)
				: scopedRole === "planner"
					? contains(workspaceDirectory, compare(rel))
					: !needsTester &&
						activeTask?.phase === "test" &&
						(matchesAnyGlob(rel, testGlobs) ||
							(/^(?:mkdir|md|new-item)$/.test(via ?? "") &&
								matchesAnyGlob(`${rel}/_`, testGlobs))));
		if (!allowed) scopedTargets.add(rel);
	};
	if (scopedRole) {
		if (command === undefined) {
			for (const target of [...tool.writes, ...patchDeletes])
				checkScope(target);
		} else {
			for (const { target, via } of scopedShellWrites) checkScope(target, via);
		}
		for (const action of dangerousActions) {
			if (
				action.category === "git-destructive" ||
				action.category === "inline-delete"
			) {
				scopedTargets.add(action.detail);
			}
		}
	}
	if (readOnlyRole) {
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
	const guardsFeature = options?.feature?.route === "feature";
	const featureTargets = new Map<string, string>();
	const featureReasons = new Set<"outside" | "stray">();
	// Files entries may be folders or globs, so match each one, not a lookup.
	const owners = Object.entries(options?.otherTaskFiles ?? {}).map(
		([file, task]) => [compare(slashes(file)), task] as const,
	);
	const otherTaskTargets = new Map<string, string>();
	const legacyTargets = new Map<string, string>();
	const checkFeature = (rel: string) => {
		if (rel && options?.needsCharacterization?.(rel))
			legacyTargets.set(compare(rel), rel);
		const owner =
			rel && owners.find(([file]) => plannedFile(compare(rel), [file]))?.[1];
		if (owner) otherTaskTargets.set(compare(rel), `${rel} (${owner})`);
		const foundationFile =
			options?.foundationPending &&
			options.feature?.phase === "grill" &&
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

	const pathChecks: { target: string; via: string; isDelete?: boolean }[] = [
		...writes,
		...extraPathChecks,
	];
	for (const { target, via, isDelete } of pathChecks) {
		if (isInlineInterpreter(via)) {
			for (const mention of inlineTargets(
				target,
				root,
				names,
				projectSkillDirs,
			)) {
				const display = slashes(
					path.relative(root, path.resolve(cwd, hostPath(mention))),
				);
				if (
					// Inline code mentions match case-insensitively on every OS.
					!names.some((name) =>
						contains(name.toLowerCase(), display.toLowerCase()),
					) &&
					!isProtectedSkill(display.toLowerCase())
				)
					continue;
				trumeTargets.set(compare(display), display);
				trumeMethods.add(via);
			}
			for (const literal of inlineOutsidePaths(target)) {
				if (literal.startsWith("~")) {
					outsideTargets.set(compare(literal), literal);
					outsideMethods.add(via);
					continue;
				}
				const absolute = slashes(path.resolve(cwd, hostPath(literal)));
				if (insideAllowed(compare(absolute))) continue;
				outsideTargets.set(compare(absolute), absolute);
				outsideMethods.add(via);
			}
			if (lockedNames.length && inlineWriteCall.test(target)) {
				for (const mention of inlineTargets(target, root, lockedNames)) {
					const absolute = slashes(path.resolve(cwd, hostPath(mention)));
					const key = compare(absolute);
					for (const entry of lockedEntries) {
						if (contains(entry.key, key) || contains(key, entry.key)) {
							lockedTargets.set(entry.key, entry.rel);
						}
					}
				}
			}
			const phaseRules =
				activeTask?.phase === "test" || isNonImplementerInCode || isReviewPhase;
			if (
				phaseRules ||
				guardsFeature ||
				owners.length ||
				options?.needsCharacterization
			) {
				for (const literal of inlineWriteLiterals(target)) {
					if (literal.startsWith("~")) continue;
					const absolute = slashes(path.resolve(cwd, hostPath(literal)));
					const key = compare(absolute);
					if (!contains(rootKey, key)) continue;
					const rel = slashes(path.relative(root, absolute));
					checkFeature(rel);
					if (!phaseRules) continue;
					if (activeTask?.phase === "test") {
						if (
							rel &&
							!matchesAnyGlob(rel, testGlobs) &&
							!matchesAnyGlob(rel, ignoreGlobs)
						) {
							sourceTargets.set(compare(rel), rel);
						}
					} else if (rel && !matchesAnyGlob(rel, ignoreGlobs)) {
						phaseWriteTargets.set(compare(rel), rel);
					}
				}
			}
			if (readOnlyRole && inlineWriteCall.test(target)) {
				reviewerWriteTargets.set(compare(via), via);
			}
			continue;
		}
		if (ignoredTargets.has(target.toLowerCase())) continue;
		if (readOnlyRole) {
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
		if (/^~(?:[/\\]|$)/.test(target)) {
			const display = slashes(target);
			outsideTargets.set(compare(display), display);
			outsideMethods.add(via);
			continue;
		}

		const normalized = slashes(target);
		const absolute = slashes(path.resolve(cwd, hostPath(normalized)));
		const key = compare(absolute);
		const rel = compare(slashes(path.relative(root, absolute)));
		const matchesProtected =
			isProtectedSkill(rel) ||
			(via !== "git" &&
				Boolean(rel) &&
				projectSkillDirs.some((dir) => contains(rel, dir))) ||
			protectedAbsolute.some(
				(name) =>
					contains(name, key) ||
					// Whole-project targets (`rm -rf .`, `git checkout -- .`, `git restore .`)
					// and ancestors (`rm -rf ..`) are classified as delete/git-destructive/outside
					// (and checked against lockedTests), not as targeted trume-system edits.
					(via !== "git" &&
						key !== rootKey &&
						contains(rootKey, key) &&
						contains(key, name)),
			);
		if (matchesProtected) {
			const display = slashes(path.relative(root, absolute)) || ".";
			trumeTargets.set(compare(display), display);
			trumeMethods.add(via);
			continue;
		}
		if (!insideAllowed(key)) {
			const display = path.isAbsolute(target)
				? absolute
				: slashes(path.relative(root, absolute)) || absolute;
			outsideTargets.set(compare(display), display);
			outsideMethods.add(via);
			continue;
		}
		if (lockedEntries.length) {
			for (const entry of lockedEntries) {
				if (contains(entry.key, key) || contains(key, entry.key)) {
					lockedTargets.set(entry.key, entry.rel);
				}
			}
		}
		if (contains(rootKey, key)) {
			const rel = slashes(path.relative(root, absolute));
			checkFeature(rel);
			if (
				activeTask?.phase === "test" &&
				rel &&
				!matchesAnyGlob(rel, testGlobs) &&
				!matchesAnyGlob(rel, ignoreGlobs) &&
				// A deleted test folder is checked with the delete actions below.
				!(isDelete && matchesAnyGlob(`${rel}/_`, testGlobs))
			) {
				sourceTargets.set(compare(rel), rel);
			}
			// The main thread can save a handoff or an improvement draft during review.
			const overlayDraft =
				!event.agentId &&
				!readOnlyRole &&
				(/^trume\/overlay-drafts\/(?:skill|template)--[a-z0-9_-]+\.md$/.test(
					compare(rel),
				) ||
					(compare(rel) === "trume/overlay-drafts" &&
						/^(?:mkdir|md|new-item)$/.test(via)));
			if (isReviewPhase && rel && rel !== handoffFile && !overlayDraft) {
				phaseWriteTargets.set(compare(rel), rel);
			} else if (
				isNonImplementerInCode &&
				rel &&
				!matchesAnyGlob(rel, ignoreGlobs)
			) {
				phaseWriteTargets.set(compare(rel), rel);
			}
		}
	}

	// Deleting is writing too for the feature flow.
	if (guardsFeature || owners.length || options?.needsCharacterization) {
		for (const action of dangerousActions) {
			if (action.category !== "delete") continue;
			for (const target of action.targets) {
				const absolute = slashes(path.resolve(cwd, hostPath(target)));
				if (contains(rootKey, compare(absolute))) {
					checkFeature(slashes(path.relative(root, absolute)));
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
			if (action.category === "delete") {
				for (const target of action.targets) {
					const absolute = slashes(path.resolve(cwd, hostPath(target)));
					const key = compare(absolute);
					if (!contains(rootKey, key)) continue;
					const rel = slashes(path.relative(root, absolute)) || ".";
					if (isReviewPhase || !matchesAnyGlob(rel, ignoreGlobs)) {
						phaseWriteTargets.set(compare(rel), rel);
					}
				}
			} else if (action.category === "inline-delete") {
				phaseWriteTargets.set(compare(action.detail), action.detail);
			}
		}
	}

	// Also catch `find <dir> -delete` and `git reset`/`git clean` covering
	// locked test files during code phase, or production paths during test phase.
	if (lockedEntries.length) {
		for (const action of dangerousActions) {
			if (action.category === "delete" && action.via === "find") {
				for (const target of action.targets) {
					const absolute = slashes(path.resolve(cwd, hostPath(target)));
					const key = compare(absolute);
					for (const entry of lockedEntries) {
						if (contains(entry.key, key) || contains(key, entry.key)) {
							lockedTargets.set(entry.key, entry.rel);
						}
					}
				}
			} else if (
				action.category === "git-destructive" &&
				/^git (?:reset|clean)\b/.test(action.detail)
			) {
				for (const entry of lockedEntries) {
					lockedTargets.set(entry.key, entry.rel);
				}
			}
		}
	}
	if (activeTask?.phase === "test") {
		for (const action of dangerousActions) {
			if (action.category !== "delete" || action.via !== "find") continue;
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

	// trume's own files fall under the system gate first: a shadowed tdd gate
	// must not let a scoped subagent write them.
	if (
		scopedTargets.size &&
		!lockedTargets.size &&
		!trumeTargets.size &&
		!readOnlyRole
	) {
		const targets = [...scopedTargets];
		const scope =
			scopedRole === "simplifier"
				? "Only the assigned green product files may be edited during SIMPLIFY."
				: scopedRole === "tester"
					? `Only ${subagentCall(cli, "tester", models)} may write test files during this TEST step.`
					: `The planner may write only within ${workspaceDirectory}/.`;
		return blockDecision(
			"task-guard",
			targets,
			`${scope} Blocked targets: ${targets.join(", ")}.`,
			"Keep changes within the assigned role and step.",
		);
	}
	// Priority 1: trume-system
	if (trumeTargets.size) {
		const targets = [...trumeTargets.values()];
		if (
			targets.some(
				(target) =>
					compare(target) === compare(workflowFile) ||
					isInstallAsset(compare(target)),
			)
		)
			return blockDecision(
				"trume-system",
				targets,
				`Direct changes to installed trume files are blocked (${targets.join(", ")}).`,
				"Explain the needed update to the project operator. These files are generated by trume upgrade.",
			);
		if (
			trumeMethods.has("truncate") ||
			targets.some((target) => contains(".trume/overlays", compare(target)))
		)
			return blockDecision(
				"trume-system",
				targets,
				`Direct changes to protected files are blocked (${targets.join(", ")}).`,
				"Use the matching command in trume/WORKFLOW.md.",
			);
		return askDecision(
			{
				kind: "trume-system",
				targets,
				via: [...trumeMethods].join(", "),
			},
			targets,
			fallbackDeny,
			step,
			command,
		);
	}

	// Priority 2: outside-workspace
	if (outsideTargets.size) {
		const targets = [...outsideTargets.values()];
		return askDecision(
			{
				kind: "outside-workspace",
				targets,
				via: [...outsideMethods].join(", "),
			},
			targets,
			fallbackDeny,
			step,
			command,
		);
	}

	// Priority 3: workflow command authorization
	if (commandBlock) {
		const name = `trume ${commandBlock.verb}`;
		return {
			...blockDecision(
				"trume-command",
				[name],
				commandBlock.reason,
				commandBlock.next,
			),
			...(commandBlock.requiresAuthorization && {
				requiresAuthorization: true as const,
			}),
		};
	}

	if (codexModelMismatch && codexExpectedModel !== undefined) {
		return blockDecision(
			"model-mismatch",
			[event.agentType ?? "subagent"],
			`Subagent ${event.agentType} runs model "${event.model ?? "(unknown)"}", not the model "${codexExpectedModel}" that trume/project.yaml requires (fail-closed, no fallback).`,
			"Start a fresh subagent with the configured role and model.",
		);
	}
	if (claudeSpawnMismatch) {
		return blockDecision(
			"model-mismatch",
			[claudeSpawnMismatch.target],
			`Subagent ${claudeSpawnMismatch.target} was called with model "${claudeSpawnMismatch.actual}", not the model "${claudeSpawnMismatch.expected}" that trume/project.yaml requires (fail-closed).`,
			"Drop the model parameter so the agent's own setting applies.",
		);
	}
	if (claudeBackgroundSpawn) {
		return blockDecision(
			"task-guard",
			[claudeBackgroundSpawn],
			"trume role agents must run in the foreground so the check stays in step.",
			`Call subagent ${claudeBackgroundSpawn} in the foreground without run_in_background: true.`,
		);
	}

	// Priority 5: reviewer-readonly (strict read-only across both CLIs)
	if (
		readOnlyRole &&
		(reviewerWriteTargets.size > 0 ||
			patchDeletes.length > 0 ||
			dangerousActions.length > 0)
	) {
		const targets = [
			...new Set([
				...reviewerWriteTargets.values(),
				...patchDeletes,
				...dangerousActions.map((a) => a.via),
			]),
		];
		return blockDecision(
			"reviewer-readonly",
			targets,
			`The subagent ${agentRole} (${event.agentType}) is read-only and may not write or delete files (${targets.join(", ")}).`,
			`${agentRole === "reviewer" ? "Give your result with VERDICT: pass or VERDICT: fail" : "Report the cause, evidence and smallest fix"} in your final answer.`,
		);
	}

	// Priority 6: locked test files while a task holds them (hard block, no user prompt)
	if (lockedTargets.size) {
		const targets = [...lockedTargets.values()];
		const holder = activeTask
			? `at step ${activeTask.phase.toUpperCase()} of task ${activeTask.id}`
			: "while their task is parked or finishing";
		return blockDecision(
			"locked-test",
			targets,
			`Locked test files (${targets.join(", ")}) may not be edited or deleted ${holder}.`,
			"Fix the product code. If the test is wrong, explain why in plain words and use the reopen-test workflow after user direction.",
		);
	}

	// Priority 7: task-guard (another running task's files, the feature flow,
	// then test / code / review rules)
	if (otherTaskTargets.size) {
		const targets = [...otherTaskTargets.values()];
		return blockDecision(
			"task-guard",
			targets,
			`These files belong to another task running in parallel (${targets.join(", ")}).`,
			"Write only this task's files, wait until the other task is merged, or change Files in the plan.",
		);
	}
	if (featureTargets.size && options?.feature) {
		const { id, phase } = options.feature;
		const targets = [...featureTargets.values()];
		return blockDecision(
			"task-guard",
			targets,
			featureReasons.has("outside")
				? `Feature ${id} is at step ${phase.toUpperCase()}, before Implement, so only ${workspaceDirectory}/ may be written (${targets.join(", ")}).`
				: isLegacyFeature(options.feature)
					? `Only the workflow files in ${options.feature.dir} (${[...featureDocFiles].join(", ")}), tasks/, and assigned DESIGN mockups may be written.`
					: `Only the assigned design documents and mockups in ${stagePath(options.feature, "design")} may be written during DESIGN.`,
			"Finish the current step using its stage files in trume/WORKFLOW.md.",
		);
	}
	if (sourceTargets.size && activeTask) {
		const targets = [...sourceTargets.values()];
		return blockDecision(
			"task-guard",
			targets,
			`Task ${activeTask.id} is at step TEST — only test files may be created or edited, not product code (${targets.join(", ")}).`,
			"Write the requirement tests, run them red, then stop so trume can lock them.",
		);
	}
	if (legacyTargets.size) {
		const targets = [...legacyTargets.values()];
		return blockDecision(
			"task-guard",
			targets,
			`Inherited source requires a passing characterization test before editing (${targets.join(", ")}).`,
			"Add a trume-characterizes comment for each covered source file, run the test on the existing behavior and stop for verification. Restore a missing inventory with trume init --mode inherit.",
		);
	}
	if (phaseWriteTargets.size && activeTask) {
		const targets = [...phaseWriteTargets.values()];
		if (activeTask.phase === "review") {
			return blockDecision(
				"task-guard",
				targets,
				`Task ${activeTask.id} is at step REVIEW — files are frozen (${targets.join(", ")}).`,
				`Call ${subagentCall(cli, "reviewer", models)} to review.`,
			);
		}
		if (activeTask.phase === "code") {
			return blockDecision(
				"task-guard",
				targets,
				`Task ${activeTask.id} is at step CODE — the main thread may not edit code directly (${targets.join(", ")}).`,
				`Hand it to ${subagentCall(cli, "implementer", models)}.`,
			);
		}
	}

	// Priority 8: pr-review-gate (`gh pr create` blocked if active task isn't done+approved)
	const hasPrCreate = ghPrActions.some(
		(action) => action.subcommand === "create",
	);
	if (
		hasPrCreate &&
		options?.task &&
		(options.task.phase !== "done" || options.task.reviewStatus !== "approved")
	) {
		return blockDecision(
			"pr-review-gate",
			["gh pr create"],
			`\`gh pr create\` cannot run yet: task ${options.task.id} is at step ${options.task.phase} (reviewStatus: ${options.task.reviewStatus ?? "pending"}).`,
			"Get a passing review before opening the PR.",
		);
	}

	// Priority 9: merging belongs to the main agent in the user's turn.
	const prMerge = ghPrActions.find((action) => action.subcommand === "merge");
	if (prMerge && (!userPrompt || subagent)) {
		return {
			...blockDecision(
				"gh-pr-merge",
				[prMerge.detail],
				"Merging a PR requires the main agent to act in the user's turn.",
				"Wait for the user to request the merge in plain words, then run gh pr merge in that turn.",
			),
			requiresAuthorization: true,
		};
	}

	// Priority 10: db-destructive
	const dbActions = dangerousActions.filter(
		(action) => action.category === "db-destructive",
	);
	if (dbActions.length) {
		const details = [...new Set(dbActions.map((action) => action.detail))];
		const vias = [...new Set(dbActions.map((action) => action.via))];
		return askDecision(
			{
				kind: "db-destructive",
				detail: details.join("; "),
				via: vias.join(", "),
			},
			details,
			fallbackDeny,
			step,
			command,
		);
	}

	// Priority 11: git-destructive
	const gitActions = dangerousActions.filter(
		(
			action,
		): action is Extract<DangerousAction, { category: "git-destructive" }> =>
			action.category === "git-destructive" && !isNativePrompted?.(action),
	);
	if (gitActions.length) {
		const details = [...new Set(gitActions.map((action) => action.detail))];
		const vias = [...new Set(gitActions.map((action) => action.via))];
		return askDecision(
			{
				kind: "git-destructive",
				detail: details.join("; "),
				via: vias.join(", "),
			},
			details,
			fallbackDeny,
			step,
			command,
		);
	}

	// Priority 12: delete (shell delete, inline-delete, Codex apply_patch Delete)
	const deleteList = new Map<string, string>();
	const deleteMethods = new Set<string>();
	for (const action of dangerousActions) {
		if (action.category === "delete") {
			if (isNativePrompted?.(action)) continue;
			for (const target of action.targets) {
				const display = slashes(target);
				deleteList.set(compare(display), display);
			}
			deleteMethods.add(action.via);
		} else if (action.category === "inline-delete") {
			const display = slashes(action.detail);
			deleteList.set(compare(display), display);
			deleteMethods.add(action.via);
		}
	}
	for (const deleted of patchDeletes) {
		const normalized = slashes(deleted);
		const absolute = slashes(path.resolve(cwd, hostPath(normalized)));
		const display = slashes(path.relative(root, absolute)) || normalized;
		deleteList.set(compare(display), display);
		deleteMethods.add("apply_patch");
	}
	if (deleteList.size) {
		const targets = [...deleteList.values()];
		return askDecision(
			{
				kind: "delete",
				targets,
				via: [...deleteMethods].join(", "),
			},
			targets,
			fallbackDeny,
			step,
			command,
		);
	}

	return { type: "allow" };
}

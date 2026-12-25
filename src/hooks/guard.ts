import { readdirSync } from "node:fs";
import { feedbackFile } from "../core/feedback.ts";
import {
	configuredTestCommand,
	parseTestCommandArgs,
} from "../core/foundation.ts";
import {
	type Gate,
	type GuardCategory,
	type GuardDecision,
	guardLevel,
} from "../core/gates.ts";
import { matchesGlob } from "../core/globs.ts";
import { digestedFiles, initialInputsForPhase } from "../core/inputs.ts";
import {
	inputIndex,
	inputsDirectory,
	stagePath,
	workspaceDirectory,
} from "../core/layout.ts";
import {
	isReadOnlyRole,
	resolveAgentRole,
	subagentCall,
} from "../core/models.ts";
import type { GateLevel, ProjectConfig } from "../core/project.ts";
import { isClosingTask, type RuntimeState } from "../core/state.ts";
import { approvalArgs, needsUserAnswer } from "../core/user-turn.ts";
import { workflowFile } from "../core/workflow.ts";
import type { HookEvent } from "./event.ts";
import {
	collectGuardTargets,
	contains,
	guardPaths,
	ignoredTargets,
	slashes,
} from "./guard-targets.ts";
import {
	inlineWritePaths,
	isInlineInterpreter,
	shellArguments,
	shellDeleteActions,
	shellGhPrActions,
	shellWriteTargets,
	trumeInvocations,
	within,
} from "./shell.ts";
import { askBlocks, type HookCli } from "./types.ts";

export type GuardOptions = {
	state: RuntimeState;
	clis?: readonly HookCli[];
	readOnly?: readonly string[];
	paths?: { tests: readonly string[]; ignore: readonly string[] };
	levels?: Record<Gate, GateLevel>;
	testConfig?: ProjectConfig;
	execution?: "single" | "multi";
	foundationPending?: boolean;
	// execution: multi: files of other running tasks (path -> task id).
	otherTaskFiles?: Record<string, string>;
	needsCharacterization?: (path: string) => boolean;
	// Tests of the open and parked tasks that are not at their locked version.
	brokenLocks?: () => string[];
};

const promptCommands = new Set([
	"add",
	"init",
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
	projectRoot: string,
	testConfig?: ProjectConfig,
): boolean {
	const [verb = "", next] = args;
	switch (verb) {
		case "approve":
			return ["design", "plan", "cutover"].includes(
				approvalArgs(args.slice(1))[0] ?? "",
			);
		case "overlay":
			return next === "apply" || next === "rollback";
		case "config": {
			const parsed = parseTestCommandArgs(args.slice(1));
			return Boolean(
				testConfig &&
					parsed &&
					configuredTestCommand(projectRoot, testConfig, parsed.target),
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

// The pull requests a command merges: "42" or "owner/repo 42". Empty for one
// that nobody can confirm: it has no number, or its repo is unclear.
export function mergeTargets(command: string, needsRepo = false): string[] {
	return shellGhPrActions(command)
		.filter(({ subcommand }) => subcommand === "merge")
		.map(({ operands: [target = ""], repo }) => {
			const [, linked, number] =
				/^(?:https?:\/\/([^\s$`]+)\/pull\/|#)?(\d+)\/?$/.exec(target) ?? [];
			const name = (linked ?? repo)
				?.toLowerCase()
				.replace(/^(?:https?:\/\/)?github\.com\//, "");
			if (!number || /[$`]/.test(name ?? "") || (needsRepo && !name)) return "";
			return name ? `${name} ${number}` : number;
		});
}

function entryNames(folder: string): Set<string> | undefined {
	try {
		return new Set(readdirSync(folder).map((name) => name.toLowerCase()));
	} catch {
		return undefined;
	}
}

function cleanInline(text: string): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	return normalized.length <= 80 ? normalized : `${normalized.slice(0, 79)}…`;
}

function formatTargets(targets: string[]): string {
	const unique = [...new Set(targets.map((target) => cleanInline(target)))];
	if (unique.length <= 3) return unique.join(", ");
	return `${unique.slice(0, 3).join(", ")} and ${unique.length - 3} more`;
}

function askTrumeEdit(
	targets: string[],
	via: string,
	fallbackDeny: boolean,
	step: string,
	command?: string,
): GuardDecision {
	const title = "EDIT TRUME SYSTEM / CONFIG FILES";
	const impact = `the AI wants to edit ${formatTargets(targets)} (via ${cleanInline(via)}) — trume's config or control state.`;
	const undo =
		"it can change protection rules, the workflow or the record of work.";
	const reason = fallbackDeny
		? `trume: ${step} — ━━━ ⚠️ TRUME: ${title} ━━━ ${impact} Undo: ${undo}\nNext: This edit is blocked and a reply cannot allow it. Stop, tell the user which change is needed and let the project operator make it outside the agent.`
		: [
				`\n\n━━━ ⚠️ TRUME: ${title} ━━━`,
				`• Impact: ${impact}`,
				`• Undo: ${undo}`,
				"• Check: allow it only if you asked for a trume config change yourself. Do you allow it?",
			].join("\n");
	return {
		type: "ask",
		category: "trume-system",
		targets,
		...(command !== undefined && { command }),
		reason,
	};
}

export function guard(
	hookEvent: HookEvent,
	projectRoot: string,
	options: GuardOptions,
): GuardDecision {
	if (hookEvent.kind !== "tool-pre") return { type: "allow" };
	const event = hookEvent;

	const { cli, cwd, tool } = event;
	const { state } = options;
	const { feature, task } = state;
	const fallbackDeny = askBlocks(cli);
	const agentRole = resolveAgentRole(
		event.agentType,
		projectRoot,
		cli,
		options.clis ? { clis: options.clis } : undefined,
	);
	const readOnlyRole = isReadOnlyRole(agentRole);
	// Codex custom agents inherit the parent sandbox. Claude role files restrict tools natively.
	const enforceReadOnly = cli === "codex" && readOnlyRole;
	const command = tool.kind === "shell" ? tool.input.command : undefined;
	const dangerousActions =
		command !== undefined ? shellDeleteActions(command) : [];
	const ghPrActions = command !== undefined ? shellGhPrActions(command) : [];

	// trume tells a task with a merge conflict to merge its feature branch. Stop
	// checks the locked tests and the code again after it.
	const synced =
		/^(?:cd [^;&|<>$`\r\n]+&& *)?git (?:-C (?:"[^"$`\r\n]+"|[^\s"';&|<>$`]+) +)?merge (?:(?:--no-edit|--quiet|-q) +)*([\w./-]+)(?: +(?:--no-edit|--quiet|-q))*$/.exec(
			command?.trim() ?? "",
		)?.[1];
	const syncsFeature =
		synced !== undefined &&
		state.parent !== undefined &&
		[state.parent, ...Object.values(feature?.repos ?? {})].some(
			({ branch }) => branch === synced,
		);
	const writes: ReturnType<typeof shellWriteTargets> =
		command !== undefined
			? syncsFeature
				? []
				: shellWriteTargets(command)
			: tool.kind === "patch"
				? tool.writes.map((target) => ({ target, via: "apply_patch" }))
				: tool.kind === "write" || tool.kind === "edit"
					? tool.writes.map((target) => ({ target, via: tool.name }))
					: [];

	// Every delete target (find -delete, nested scripts) gets the same
	// locked-test and trume-system checks as a write.
	const extraPathChecks = dangerousActions.flatMap((action) =>
		action.targets.map((target) => ({
			target,
			via: action.via,
			isDelete: true,
			names: action.names,
		})),
	);

	const patchDeletes = tool.deletes ?? [];
	// A blocked task still guards its locked tests until the user resumes it.
	const activeTask = task?.phase === "done" ? undefined : task;
	const invocations = command === undefined ? [] : trumeInvocations(command);
	const step = (activeTask?.phase ?? feature?.phase ?? "setup").toUpperCase();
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
		event.sessionId && Object.hasOwn(state.userPrompts ?? {}, event.sessionId)
			? state.userPrompts?.[event.sessionId]
			: undefined;
	const subagent = Boolean(event.agentId);
	// The user confirms each merge once, regardless of gate levels.
	const manyRepos = options.testConfig?.repos !== undefined;
	const merges = command === undefined ? [] : mergeTargets(command, manyRepos);
	const unconfirmed = merges.filter(
		(target) => !target || subagent || !userPrompt?.merge?.includes(target),
	);
	if (unconfirmed.length) {
		const waiting =
			(event.sessionId && state.pendingMerges?.[event.sessionId]) || [];
		return {
			...blockDecision(
				"gh-pr-merge",
				ghPrActions
					.filter(({ subcommand }) => subcommand === "merge")
					.map(({ detail }) => detail),
				"The user confirms each PR merge once.",
				merges.includes("")
					? `Name the PR by its number: gh pr merge <number>${manyRepos ? " -R <owner/repo>" : ""}.`
					: subagent
						? "Leave the merge to the main agent."
						: `Ask the user "Merge PR ${[...new Set([...waiting, ...unconfirmed])].join(", ")}?" with the options Yes and No, in their language, keeping the word merge and the PR in the question. ${cli === "claude" || cli === "codex" ? "Use the question tool if there is one." : "Ask in chat and end your turn, not with a question tool."} trume accepts a short yes such as Yes, OK or Có. Then run the same command again in that turn. On No, leave the PR open.`,
			),
			requiresAuthorization: true,
		};
	}

	const needsTester =
		activeTask?.phase === "test" &&
		options.execution === "multi" &&
		agentRole !== "tester";
	const scopedRole =
		needsTester || agentRole === "tester"
			? "tester"
			: agentRole === "planner"
				? "planner"
				: undefined;
	const commandBlocks = invocations.map(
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
			// Read-only agents may only look: any other trume command
			// changes state or files.
			const readOnlyTrume =
				verb === "status" ||
				verb === "doctor" ||
				verb === "--version" ||
				verb === "--help" ||
				verb === "-h" ||
				(verb === "overlay" && args[1] === "show") ||
				(verb === "inputs" && args[1] === "changed") ||
				// With --markdown it writes a copy next to the source.
				(verb === "docs" && args[1] === "read" && args[2] !== "--markdown");
			if (
				needsPrompt(args, state, projectRoot, options.testConfig) &&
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
				verb === "approve" &&
				subagent &&
				["baseline", "spec", "overlay"].includes(
					approvalArgs(args.slice(1))[0] ?? "",
				)
			)
				return {
					verb,
					requiresAuthorization: true,
					reason: "Document approval belongs to the main agent.",
					next: "Report the review findings and let the main agent record the approval.",
				};
			if (readOnlyRole && !readOnlyTrume)
				return {
					verb,
					reason: `The ${agentRole} agent is read-only.`,
					next: "Report what should change in your final answer; the main agent runs the command.",
				};
			if (
				verb === "upgrade" ||
				// A task that passed review but is not closed yet still holds
				// its test locks: `task reopen-test` would drop them.
				(verb === "task" &&
					(activeTask ||
						isClosingTask(task, feature) ||
						(args[1] === "reopen-test" && feature?.phase === "evaluate") ||
						// Starting a task by hand skips the plan's step order,
						// dependencies and parked tasks.
						(args[1] === "start" &&
							feature?.route === "feature" &&
							feature.phase !== "closed")))
			)
				return {
					verb,
					reason: "This command needs the project operator.",
					next:
						verb === "task" && args[1] === "reopen-test"
							? "After the revised spec is approved, ask the user to run this command in their terminal."
							: "Explain the change needed and continue the current workflow step.",
				};
			return undefined;
		},
	);
	const authorizationBlock = commandBlocks.find(
		(result) => result?.requiresAuthorization,
	);
	if (authorizationBlock) {
		return {
			...blockDecision(
				"trume-command",
				[`trume ${authorizationBlock.verb}`],
				authorizationBlock.reason,
				authorizationBlock.next,
			),
			requiresAuthorization: true,
		};
	}
	const commandBlock = commandBlocks.find((result) => result !== undefined);

	const scopedShellWrites =
		command !== undefined &&
		(scopedRole ||
			enforceReadOnly ||
			options.readOnly?.length ||
			dangerousActions.length ||
			/\bgit\b/i.test(command))
			? shellWriteTargets(command, true)
			: [];
	const shellPathChecks = scopedShellWrites.map(({ target }) => target);
	const readInput =
		tool.kind === "read"
			? (tool.input as { file_path?: string; path?: string } | null)
			: undefined;
	const search = tool.name === "Grep" || tool.name === "grep_search";
	const readPath = search ? (readInput?.path ?? cwd) : readInput?.file_path;
	const readPaths =
		command !== undefined
			? shellArguments(command)
			: typeof readPath === "string"
				? [{ target: readPath, recursive: search }]
				: [];

	// Read targets can still name protected originals even when nothing is written.
	if (
		!shellPathChecks.length &&
		!writes.length &&
		!extraPathChecks.length &&
		!dangerousActions.length &&
		!patchDeletes.length &&
		!commandBlock &&
		!readPaths.length &&
		!ghPrActions.length
	) {
		return { type: "allow" };
	}

	let trumeAsk: GuardDecision | undefined;
	function* workflowBlocks() {
		const paths = guardPaths(cwd, projectRoot);
		const { compare, path, relative, resolve, root, rootKey } = paths;
		const directory = compare(inputsDirectory);
		// A plain name that the current folder does not hold cannot lead to an
		// original, and a long text argument has thousands of them.
		const known =
			readPaths.length > 1 &&
			!contains(directory, compare(relative(resolve("."))))
				? entryNames(cwd)
				: undefined;
		const originalInput = (target: string, includeFolder: boolean) => {
			const [, name] =
				/^([\w-]+(?:\.[\w-]+)*)(?:\/(?!.*\.\.)|$)/.exec(target) ?? [];
			if (known && name && !known.has(name.toLowerCase())) return false;
			const rel = compare(relative(resolve(target)));
			return (
				contains(directory, rel) &&
				(includeFolder || rel !== directory) &&
				rel !== compare(inputIndex) &&
				rel !== compare(`${inputsDirectory}/README.md`)
			);
		};
		const initialInputs = initialInputsForPhase(feature);
		const possibleInputs = readPaths
			.filter(({ target, recursive }) => originalInput(target, recursive))
			.map(({ target }) => target);
		const indexed =
			possibleInputs.length && initialInputs.length
				? digestedFiles(projectRoot)
				: new Set<string>();
		const refresh = state.inputDigestSession === event.sessionId && userPrompt;
		const readDenied = refresh
			? []
			: possibleInputs.filter((target) => {
					const file = slashes(
						path.relative(resolve(inputsDirectory, root), resolve(target)),
					);
					return !initialInputs.some(
						(input) =>
							compare(input) === compare(file) &&
							!indexed.has(input.normalize("NFC")),
					);
				});
		if (readDenied.length) {
			yield blockDecision(
				"readonly-repository",
				readDenied,
				"Original inputs are read-only after digestion.",
				"Use the input digests and backlog. To refresh originals, ask the user in plain words and run trume inputs digest in the turn where they ask for it.",
			);
		}
		const fileTargets = [
			...patchDeletes,
			...shellPathChecks,
			...writes.flatMap(({ target, via, dir }) =>
				isInlineInterpreter(via)
					? inlineWritePaths(target).map((literal) => within(dir, literal))
					: [target],
			),
		];
		const inputTargets = fileTargets.filter((target) => {
			const absolute = resolve(target);
			if (!contains(rootKey, compare(absolute))) return false;
			const rel = compare(relative(absolute));
			return (
				rel !== compare(inputIndex) && contains(compare(inputsDirectory), rel)
			);
		});
		if (inputTargets.length)
			yield blockDecision(
				"readonly-repository",
				[...new Set(inputTargets)],
				`Input documents in ${inputsDirectory}/ belong to the user.`,
				`Record digests in ${inputIndex}.`,
			);
		if (options.readOnly?.length) {
			const repositoryWrites =
				command !== undefined
					? shellPathChecks
					: [...tool.writes, ...patchDeletes];
			const repositories = options.readOnly.map((repo) =>
				compare(resolve(repo, root)),
			);
			const targets = new Set<string>();
			for (const target of repositoryWrites) {
				if (ignoredTargets.has(target.toLowerCase())) continue;
				const absolute = resolve(target);
				const key = compare(absolute);
				if (
					repositories.some(
						(repo) => contains(repo, key) || contains(key, repo),
					)
				) {
					targets.add(relative(absolute));
				}
			}
			if (targets.size) {
				yield blockDecision(
					"readonly-repository",
					[...targets],
					`This write would change a repository listed under readOnly in trume/project.yaml (${[...targets].join(", ")}).`,
					"Put migration changes in the target repository.",
				);
			}
		}
		const feedbackKey = compare(resolve(feedbackFile, root));
		const modifiesFeedback = fileTargets.some((target) => {
			const key = compare(resolve(target));
			return (
				key !== rootKey &&
				contains(rootKey, key) &&
				(contains(key, feedbackKey) ||
					(command !== undefined &&
						matchesGlob(feedbackFile, relative(resolve(target)))))
			);
		});
		if (modifiesFeedback) {
			yield blockDecision(
				"trume-system",
				[feedbackFile],
				`${feedbackFile} is append-only.`,
				'Use trume feedback "<text>".',
			);
		}
		const {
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
		} = collectGuardTargets(event, {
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
		});

		// A confirmation can wait for any other hard denial.
		if (trumeTargets.size) {
			const targets = [...trumeTargets.values()];
			if (targets.some((target) => compare(target) === compare(workflowFile))) {
				yield blockDecision(
					"trume-system",
					targets,
					`Direct changes to installed trume files are blocked (${targets.join(", ")}).`,
					"Explain the needed update to the project operator. These files are generated by trume upgrade.",
				);
			} else if (
				trumeMethods.has("truncate") ||
				targets.some((target) =>
					[".trume/overlays", "trume/overlays"].some((directory) =>
						contains(directory, compare(target)),
					),
				)
			) {
				yield blockDecision(
					"trume-system",
					targets,
					`Direct changes to protected files are blocked (${targets.join(", ")}).`,
					"Use the matching command in trume/WORKFLOW.md.",
				);
			} else
				trumeAsk = askTrumeEdit(
					targets,
					[...trumeMethods].join(", "),
					fallbackDeny,
					step,
					command,
				);
		}

		// Operator-only commands participate in the system gate.
		if (commandBlock) {
			yield blockDecision(
				"trume-command",
				[`trume ${commandBlock.verb}`],
				commandBlock.reason,
				commandBlock.next,
			);
		}

		// Priority 5: reviewer-readonly (Codex inherits the parent sandbox)
		if (
			enforceReadOnly &&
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
			yield blockDecision(
				"reviewer-readonly",
				targets,
				`The subagent ${agentRole} (${event.agentType}) is read-only and may not write or delete files (${targets.join(", ")}).`,
				`${agentRole === "reviewer" ? "Give your result with VERDICT: pass or VERDICT: fail" : agentRole === "docs-manager" ? "Report documentation gaps and proposed wording" : "Report the cause, evidence and smallest fix"} in your final answer.`,
			);
		}

		// Priority 6: locked test files while a task holds them (hard block, no user prompt)
		// Stop asks for a broken lock to be restored and checks the result by hash,
		// so a write that reaches such a file is let through.
		const targets = [...lockedTargets.values()];
		if (
			targets.length &&
			!options.brokenLocks?.().some((file) => targets.includes(file))
		) {
			const holder = activeTask
				? `at step ${activeTask.phase.toUpperCase()} of task ${activeTask.id}`
				: "while their task is parked or finishing";
			yield blockDecision(
				"locked-test",
				targets,
				`Locked test files (${targets.join(", ")}) may not be edited or deleted ${holder}.`,
				state.parent && /\bgit\b[^;&|\r\n]*\bmerge\b/.test(command ?? "")
					? `To take in the feature branch, run git merge ${state.parent.branch} as a command of its own.`
					: 'Fix the product code. If the test is wrong, explain why in plain words. After the revised spec is approved, ask the user to run trume task reopen-test --reason "<why>" in their terminal.',
			);
		}

		// Priority 7: task-guard (role scope, another running task's files, the
		// feature flow, then test / code / refactor / review rules). trume's own files stay
		// under the system gate so a shadowed tdd gate cannot waive them.
		const nonTrumeScoped = [...scopedTargets].filter(
			(target) => !trumeTargets.has(compare(target)),
		);
		if (nonTrumeScoped.length && !readOnlyRole) {
			const scope =
				scopedRole === "tester"
					? `Only ${subagentCall("tester")} may write during this TEST step, and only test files.`
					: `The planner may write only within ${workspaceDirectory}/.`;
			yield blockDecision(
				"task-guard",
				nonTrumeScoped,
				`${scope} Blocked targets: ${nonTrumeScoped.join(", ")}.`,
				"Keep changes within the assigned role and step.",
			);
		}
		if (otherTaskTargets.size) {
			const targets = [...otherTaskTargets.values()];
			yield blockDecision(
				"task-guard",
				targets,
				`These files belong to another task running in parallel (${targets.join(", ")}).`,
				"Write only this task's files, wait until the other task is merged, or change Files in the plan.",
			);
		}
		if (featureTargets.size && feature) {
			const { id, phase } = feature;
			const targets = [...featureTargets.values()];
			yield blockDecision(
				"task-guard",
				targets,
				featureReasons.has("outside")
					? `Feature ${id} is at step ${phase.toUpperCase()}, before Implement, so only ${workspaceDirectory}/ may be written (${targets.join(", ")}).`
					: `Only the assigned design documents and mockups in ${stagePath(feature, "design")} may be written during DESIGN.`,
				"Finish the current step using its stage files in trume/WORKFLOW.md.",
			);
		}
		if (sourceTargets.size && activeTask) {
			const targets = [...sourceTargets.values()];
			yield blockDecision(
				"task-guard",
				targets,
				`Task ${activeTask.id} is at step TEST — only test files may be created or edited, not product code (${targets.join(", ")}).`,
				"Write the requirement tests, run them red, then stop so trume can lock them.",
			);
		}
		if (legacyTargets.size) {
			const targets = [...legacyTargets.values()];
			yield blockDecision(
				"task-guard",
				targets,
				`Inherited source requires a passing characterization test before editing (${targets.join(", ")}).`,
				"Add a trume-characterizes comment for each covered source file, run the test on the existing behavior and stop for verification. Put tests of new behavior in another file. If the source changed since its test passed, commit it and stop to rerun the test. Restore a missing inventory with trume init --mode inherit.",
			);
		}
		if (phaseWriteTargets.size && activeTask) {
			const targets = [...phaseWriteTargets.values()];
			if (activeTask.phase === "review") {
				yield blockDecision(
					"task-guard",
					targets,
					`Task ${activeTask.id} is at step REVIEW — files are frozen (${targets.join(", ")}).`,
					`Call ${subagentCall("reviewer")} to review.`,
				);
			} else {
				const editor =
					activeTask.phase === "refactor"
						? subagentCall("code-simplifier")
						: options.execution === "single"
							? "the main thread"
							: subagentCall("implementer");
				yield blockDecision(
					"task-guard",
					targets,
					`Task ${activeTask.id} is at step ${activeTask.phase.toUpperCase()} — only ${editor} may edit code (${targets.join(", ")}).`,
					`Ask ${editor} to make the changes.`,
				);
			}
		}

		// Priority 8: pr-review-gate (`gh pr create` blocked if active task isn't done+approved)
		const hasPrCreate = ghPrActions.some(
			(action) => action.subcommand === "create",
		);
		if (
			hasPrCreate &&
			task &&
			(task.phase !== "done" || task.reviewStatus !== "approved")
		) {
			yield blockDecision(
				"pr-review-gate",
				["gh pr create"],
				`\`gh pr create\` cannot run yet: task ${task.id} is at step ${task.phase} (reviewStatus: ${task.reviewStatus ?? "pending"}).`,
				"Get a passing review before opening the PR.",
			);
		}
	}

	// A lowered decision can precede an active hard denial.
	let softBlock: ReturnType<typeof blockDecision> | undefined;
	let shadowBlock: ReturnType<typeof blockDecision> | undefined;
	for (const decision of workflowBlocks()) {
		const level = guardLevel(decision, options.levels);
		if (level === "hard") return decision;
		if (level === "soft") softBlock ??= decision;
		else shadowBlock ??= decision;
	}
	if (trumeAsk && options.levels?.system !== "shadow") return trumeAsk;
	return softBlock ?? shadowBlock ?? trumeAsk ?? { type: "allow" };
}

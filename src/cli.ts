import { readFileSync, writeFileSync } from "node:fs";
import { claudeResponse, claudeToEvent } from "./adapters/claude.ts";
import {
	codexResponse,
	codexToEvent,
	hasCodexSafetyRules,
	isCodexNativePrompted,
} from "./adapters/codex.ts";
import {
	agentClashes,
	agentSkill,
	clashMessage,
	syncAgents,
} from "./core/agents.ts";
import { renderBanner, useColor } from "./core/banner.ts";
import { baselineContext, baselineStop } from "./core/baseline.ts";
import {
	characterizationGuard,
	characterizationStop,
} from "./core/characterize.ts";
import { doctor, resume, statusReport } from "./core/commands.ts";
import {
	encodeHookResponse,
	type HookDecision,
	type HookEvent,
} from "./core/event.ts";
import { recordEvidence } from "./core/evidence.ts";
import {
	featureContextLine,
	featureStop,
	featureTaskStop,
	startNextTask,
} from "./core/feature.ts";
import { appendFeedback } from "./core/feedback.ts";
import {
	foundationProblems,
	parseTestCommandArgs,
	setTestCommand,
	testCommandUsage,
} from "./core/foundation.ts";
import {
	applyGateLevel,
	categoryGate,
	clearOverride,
	effectiveLevels,
	type Gate,
	gates,
	parseDuration,
	setOverride,
} from "./core/gates.ts";
import { guard, needsPrompt } from "./core/guard.ts";
import {
	handoffReminder,
	loadHandoff,
	promptHygiene,
	readClaudeContextTokens,
	recordNextInvocation,
	recordSessionTokens,
	takeNextInvocation,
	workflowAnnouncement,
} from "./core/hygiene.ts";
import { runAddCli, runInitCli } from "./core/init-cli.ts";
import {
	digestedFiles,
	initialDigestGuide,
	inputChangeLine,
	runInputs,
} from "./core/inputs.ts";
import { trumeVersion } from "./core/install-assets.ts";
import { skillDir, trumeCommand } from "./core/install-paths.ts";
import { resolveAgentRole } from "./core/models.ts";
import { overlayAsset } from "./core/overlay-assets.ts";
import { overlayEvidence, proposeOverlay } from "./core/overlay-drafts.ts";
import {
	activeOverlay,
	applyOverlay,
	effectiveOverlay,
	OverlayConflict,
	rollbackOverlay,
	savedOverlay,
} from "./core/overlay-store.ts";
import { readProjectConfig } from "./core/project.ts";
import { refreshLinkSkills } from "./core/project-install.ts";
import { applyUserCommands, userCommand } from "./core/prompt-commands.ts";
import {
	appendGuardAudit,
	appendHookError,
	appendRawLog,
	findProjectRoot,
} from "./core/raw-log.ts";
import { syncRepoBranches } from "./core/repos.ts";
import {
	handleSubagentStart,
	handleSubagentStop,
	handleSubagentToolFailure,
} from "./core/review.ts";
import { trumeInvocations } from "./core/shell.ts";
import { nameSkills, skillName } from "./core/skill-names.ts";
import {
	recordSkillSession,
	skillSignalContext,
} from "./core/skill-signals.ts";
import { readState, stateFilePath, updateState } from "./core/state.ts";
import {
	formatTaskStatus,
	relockTests,
	reopenTest,
	startTask,
	taskContextLine,
} from "./core/task.ts";
import type { HookCli } from "./core/types.ts";
import { runUpgradeCli } from "./core/upgrade.ts";
import { recordSessionBaseline, runTest, verifyStop } from "./core/verify.ts";
import { workflowFile } from "./core/workflow.ts";
import {
	allowPromptCommands,
	approvalTarget,
	endUserTurn,
	needsUserAnswer,
	promptNotice,
	recordQuestionAnswer,
	takeCommandPrompt,
} from "./core/workflow-commands.ts";
import { filesOfOtherTasks, startTaskWorktree } from "./core/worktree.ts";

const blockingKinds = new Map<string, HookEvent["kind"]>([
	["PreToolUse", "tool-pre"],
	["PermissionRequest", "permission"],
	["UserPromptSubmit", "prompt"],
	["Stop", "stop"],
	["SubagentStop", "subagent-stop"],
]);

// A value flag with no value, or another flag as its value, is a mistake:
// running anyway would drop the checks the value was meant to set.
function optionValue(flag: string, value: string | undefined): string {
	if (!value?.trim() || value.startsWith("-"))
		throw new Error(`${flag} needs a value.`);
	return value;
}

function runTaskCli(args: readonly string[]): void {
	const [subcommand, ...rest] = args;
	const root = findProjectRoot(process.cwd());
	if (!root) {
		console.error("trume/project.yaml not found in the current folder.");
		process.exit(2);
	}
	try {
		if (subcommand === "status") {
			const state = readState(stateFilePath(root));
			console.log(formatTaskStatus(state.task));
			return;
		}
		if (subcommand === "start") {
			let id = "";
			const reqs: string[] = [];
			for (let i = 0; i < rest.length; i++) {
				const arg = rest[i] ?? "";
				if (arg === "--req") {
					reqs.push(...optionValue("--req", rest[++i]).split(","));
				} else if (arg.startsWith("--req=")) {
					reqs.push(...optionValue("--req", arg.slice(6)).split(","));
				} else if (!arg.startsWith("-") && !id) {
					id = arg;
				} else {
					throw new Error(`Invalid argument: ${arg}`);
				}
			}
			if (!id) throw new Error("Give a task id: trume task start <id>");
			const task = startTask(root, { id, reqs });
			const synced = syncAgents(root);
			console.log(formatTaskStatus(task));
			console.log(`Synced ${synced.length} agent files.`);
			return;
		}
		if (subcommand === "worktree") {
			const [taskId, ...extra] = rest;
			if (!taskId || extra.length) {
				throw new Error("Usage: trume task worktree <Txx>");
			}
			const { path, branch } = startTaskWorktree(root, taskId);
			console.log(
				`✓ ${taskId} runs in worktree ${path} (branch ${branch}). Open a new session in that folder; the task runs Test → Code → Review and merges back.`,
			);
			return;
		}
		if (subcommand === "reopen-test") {
			let reason = "";
			for (let i = 0; i < rest.length; i++) {
				const arg = rest[i] ?? "";
				if (arg === "--reason") {
					reason = optionValue("--reason", rest[++i]);
				} else if (arg.startsWith("--reason=")) {
					reason = optionValue("--reason", arg.slice(9));
				} else {
					throw new Error(`Invalid argument: ${arg}`);
				}
			}
			const task = reopenTest(root, reason);
			console.log(formatTaskStatus(task));
			return;
		}
		console.error(
			'task needs a subcommand: "start", "status", "worktree" or "reopen-test".',
		);
		process.exit(2);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`trume: ${message}`);
		process.exit(2);
	}
}

function runAgentsCli(args: readonly string[]): void {
	const [subcommand] = args;
	const root = findProjectRoot(process.cwd());
	if (!root) {
		console.error("trume/project.yaml not found in the current folder.");
		process.exit(2);
	}
	if (subcommand !== "sync" || args.length !== 1) {
		console.error('agents needs a subcommand: "sync".');
		process.exit(2);
	}
	try {
		const prompt = takeCommandPrompt(root, ["agents", ...args]);
		const synced = syncAgents(root);
		console.log(`Synced ${synced.length} agent files:\n${synced.join("\n")}`);
		const clashes = agentClashes(root);
		if (clashes.length) {
			console.error(`trume: ${clashMessage(clashes)}`);
			process.exit(1);
		}
		if (prompt)
			console.log(
				promptNotice(root, "agents sync", "trume: synced agent files", prompt),
			);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`trume: ${message}`);
		process.exit(2);
	}
}

const overrideUsage =
	"Usage: trume override <gate> [--for 2h | --task] | trume override <gate> --off";

const overlayUsage =
	"Usage: trume overlay show <skill|template> <id> [--base|--previous-base|--saved] | trume overlay evidence|propose|rollback <skill|template> <id> | trume overlay apply <skill|template> <id> <file>";

function runOverlay(
	root: string,
	args: readonly string[],
	notice: (result: string) => string,
): number {
	const [action, kind, id, argument] = args;
	if ((kind !== "skill" && kind !== "template") || !id)
		throw new Error(overlayUsage);
	const asset = overlayAsset(kind, id);
	if (action === "show" && args.length <= 4) {
		if (!argument && args.length === 3) {
			writeFileSync(
				1,
				nameSkills(
					effectiveOverlay(root, asset),
					readProjectConfig(root).install,
				),
			);
		} else if (argument === "--base") {
			writeFileSync(1, nameSkills(asset.base, readProjectConfig(root).install));
		} else if (argument === "--saved" || argument === "--previous-base") {
			const saved = savedOverlay(root, asset);
			if (!saved) throw new Error(`No saved overlay for ${kind} ${id}.`);
			writeFileSync(
				1,
				nameSkills(
					argument === "--saved" ? saved.content : saved.base,
					readProjectConfig(root).install,
				),
			);
		} else {
			throw new Error(overlayUsage);
		}
	} else if (action === "rollback" && args.length === 3) {
		rollbackOverlay(root, asset);
		console.log(notice(`trume: restored the bundled ${kind} ${id}.`));
	} else if (action === "apply" && argument && args.length === 4) {
		applyOverlay(root, asset, readFileSync(argument, "utf8"));
		console.log(
			notice(`trume: applied the project overlay for ${kind} ${id}.`),
		);
	} else if (action === "evidence" && args.length === 3) {
		writeFileSync(1, `${overlayEvidence(root, asset)}\n`);
	} else if (action === "propose" && args.length === 3) {
		const result = proposeOverlay(root, asset);
		writeFileSync(1, `${result.text}\n`);
		return result.code;
	} else {
		throw new Error(overlayUsage);
	}
	return 0;
}

// `inline` gives the overlay text itself: reviewer and debugger runs cannot
// run shell commands to read it.
function projectSkillHint(
	root: string,
	skill: string | undefined,
	inlineFor?: HookCli,
): string | undefined {
	if (!skill) return undefined;
	try {
		if (!activeOverlay(root, overlayAsset("skill", skill))) return undefined;
	} catch (error) {
		if (!(error instanceof OverlayConflict)) throw error;
		return `trume: ${error.message} Ask the user to resolve the conflict before continuing this step.`;
	}
	const { install } = readProjectConfig(root);
	const name = skillName(skill, install);
	if (inlineFor) {
		const references =
			install === "plugin"
				? "Use the installed skill's directory for relative references."
				: `Resolve relative references from ${skillDir[inlineFor]}/${name}. Use the installed trume- directory names for sibling skills.`;
		return `trume: this project has an overlay for ${name}. ${references} Follow these instructions instead of its SKILL.md:\n\n${nameSkills(effectiveOverlay(root, overlayAsset("skill", skill)), install)}`;
	}
	return `trume: this project has an overlay for ${name}. Read the effective instructions with \`${trumeCommand()} overlay show skill ${skill}\`. Use the skill's directory for relative references.`;
}

// status / doctor / resume / override: commands the user types in a terminal.
async function runUserCli(
	command: string,
	args: readonly string[],
): Promise<number> {
	const root = findProjectRoot(process.cwd());
	if (!root) {
		console.error("trume/project.yaml not found in the current folder.");
		return 2;
	}
	try {
		if (command === "status" && args.length === 0) {
			console.log(statusReport(root));
			return 0;
		}
		if (command === "feedback") {
			console.log(appendFeedback(root, args.join(" ")));
			return 0;
		}
		const prompt = takeCommandPrompt(root, [command, ...args]);
		const sessionId =
			command === "next" && !args.length
				? (takeNextInvocation(root) ?? prompt?.sessionId)
				: prompt?.sessionId;
		const notice = (result: string) =>
			promptNotice(
				root,
				[command, ...args.slice(0, 1)].join(" "),
				result,
				prompt,
			);
		if (command === "overlay") {
			return runOverlay(root, args, notice);
		}
		if (command === "config" && args[0] === "test") {
			const parsed = parseTestCommandArgs(args);
			if (!parsed) throw new Error(`Usage: ${testCommandUsage}`);
			console.log(
				notice(setTestCommand(root, parsed.command, prompt, parsed.target)),
			);
			return 0;
		}
		if (command === "inputs" && args.length === 1 && args[0] === "digest") {
			if (!prompt) throw new Error(needsUserAnswer);
			updateState(stateFilePath(root), (state) => {
				if (state.userPrompts?.[prompt.sessionId]?.at !== prompt.at)
					throw new Error(needsUserAnswer);
				state.inputDigestSession = prompt.sessionId;
			});
			console.log(
				notice("trume: input digest refresh authorized for this turn"),
			);
			return 0;
		}
		if (command === "resume" && args.length <= 1) {
			console.log(notice(resume(root, args[0])));
			return 0;
		}
		if (command === "doctor" && args.length === 0) {
			const result = doctor(root);
			console.log(result.lines.join("\n"));
			return result.ok ? 0 : 1;
		}
		if (
			command === "revise" ||
			command === "next" ||
			command === "feature" ||
			command === "fix" ||
			command === "done" ||
			command === "approve" ||
			command === "improve" ||
			command === "reject"
		) {
			// Same commands as the `!trume …` prompt lines; a refusal throws
			// and exits 2 below.
			const state = readState(stateFilePath(root));
			if (
				command === "next" &&
				!args.length &&
				(state.feature?.phase === "evaluate" || state.task?.phase === "done")
			) {
				const step = await featureTaskStop(
					root,
					sessionId ?? "",
					readProjectConfig(root),
				);
				if (step) {
					console.log(
						step.type === "continue"
							? step.reason
							: "trume: run trume status for the current step.",
					);
					return 0;
				}
			}
			const action = userCommand(
				root,
				command,
				args,
				sessionId,
				prompt,
				(target, version) => {
					if (
						readState(stateFilePath(root)).documentReviews?.[target] !== version
					)
						throw new Error(
							`Run the independent reviewer on ${target} and get VERDICT: pass for the current version first.`,
						);
				},
			);
			if (!action) {
				console.error(
					["next", "done", "revise"].includes(command)
						? `trume ${command} takes no argument.`
						: `trume ${command} needs an argument.`,
				);
				return 2;
			}
			const result = action();
			console.log(command === "approve" ? result : notice(result));
			return 0;
		}
		if (command === "override") {
			const [gate, flag, value] = args;
			if (!gate || !gates.includes(gate as Gate)) {
				console.error(`${overrideUsage}\nGate: ${gates.join(", ")}.`);
				return 2;
			}
			if (flag === "--off" && args.length === 2) {
				console.log(
					notice(
						clearOverride(root, gate as Gate, "cli")
							? `trume: locked gate ${gate} again.`
							: `trume: gate ${gate} is not open.`,
					),
				);
				return 0;
			}
			const duration =
				flag === undefined
					? parseDuration(undefined)
					: flag === "--task" && args.length === 2
						? "task"
						: flag === "--for" && args.length === 3
							? parseDuration(value)
							: undefined;
			if (!duration) {
				console.error(overrideUsage);
				return 2;
			}
			const override = setOverride(root, gate as Gate, duration, "cli");
			console.log(
				notice(
					`trume: opened gate ${gate} ${override.until ? `until ${override.until}` : `until task ${override.task} is done`}.`,
				),
			);
			return 0;
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`trume: ${message}`);
		return 2;
	}
	console.error(`trume ${command} does not take that argument.`);
	return 2;
}

const workflowUsage: Record<string, string> = {
	feature: "Usage: trume feature <name>   Start a feature with the given name",
	fix: "Usage: trume fix <description>   Start a bug fix",
	feedback: "Usage: trume feedback <text>   Add a note to trume/FEEDBACK.md",
};

async function runCommand(
	command: string,
	commandArgs: string[],
): Promise<void> {
	// Help never reaches the workflow: `feature --help` must not open F001.
	const usage = workflowUsage[command];
	if (usage && commandArgs.some((arg) => arg === "--help" || arg === "-h")) {
		console.log(usage);
		return;
	}
	if (
		command === "revise" ||
		command === "next" ||
		command === "config" ||
		(command === "inputs" && commandArgs[0] === "digest") ||
		command === "status" ||
		command === "resume" ||
		command === "doctor" ||
		command === "feedback" ||
		command === "overlay" ||
		command === "override" ||
		command === "feature" ||
		command === "fix" ||
		command === "done" ||
		command === "approve" ||
		command === "improve" ||
		command === "reject"
	) {
		process.exitCode = await runUserCli(command, commandArgs);
		return;
	}

	if (command === "task") {
		runTaskCli(commandArgs);
		process.exit(0);
	}

	if (command === "docs" || command === "inputs") {
		const cwd = process.cwd();
		const root = findProjectRoot(cwd);
		if (!root) {
			console.error(`trume ${command}: no trume/project.yaml in this folder.`);
			process.exit(2);
		}
		const result =
			command === "docs"
				? await (await import("./core/docs.ts")).runDocs(root, cwd, commandArgs)
				: runInputs(root, commandArgs);
		console.log(result.lines.join("\n"));
		process.exit(result.code);
	}

	if (command === "agents") {
		runAgentsCli(commandArgs);
		process.exit(0);
	}

	if (command !== "hook") {
		console.error(
			'Expected the "hook", "init", "upgrade", "docs", "inputs", "task", "agents", "status", "resume", "override", "doctor", "feedback", or "overlay" subcommand.',
		);
		process.exit(2);
	}

	const [source, ...flags] = commandArgs;

	if (source !== "claude" && source !== "codex") {
		console.error('Expected hook source "claude" or "codex".');
		process.exit(2);
	}

	const projectHook =
		flags.length === 2 && flags[0] === "--from" && flags[1] === "project";
	if (flags.length && !projectHook) {
		console.error("Usage: trume hook <claude|codex> [--from project]");
		process.exit(2);
	}
	await main(source, projectHook);
}

let envelope:
	| { hook_event_name: unknown; stop_hook_active?: unknown }
	| undefined;
let projectRoot: string | undefined;

function logHookError(root: string, cli: HookCli, event: string, error: Error) {
	try {
		appendHookError(root, {
			cli,
			event,
			message: error.message,
			stack: error.stack ?? null,
		});
	} catch {
		// Best effort: a failing error log must not change the decision.
	}
}

// Async so Stop can wait for the test run without blocking a process-tree kill.
async function main(source: HookCli, projectHook: boolean): Promise<void> {
	try {
		const payload: unknown = JSON.parse(readFileSync(0, "utf8"));
		if (
			typeof payload === "object" &&
			payload !== null &&
			"hook_event_name" in payload
		) {
			envelope = payload;
		}
		const cwd = (payload as { cwd?: unknown } | null)?.cwd;
		projectRoot = findProjectRoot(
			typeof cwd === "string" ? cwd : process.cwd(),
		);
		if (!projectRoot) process.exit(0);
		const config = readProjectConfig(projectRoot);
		if (
			projectHook !== (config.install !== "plugin") ||
			!config.clis.includes(source)
		)
			return;

		appendRawLog(projectRoot, source, payload);
		if (!envelope) throw new Error("missing hook_event_name");

		const event =
			source === "claude" ? claudeToEvent(payload) : codexToEvent(payload);
		if (event.kind === "session-start")
			recordSessionBaseline(event, projectRoot);
		// The user's `!trume` lines open or close gates before the levels for
		// this event are read.
		const promptLines =
			event.kind === "prompt" && !event.agentId && !event.agentType
				? applyUserCommands(projectRoot, event.prompt, event.sessionId)
				: [];
		const hasBaseline =
			config.mode === "inherit" || config.mode === "migration";
		const levels = effectiveLevels(projectRoot, config);
		if (levels.lock === "shadow") relockTests(projectRoot);
		// Track the main thread's context size: Codex reports it per model
		// request, Claude only in its transcript.
		if (!event.agentId) {
			const tokens =
				event.kind === "model-usage"
					? event.inputTokens
					: source === "claude" &&
							(event.kind === "prompt" || event.kind === "stop")
						? readClaudeContextTokens(event.transcriptPath)
						: undefined;
			if (tokens !== undefined)
				recordSessionTokens(projectRoot, event.sessionId, tokens);
		}

		// A turn the user interrupts (Codex) or an API error ends (Claude
		// StopFailure) never reaches Stop, but it ends the turn all the same.
		const turnBroken =
			event.kind === "ignored" &&
			(event.event === "Interrupt" || event.event === "StopFailure");
		if (
			(event.kind === "stop" || event.kind === "session-end" || turnBroken) &&
			!event.agentId &&
			!event.agentType
		)
			endUserTurn(projectRoot, event.sessionId);
		let decision: HookDecision;
		if (event.kind === "stop") {
			const state = readState(stateFilePath(projectRoot));
			const { skill } = skillSignalContext(state, event.sessionId);
			if (!event.agentId && skill && skill !== "review") {
				try {
					recordSkillSession(projectRoot, skill, event.sessionId);
				} catch (error) {
					logHookError(
						projectRoot,
						source,
						"Stop",
						new Error(`Could not record skill activity: ${error}`, {
							cause: error,
						}),
					);
				}
			}
			// Stop checks belong to the task flow while a task is open, and to
			// plain test verification otherwise.
			const { task } = state;
			const stopGate = task && task.phase !== "done" ? "tdd" : "verify";
			// A feature in a doc step (research…plan) owns Stop: no tests yet.
			// A finished plan task (checklist, hand-off) and the evaluation
			// come next; otherwise the normal verification runs.
			decision =
				(hasBaseline ? baselineStop(projectRoot) : undefined) ??
				featureStop(projectRoot, event.sessionId) ??
				(config.mode === "inherit" && levels.tdd !== "shadow"
					? await characterizationStop(projectRoot, config, runTest)
					: undefined) ??
				(await featureTaskStop(projectRoot, event.sessionId, config)) ??
				(levels[stopGate] === "shadow"
					? { type: "allow" }
					: await verifyStop(event, projectRoot));
			// Workspace repos get the feature branch on their first change; a
			// rewritten history is reported once, so it rides along with any
			// other Stop reason instead of waiting for an allowed Stop.
			const repoNote =
				config.repos && !event.agentId
					? syncRepoBranches(projectRoot)
					: undefined;
			if (repoNote) {
				if (decision.type === "allow")
					decision = { type: "continue", reason: repoNote };
				else if ("reason" in decision)
					decision = {
						...decision,
						reason: `${decision.reason}\n\n${repoNote}`,
					};
				else
					decision = { ...decision, text: `${decision.text}\n\n${repoNote}` };
			}
			if (
				decision.type === "allow" &&
				!event.agentId &&
				levels.context !== "shadow"
			) {
				const reason = handoffReminder(projectRoot, event.sessionId, config);
				if (reason) decision = { type: "continue", reason };
			}
		} else if (event.kind === "subagent-start") {
			decision = handleSubagentStart(event, projectRoot);
			const role = resolveAgentRole(
				event.agentType,
				projectRoot,
				source,
				config,
			);
			const phase = readState(stateFilePath(projectRoot)).feature?.phase;
			const skill = role && agentSkill(role, phase);
			if (decision.type === "allow" && skill) {
				const hint = projectSkillHint(
					projectRoot,
					skill,
					role === "reviewer" || role === "debugger" ? source : undefined,
				);
				decision = {
					type: "context",
					text:
						hint ??
						`trume: use ${skillName(skill, config.install)} for the assigned ${role} work.`,
				};
			}
		} else if (event.kind === "subagent-stop") {
			if (
				resolveAgentRole(event.agentType, projectRoot, source, config) ===
				"reviewer"
			) {
				try {
					recordSkillSession(projectRoot, "review", event.sessionId);
				} catch (error) {
					logHookError(
						projectRoot,
						source,
						"SubagentStop",
						new Error(`Could not record skill activity: ${error}`, {
							cause: error,
						}),
					);
				}
			}
			decision = handleSubagentStop(event, projectRoot);
		} else if (event.kind === "session-start" || event.kind === "prompt") {
			const startup = event.kind === "session-start";
			const taskStart = startup
				? startNextTask(projectRoot, event.sessionId)
				: undefined;
			const state = readState(stateFilePath(projectRoot));
			const { feature, task } = state;
			const active = feature?.phase === "closed" ? undefined : feature;
			const openTask = task?.phase === "done" ? undefined : task;
			const step =
				openTask?.phase ??
				(active?.route === "fix" ? "fix" : active?.phase) ??
				(hasBaseline && !active && !state.baselineApproval ? "baseline" : "");
			const skill =
				skillSignalContext(state).skill ??
				(step === "evaluate"
					? "ship"
					: step === "baseline"
						? "research"
						: undefined);
			const workId = openTask?.id ?? active?.id;
			const { changed, firstStart } =
				event.agentId || event.agentType
					? { changed: false, firstStart: false }
					: workflowAnnouncement(
							projectRoot,
							event.sessionId,
							step ? `${active?.id ?? ""}:${openTask?.id ?? ""}:${step}` : "",
							startup,
						);
			const hint =
				(startup || changed) && !event.agentId && !event.agentType
					? taskContextLine(task, {
							mainImplements: config.execution === "single",
							cli: source,
							models: config.models,
							install: config.install,
							execution: config.execution,
							debugger: config.debugger,
						})
					: undefined;
			const hygiene: { lines: (string | undefined)[]; notice?: string } =
				event.kind === "session-start"
					? {
							lines: [loadHandoff(projectRoot)?.trimEnd(), taskStart],
						}
					: levels.context === "shadow"
						? { lines: [] }
						: promptHygiene(projectRoot, event.sessionId, config);
			const indexedInputs =
				event.kind === "session-start" ? digestedFiles(projectRoot) : undefined;
			const lines = [
				event.kind === "session-start" && config.install === "link"
					? refreshLinkSkills(projectRoot, config.clis)
					: undefined,
				...promptLines,
				...hygiene.lines,
				startup
					? `trume: read ${workflowFile} and run trume status.${step ? ` Current step: ${step.toUpperCase()}${workId ? ` (${workId})` : ""}.` : ""} Use ${skillName("next", config.install)} to resume open work.`
					: undefined,
				firstStart && skill
					? `trume: step → skill: ${step.toUpperCase()} → ${skillName(skill, config.install)}.`
					: undefined,
				(startup || changed) &&
				config.mode === "inherit" &&
				state.feature?.route === "fix"
					? "trume: Inherit Quick Fix requires passing characterization before editing inherited files. Link each test with a trume-characterizes comment and stop to verify it."
					: undefined,
				(startup || changed) && hasBaseline
					? baselineContext(projectRoot, state)
					: undefined,
				event.kind === "session-start"
					? state.feature?.initialInputFiles?.some(
							(file) => !indexedInputs?.has(file),
						) && ["grill", "research"].includes(state.feature.phase)
						? initialDigestGuide()
						: inputChangeLine(projectRoot)
					: undefined,
				!startup && changed && active
					? featureContextLine(active, config.install, projectRoot)
					: undefined,
				hint,
				startup || changed ? projectSkillHint(projectRoot, skill) : undefined,
			].filter((line): line is string => line !== undefined);
			decision = lines.length
				? {
						type: "context",
						text: `${lines.join("\n")}\n`,
						...(hygiene.notice && { notice: hygiene.notice }),
					}
				: { type: "allow" };
		} else {
			if (
				event.kind === "tool-post" &&
				event.tool.kind === "question" &&
				event.result.ok !== false &&
				!event.agentId &&
				!event.agentType
			)
				recordQuestionAnswer(projectRoot, event.sessionId, event.result.output);
			if (event.kind === "tool-post" && event.result.ok === false) {
				handleSubagentToolFailure(event, projectRoot);
			}
			recordEvidence(event, projectRoot, config);
			const state = readState(stateFilePath(projectRoot));
			const guardDecision = guard(event, projectRoot, {
				clis: config.clis,
				// Codex skips its own prompt rules when it runs with approvals
				// off, so trume must not count on them then.
				...(source === "codex" &&
					hasCodexSafetyRules(projectRoot) &&
					(payload as { permission_mode?: unknown }).permission_mode !==
						"bypassPermissions" && {
						isNativePrompted: isCodexNativePrompted,
					}),
				state,
				testConfig: config,
				execution: config.execution,
				foundationPending:
					state.feature?.phase === "grill" &&
					foundationProblems(projectRoot, config).length > 0,
				...(state.task && { task: state.task }),
				...(state.feature && { feature: state.feature }),
				...(event.kind === "tool-pre" && {
					otherTaskFiles: filesOfOtherTasks(projectRoot, state),
					...(config.mode === "inherit" && {
						needsCharacterization: characterizationGuard(
							projectRoot,
							config,
							state,
						),
					}),
				}),
				paths: config.paths,
				readOnly: config.readOnly ?? [],
				models: config.models,
			});
			const gated = applyGateLevel(guardDecision, levels);
			decision = gated;
			if (
				event.kind === "tool-pre" &&
				gated.type === "allow" &&
				!event.agentId &&
				!event.agentType &&
				event.tool.kind === "shell"
			) {
				const command = (event.tool.input as { command?: unknown } | null)
					?.command;
				if (typeof command === "string") {
					const invocations = trumeInvocations(command);
					if (
						invocations.some(
							([verb, ...args]) => verb === "next" && !args.length,
						)
					)
						recordNextInvocation(
							projectRoot,
							event.sessionId,
							source === "claude"
								? readClaudeContextTokens(event.transcriptPath)
								: undefined,
						);
					if (Object.hasOwn(state.userPrompts ?? {}, event.sessionId)) {
						const commands = invocations.filter(
							(args) =>
								needsPrompt(args, state, config) ||
								(args[0] === "approve" && approvalTarget(args.slice(1), state)),
						);
						if (commands.length)
							allowPromptCommands(projectRoot, event.sessionId, commands);
					}
				}
			}
			if (
				event.kind === "tool-pre" &&
				(guardDecision.type === "ask" || guardDecision.type === "block")
			) {
				const { command: guardedCommand } = guardDecision;
				appendGuardAudit(projectRoot, {
					...((gated.type === "block" ||
						(gated.type === "ask" && source === "codex")) &&
						skillSignalContext(state, event.sessionId)),
					cli: event.cli,
					event: event.kind,
					tool: event.tool.name,
					decision: gated.type,
					level: guardDecision.requiresAuthorization
						? "hard"
						: levels[categoryGate(guardDecision.category)],
					category: guardDecision.category,
					reason: guardDecision.reason,
					...(guardedCommand !== undefined && { command: guardedCommand }),
					targets: guardDecision.targets,
				});
			}
		}
		const response =
			source === "claude"
				? claudeResponse(event, decision)
				: codexResponse(event, decision);
		if (response.stdout) process.stdout.write(response.stdout);
		process.exitCode = response.exitCode;
	} catch (error) {
		projectRoot ??= findProjectRoot(process.cwd());
		if (!projectRoot) process.exit(0);
		const failure = error instanceof Error ? error : new Error(String(error));
		const { message } = failure;
		const name = envelope?.hook_event_name;
		const event = typeof name === "string" ? name : "unknown";
		const conflict = error instanceof OverlayConflict;
		const allowStop =
			(event === "Stop" || event === "SubagentStop") &&
			envelope?.stop_hook_active === true;
		const reason = (
			conflict
				? `trume: ${message}`
				: allowStop
					? `trume: internal error in ${event}, allowing the stop to avoid a loop: ${message}`
					: `trume: internal error (${event}): ${message}`
		).replace(/[\r\n\u2028\u2029]+/g, " ");
		console.error(reason);
		// Codex ignores exit 2 (and any JSON sent with it), so block with the
		// JSON + exit 0 shape both CLIs honour. Events with nothing to block exit 2.
		const kind = allowStop ? undefined : blockingKinds.get(event);
		if (kind) {
			const blockedReason = `${reason}\nNext: ${conflict ? "Inspect the saved and bundled versions, then resolve the overlay conflict." : "Read .trume/errors.jsonl if available, fix the cause, then retry the current step."}`;
			const decision =
				kind === "stop" || kind === "subagent-stop"
					? ({ type: "continue", reason: blockedReason } as const)
					: ({ type: "block", reason: blockedReason } as const);
			const response = encodeHookResponse({ cli: source, kind }, decision);
			process.stdout.write(response.stdout);
			process.exitCode = response.exitCode;
		} else {
			process.exitCode = allowStop ? 0 : 2;
		}
		if (!conflict) logHookError(projectRoot, source, event, failure);
	}
}

const [, , command, ...commandArgs] = process.argv;
if (
	command === undefined ||
	command === "--help" ||
	command === "-h" ||
	command === "help"
) {
	const tty = process.stdout.isTTY;
	if (tty) console.log(`${renderBanner(useColor(tty))}\n`);
	console.log(
		[
			"Usage: trume <command>",
			"",
			"  init [--mode <mode>] [--lang <language>] [--install link|vendor|plugin] [--cli claude|codex|both] [--execution single|multi] [--yes] [--force]",
			"  upgrade [--install link|vendor] [--cli claude|codex|both] [--dry-run]",
			"  add taste [--cli claude|codex|both]   Install the taste-skill website design plugin",
			"  feature, fix, next, done, approve, revise   Run workflow commands",
			"  task, agents, docs            Manage tasks, agents, and documents",
			"  inputs changed|digest         Inspect or authorize input digest refresh",
			`  ${testCommandUsage.slice("trume ".length)}`,
			"  status, doctor, resume        Inspect or resume a project",
			"  override, feedback, overlay   Manage gates, feedback, and overlays",
			"  help, -h, --help, --version   Show help or the version",
		].join("\n"),
	);
} else if (command === "--version") {
	console.log(trumeVersion);
} else if (command === "init") {
	const existing = findProjectRoot(process.cwd());
	const prompt =
		existing && takeCommandPrompt(existing, ["init", ...commandArgs]);
	process.exitCode = await runInitCli(
		commandArgs,
		undefined,
		prompt || undefined,
	);
} else if (command === "upgrade") {
	process.exitCode = runUpgradeCli(commandArgs);
} else if (command === "add") {
	process.exitCode = await runAddCli(commandArgs);
} else {
	await runCommand(command, commandArgs);
}

import { readFileSync } from "node:fs";
import { featureTaskStop } from "../core/feature-tasks.ts";
import { appendFeedback } from "../core/feedback.ts";
import {
	parseTestCommandArgs,
	setTestCommand,
	testCommandUsage,
} from "../core/foundation.ts";
import {
	clearOverride,
	type Gate,
	gates,
	parseDuration,
	setOverride,
} from "../core/gates.ts";
import { runInputs } from "../core/inputs.ts";
import { readProjectConfig } from "../core/project.ts";
import { doctor, resume, statusReport } from "../core/project-commands.ts";
import { findProjectRoot } from "../core/raw-log.ts";
import { takeNextInvocation } from "../core/sessions.ts";
import { nameSkills } from "../core/skill-names.ts";
import { readState, stateFilePath, updateState } from "../core/state.ts";
import { formatTaskStatus, startTask } from "../core/task.ts";
import { reopenTest } from "../core/test-lock.ts";
import {
	needsUserAnswer,
	promptNotice,
	takeCommandPrompt,
} from "../core/user-turn.ts";
import { userCommand } from "../core/workflow-actions.ts";
import { startTaskWorktree } from "../core/worktree.ts";
import { runHook } from "../hooks/hook-main.ts";
import { overlayAsset } from "../overlays/overlay-assets.ts";
import { overlayEvidence, proposeOverlay } from "../overlays/overlay-drafts.ts";
import {
	applyOverlay,
	effectiveOverlay,
	rollbackOverlay,
	savedOverlay,
} from "../overlays/overlay-store.ts";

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
			// A task past TEST (or with locked tests) would lose its phase,
			// test lock and retry count; a fresh TEST task has nothing to lose.
			const open = readState(stateFilePath(root)).task;
			if (
				open &&
				open.phase !== "done" &&
				(open.phase !== "test" || Object.keys(open.lockedTests).length)
			)
				throw new Error(
					`Task ${open.id} is still at step ${open.phase.toUpperCase()}. Finish it first.`,
				);
			const task = startTask(root, { id, reqs });
			console.log(formatTaskStatus(task));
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
			'task needs a subcommand: "start", "worktree" or "reopen-test".',
		);
		process.exit(2);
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
			process.stdout.write(
				nameSkills(
					effectiveOverlay(root, asset),
					readProjectConfig(root).install,
				),
			);
		} else if (argument === "--base") {
			process.stdout.write(
				nameSkills(asset.base, readProjectConfig(root).install),
			);
		} else if (argument === "--saved" || argument === "--previous-base") {
			const saved = savedOverlay(root, asset);
			if (!saved) throw new Error(`No saved overlay for ${kind} ${id}.`);
			process.stdout.write(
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
		process.stdout.write(`${overlayEvidence(root, asset)}\n`);
	} else if (action === "propose" && args.length === 3) {
		const result = proposeOverlay(root, asset);
		process.stdout.write(`${result.text}\n`);
		return result.code;
	} else {
		throw new Error(overlayUsage);
	}
	return 0;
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

export async function runCommand(
	command: string,
	commandArgs: string[],
	hookInput?: string,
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
				? await (await import("../core/docs.ts")).runDocs(
						root,
						cwd,
						commandArgs,
					)
				: runInputs(root, commandArgs);
		console.log(result.lines.join("\n"));
		process.exit(result.code);
	}

	if (command !== "hook") {
		console.error(
			`Unknown trume command "${command}". Run trume --help for available commands.`,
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
	await runHook(source, projectHook, hookInput);
}

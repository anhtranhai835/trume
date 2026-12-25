import { readFileSync } from "node:fs";
import { agyResponse, agySubagents, agyToEvent } from "../adapters/agy.ts";
import { claudeResponse, claudeToEvent } from "../adapters/claude.ts";
import { codexResponse, codexToEvent } from "../adapters/codex.ts";
import { cursorResponse, cursorToEvent } from "../adapters/cursor.ts";
import { baselineContext, baselineStop } from "../core/baseline.ts";
import {
	characterizationGuard,
	characterizationStop,
} from "../core/characterize.ts";
import { nextFeatureLine } from "../core/feature.ts";
import { featureContextLine } from "../core/feature-documents.ts";
import { featureStop } from "../core/feature-stop.ts";
import { featureTaskStop, startNextTask } from "../core/feature-tasks.ts";
import { foundationProblems } from "../core/foundation.ts";
import {
	applyGateLevel,
	guardLevel,
	workflowGateLevels,
} from "../core/gates.ts";
import { inputChangeLine } from "../core/inputs.ts";
import { skillDir, trumeCommand } from "../core/install-paths.ts";
import { isReadOnlyRole, resolveAgentRole } from "../core/models.ts";
import { readProjectConfig } from "../core/project.ts";
import { stuckNotes } from "../core/project-commands.ts";
import {
	appendGuardAudit,
	appendHookError,
	ensureRuntimeDir,
	findProjectRoot,
} from "../core/raw-log.ts";
import { newRepoWarning, syncRepoBranches } from "../core/repos.ts";
import {
	handleSubagentStart,
	handleSubagentStop,
	handleSubagentToolFailure,
} from "../core/review.ts";
import {
	recordNextInvocation,
	workflowAnnouncement,
} from "../core/sessions.ts";
import { nameSkills, skillName } from "../core/skill-names.ts";
import {
	recordSkillSession,
	skillSignalContext,
} from "../core/skill-signals.ts";
import {
	type Feature,
	readState,
	stateFilePath,
	updateState,
	withNewest,
} from "../core/state.ts";
import { taskStepLine } from "../core/task.ts";
import { filesOfOtherTasks } from "../core/task-locks.ts";
import { parkedTests, verifyLockedTestHashes } from "../core/test-lock.ts";
import { runTest } from "../core/test-runner.ts";
import {
	allowPromptCommands,
	endUserTurn,
	recordQuestionAnswer,
	recordUserPrompt,
} from "../core/user-turn.ts";
import { recordSessionBaseline, verifyStop } from "../core/verify.ts";
import { pendingInitialDigestGuide } from "../core/workflow-actions.ts";
import { agentSkill, claudePreloadsSkill } from "../install/agents.ts";
import { refreshLinkSkills } from "../install/project-install.ts";
import { overlayAsset } from "../overlays/overlay-assets.ts";
import {
	activeOverlay,
	effectiveOverlay,
	OverlayConflict,
} from "../overlays/overlay-store.ts";
import type { HookDecision, HookEvent, HookResponse } from "./event.ts";
import { guard, mergeTargets, needsPrompt } from "./guard.ts";
import { claudePlanExit } from "./plan-approval.ts";
import { trumeInvocations } from "./shell.ts";
import { askBlocks, type HookCli } from "./types.ts";

const hosts: Record<
	HookCli,
	{
		toEvent: (raw: unknown) => HookEvent;
		response: (
			event: Pick<HookEvent, "cli" | "kind">,
			decision: HookDecision,
		) => HookResponse;
	}
> = {
	claude: { toEvent: claudeToEvent, response: claudeResponse },
	codex: { toEvent: codexToEvent, response: codexResponse },
	cursor: { toEvent: cursorToEvent, response: cursorResponse },
	agy: { toEvent: agyToEvent, response: agyResponse },
};

// Plan cannot start until the foundation is complete, so the stack files stay
// writable in every step before it.
const foundationPhases = new Set<Feature["phase"]>([
	"grill",
	"spec",
	"design",
	"plan",
]);

// Event names of every host whose hook can block or continue.
const blockingKinds = new Map<string, HookEvent["kind"]>([
	["PreToolUse", "tool-pre"],
	["UserPromptSubmit", "prompt"],
	["Stop", "stop"],
	["SubagentStop", "subagent-stop"],
	["preToolUse", "tool-pre"],
	["beforeSubmitPrompt", "prompt"],
	["stop", "stop"],
	["subagentStop", "subagent-stop"],
	["PreInvocation", "prompt"],
]);

// `inline` gives the overlay text itself: reviewer and debugger runs cannot
// run shell commands to read it.
function projectSkillHint(
	root: string,
	skill: string | undefined,
	inlineFor?: HookCli,
): string | undefined {
	if (!skill) return undefined;
	const asset = overlayAsset("skill", skill);
	try {
		if (!activeOverlay(root, asset)) return undefined;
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
		return `trume: this project has an overlay for ${name}. ${references}\n\n${nameSkills(effectiveOverlay(root, asset), install)}`;
	}
	return `trume: this project has an overlay for ${name}. Read the effective instructions with \`${trumeCommand()} overlay show skill ${skill}\`. Use the skill's directory for relative references.`;
}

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
export async function runHook(
	source: HookCli,
	projectHook: boolean,
	input?: string,
): Promise<void> {
	let envelope:
		| {
				name: unknown;
				stopActive: boolean;
				permission_mode?: unknown;
		  }
		| undefined;
	let rootForError: string | undefined;
	try {
		// On Windows, Cursor pipes the payload through PowerShell 5.1, which
		// starts it with a byte order mark.
		const payload: unknown = JSON.parse(
			(input ?? readFileSync(0, "utf8")).replace(/^\uFEFF/, ""),
		);
		const fields =
			typeof payload === "object" && payload !== null
				? (payload as Record<string, unknown>)
				: {};
		// Cursor also runs the Claude project hooks it imports from
		// .claude/settings.json; its own hooks come from .cursor/hooks.json.
		if (source === "claude" && "cursor_version" in fields) return;
		const name = fields.hook_event_name ?? fields.hookEventName;
		if (name !== undefined)
			envelope = {
				name,
				permission_mode: fields.permission_mode,
				stopActive:
					fields.stop_hook_active === true ||
					fields.continuationActive === true ||
					(typeof fields.loop_count === "number" && fields.loop_count > 0),
			};
		const workspaces = fields.workspace_roots ?? fields.workspacePaths;
		// Cursor on Windows names a workspace "/c:/project". A window can have
		// several folders open, and the project need not be the first.
		const roots = (Array.isArray(workspaces) ? workspaces : [])
			.filter((root): root is string => typeof root === "string")
			.map((root) => root.replace(/^\/(?=[a-z]:)/i, ""));
		let cwd =
			fields.cwd || (roots.find((root) => findProjectRoot(root)) ?? roots[0]);
		if ((source === "cursor" || source === "agy") && typeof cwd === "string") {
			cwd = cwd.replace(/^\/(?=[a-z]:)/i, "");
			fields.cwd = cwd;
		}
		// Claude's cwd follows the agent out of the project (a sibling
		// checkout), and Codex 0.180 sends the folder each command runs in. The
		// project dir and the folder Codex starts hooks in stay where they are.
		const home =
			source === "claude"
				? process.env.CLAUDE_PROJECT_DIR
				: source === "codex"
					? process.cwd()
					: undefined;
		const owner = home ? findProjectRoot(home) : undefined;
		const projectRoot =
			owner ?? findProjectRoot(typeof cwd === "string" ? cwd : process.cwd());
		if (!projectRoot) process.exit(0);
		rootForError = projectRoot;
		const config = readProjectConfig(projectRoot);
		if (
			projectHook !== (config.install !== "plugin") ||
			!config.clis.includes(source)
		)
			return;

		if (!envelope) throw new Error("missing hook_event_name");

		let event = hosts[source].toEvent(payload);
		// agy reports the last user input before every model call; only the
		// first call of a turn is the prompt.
		if (
			source === "agy" &&
			event.kind === "prompt" &&
			readState(stateFilePath(projectRoot)).userPrompts?.[event.sessionId]
				?.prompt === event.prompt.trim().slice(0, 300)
		)
			event = { ...event, kind: "ignored", event: "PreInvocation" };
		// Cursor's tool calls do not name their subagent. A subagent has its own
		// conversation, where the user never typed a prompt, so a call from there
		// belongs to the run that started last.
		if (source === "cursor" && event.kind === "tool-pre") {
			const { agentTypes, userPrompts } = readState(stateFilePath(projectRoot));
			const run = Object.entries(agentTypes ?? {}).at(-1);
			if (run && !Object.hasOwn(userPrompts ?? {}, event.sessionId))
				event = { ...event, agentId: run[0], agentType: run[1] };
		}
		if (source === "agy") {
			const agentType =
				event.agentId &&
				readState(stateFilePath(projectRoot)).agentTypes?.[event.agentId];
			if (agentType) event = { ...event, agentType };
			for (const agent of agySubagents(event)) {
				ensureRuntimeDir(projectRoot);
				updateState(stateFilePath(projectRoot), (state) => {
					state.agentTypes = withNewest(
						state.agentTypes,
						agent.agentId,
						agent.agentType,
					);
				});
				const { cli, sessionId, cwd } = event;
				handleSubagentStart(
					{ cli, sessionId, cwd, kind: "subagent-start", ...agent },
					projectRoot,
				);
			}
		}
		if (event.kind === "session-start")
			recordSessionBaseline(event, projectRoot);
		if (event.kind === "prompt" && !event.agentId)
			recordUserPrompt(projectRoot, event.sessionId, event.prompt);
		const hasBaseline =
			config.mode === "inherit" || config.mode === "migration";
		const levels = workflowGateLevels(projectRoot, config);
		// A turn the user interrupts (Codex) or an API error ends (Claude
		// StopFailure) never reaches Stop, but it ends the turn all the same.
		const turnBroken =
			event.kind === "ignored" &&
			(event.event === "Interrupt" || event.event === "StopFailure");
		// A Stop that trume sends back continues the same turn, so the turn ends
		// only once Stop lets the agent go (below).
		if ((event.kind === "session-end" || turnBroken) && !event.agentId)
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
			let repoSyncPending = Boolean(config.repos && !event.agentId);
			const syncStopRepos = () => {
				if (!repoSyncPending) return undefined;
				repoSyncPending = false;
				return syncRepoBranches(projectRoot);
			};
			decision =
				(hasBaseline ? baselineStop(projectRoot) : undefined) ??
				featureStop(
					projectRoot,
					event.sessionId,
					false,
					source,
					source === "claude" && envelope.permission_mode === "plan",
				) ??
				(config.mode === "inherit" && levels.tdd !== "shadow"
					? await characterizationStop(projectRoot, config, runTest)
					: undefined) ??
				(await featureTaskStop(
					projectRoot,
					event.sessionId,
					config,
					false,
					syncStopRepos,
				)) ??
				(levels.verify === "shadow" && stopGate === "verify"
					? { type: "allow" }
					: await verifyStop(
							event,
							projectRoot,
							levels[stopGate] !== "shadow",
						));
			// Workspace repos get the feature branch on their first change; a
			// warning is reported once, so it rides along with any other Stop
			// reason instead of waiting for an allowed Stop.
			const repoNote = syncStopRepos();
			if (repoNote && newRepoWarning(projectRoot, repoNote)) {
				if (decision.type === "allow")
					decision = { type: "continue", reason: repoNote };
				else
					decision = {
						...decision,
						reason: `${decision.reason}\n\n${repoNote}`,
					};
			}
			// agy stops while background work still runs, then repeats the user's
			// old message when that work wakes it.
			if (
				!event.agentId &&
				decision.type === "allow" &&
				fields.fullyIdle !== false
			)
				endUserTurn(projectRoot, event.sessionId);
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
			if (decision.type === "allow" && role && skill) {
				const name = skillName(skill, config.install);
				const preloaded =
					source === "claude" && claudePreloadsSkill(projectRoot, role, name);
				const readOnly = isReadOnlyRole(role);
				const hint = projectSkillHint(
					projectRoot,
					skill,
					readOnly ? source : undefined,
				);
				if (hint || !preloaded)
					decision = {
						type: "context",
						text: hint ?? `trume: use ${name} for the assigned ${role} work.`,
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
				(step === "baseline" ? "research" : undefined);
			const workId = openTask?.id ?? active?.id;
			const failedReview =
				!startup && task?.phase === "code" && task.reviewStatus === "failed"
					? task.lastReviewFile
					: undefined;
			const { changed } = event.agentId
				? { changed: false }
				: workflowAnnouncement(
						projectRoot,
						event.sessionId,
						step
							? `${active?.id ?? ""}:${openTask?.id ?? ""}:${step}${failedReview ? `:${failedReview}` : ""}`
							: "",
						startup,
					);
			const hint =
				(startup || changed) && !event.agentId
					? taskStepLine(state, config)
					: undefined;
			const lines = [
				event.kind === "session-start" && config.install === "link"
					? refreshLinkSkills(projectRoot, config.clis)
					: undefined,
				event.kind === "session-start" ? taskStart : undefined,
				startup
					? step
						? `trume: ${workId ?? "Project"} · ${step.toUpperCase()}.`
						: `trume: No open work. Ask what to build. ${nextFeatureLine(projectRoot, feature?.id) ?? ""}`.trimEnd()
					: undefined,
				startup && Object.values(levels).some((level) => level !== "hard")
					? `trume: Gates: ${Object.entries(levels)
							.filter(([, level]) => level !== "hard")
							.map(([gate, level]) => `${gate}=${level}`)
							.join(", ")}.`
					: undefined,
				startup && skill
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
					? (pendingInitialDigestGuide(projectRoot, state.feature) ??
						inputChangeLine(projectRoot))
					: undefined,
				(startup || changed) && active && !openTask
					? featureContextLine(active, config.install, projectRoot, source)
					: undefined,
				hint,
				...(startup && !event.agentId && step !== "design"
					? stuckNotes(projectRoot, state).map((line) => `trume: ${line}`)
					: []),
				hint && failedReview
					? `Reusable rule? Log a skill lesson citing the review report. Project-specific? Fix ${state.parent && config.repos ? "trume/component-catalog.md" : "trume/glossary.md, trume/component-catalog.md or an ADR"} in this fix.`
					: undefined,
				startup || changed ? projectSkillHint(projectRoot, skill) : undefined,
			].filter((line): line is string => line !== undefined);
			decision = lines.length
				? { type: "context", text: `${lines.join("\n")}\n` }
				: { type: "allow" };
		} else if (
			(event.kind === "tool-pre" || event.kind === "tool-post") &&
			event.tool.kind === "plan-exit"
		) {
			decision = claudePlanExit(projectRoot, event, event.tool);
		} else {
			if (
				event.kind === "tool-post" &&
				event.tool.kind === "question" &&
				event.result.ok !== false &&
				!event.agentId
			)
				recordQuestionAnswer(
					projectRoot,
					event.sessionId,
					event.result.output,
					event.tool.input,
				);
			if (event.kind === "tool-post" && event.result.ok === false) {
				handleSubagentToolFailure(event, projectRoot);
			}
			const state = readState(stateFilePath(projectRoot));
			const guardDecision = guard(event, projectRoot, {
				clis: config.clis,
				state,
				testConfig: config,
				execution: config.execution,
				levels,
				foundationPending:
					state.feature !== undefined &&
					foundationPhases.has(state.feature.phase) &&
					foundationProblems(projectRoot, config).length > 0,
				...(event.kind === "tool-pre" && {
					brokenLocks: () =>
						verifyLockedTestHashes(projectRoot, {
							...parkedTests(state.feature?.tasks),
							...state.task?.lockedTests,
						}),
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
			});
			const gated = applyGateLevel(guardDecision, levels);
			decision = gated;
			if (
				event.kind === "tool-pre" &&
				gated.type === "allow" &&
				!event.agentId &&
				event.tool.kind === "shell"
			) {
				const invocations = trumeInvocations(event.tool.input.command);
				if (
					invocations.some(([verb, ...args]) => verb === "next" && !args.length)
				)
					recordNextInvocation(projectRoot, event.sessionId);
				if (Object.hasOwn(state.userPrompts ?? {}, event.sessionId)) {
					const commands = invocations.filter((args) =>
						needsPrompt(args, state, projectRoot, config),
					);
					if (commands.length)
						allowPromptCommands(projectRoot, event.sessionId, commands);
				}
			}
			if (
				event.kind === "tool-pre" &&
				(guardDecision.type === "ask" || guardDecision.type === "block")
			) {
				const { command: guardedCommand } = guardDecision;
				if (
					guardDecision.category === "gh-pr-merge" &&
					guardedCommand &&
					!event.agentId
				)
					updateState(stateFilePath(projectRoot), (latest) => {
						latest.pendingMerges = withNewest(
							latest.pendingMerges,
							event.sessionId,
							[
								...new Set([
									...(latest.pendingMerges?.[event.sessionId] ?? []),
									...mergeTargets(
										guardedCommand,
										config.repos !== undefined,
									).filter(Boolean),
								]),
							],
						);
					});
				appendGuardAudit(projectRoot, {
					...((gated.type === "block" ||
						(gated.type === "ask" && askBlocks(source))) &&
						skillSignalContext(state, event.sessionId)),
					cli: event.cli,
					event: event.kind,
					tool: event.tool.name,
					decision: gated.type,
					level: guardLevel(guardDecision, levels),
					category: guardDecision.category,
					reason: guardDecision.reason,
					...(guardedCommand !== undefined && { command: guardedCommand }),
					targets: guardDecision.targets,
				});
			}
		}
		const response = hosts[source].response(event, decision);
		if (response.stdout) process.stdout.write(response.stdout);
		process.exitCode = response.exitCode;
	} catch (error) {
		const projectRoot = rootForError ?? findProjectRoot(process.cwd());
		if (!projectRoot) process.exit(0);
		const failure = error instanceof Error ? error : new Error(String(error));
		const { message } = failure;
		const name = envelope?.name;
		const event = typeof name === "string" ? name : "unknown";
		const conflict = error instanceof OverlayConflict;
		const allowStop =
			(blockingKinds.get(event) === "stop" ||
				blockingKinds.get(event) === "subagent-stop") &&
			envelope?.stopActive === true;
		const reason = (
			conflict
				? `trume: ${message}`
				: allowStop
					? `trume: internal error in ${event}, allowing the stop to avoid a loop: ${message}`
					: `trume: internal error (${event}): ${message}`
		).replace(/[\r\n\u2028\u2029]+/g, " ");
		console.error(reason);
		// A broken project file blocks the tool call that would fix it too.
		const next = conflict
			? "Inspect the saved and bundled versions, then resolve the overlay conflict."
			: "Read .trume/errors.jsonl if available. If every tool call fails like this, you cannot fix it: ask the user to run trume doctor in a terminal and fix the file that it names.";
		// Codex ignores exit 2 (and any JSON sent with it), so block with the
		// JSON + exit 0 shape both CLIs honour. Events with nothing to block exit 2.
		const kind = allowStop ? undefined : blockingKinds.get(event);
		if (event === "SessionStart" || event === "sessionStart") {
			const response = hosts[source].response(
				{ cli: source, kind: "session-start" },
				{
					type: "context",
					text: `${reason}\nStartup status unavailable. Next: ${next}`,
				},
			);
			process.stdout.write(response.stdout);
			process.exitCode = response.exitCode;
		} else if (kind) {
			const blockedReason = `${reason}\nNext: ${next}`;
			const decision =
				kind === "stop" || kind === "subagent-stop"
					? ({ type: "continue", reason: blockedReason } as const)
					: ({ type: "block", reason: blockedReason } as const);
			const response = hosts[source].response({ cli: source, kind }, decision);
			process.stdout.write(response.stdout);
			process.exitCode = response.exitCode;
		} else {
			process.exitCode = allowStop ? 0 : 2;
		}
		if (!conflict) logHookError(projectRoot, source, event, failure);
	}
}

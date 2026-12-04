// Gate levels and user overrides. The user is in charge: any gate, including
// the test lock and trume's own files, can be opened for a while. Only the
// user can open one (a `!trume` line in their own prompt, or the CLI); the
// agent cannot, so a failing run or injected text cannot unlock anything.

import type { GateLevel, ProjectConfig } from "../core/project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "../core/raw-log.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
} from "../core/state.ts";
import { relockTests } from "../core/task.ts";
import type { GuardCategory, GuardDecision } from "./guard.ts";

export const gates = ["verify", "tdd", "guard", "lock", "system"] as const;
export type Gate = (typeof gates)[number];
type Override = NonNullable<NonNullable<RuntimeState["overrides"]>[Gate]>;
export type Duration = { ms: number } | "task";

const hour = 3_600_000;
const maxOverrideMs = 24 * hour;

export function categoryGate(category: GuardCategory): Gate {
	switch (category) {
		case "locked-test":
			return "lock";
		case "trume-system":
		case "trume-command":
		case "readonly-repository":
			return "system";
		case "task-guard":
		case "reviewer-readonly":
		case "pr-review-gate":
			return "tdd";
		default:
			return "guard";
	}
}

// Lower a Guard decision by the level of the gate it belongs to: shadow lets
// it through (the caller still audits it), soft turns a block into a
// question, hard keeps it.
export function applyGateLevel(
	decision: GuardDecision,
	levels: Record<Gate, GateLevel>,
): GuardDecision {
	if (decision.type === "allow" || decision.requiresAuthorization)
		return decision;
	const level = levels[categoryGate(decision.category)];
	if (level === "shadow") return { type: "allow" };
	if (level === "soft" && decision.type === "block") {
		return { ...decision, type: "ask" };
	}
	return decision;
}

function isExpired(override: Override, state: RuntimeState, now: number) {
	if (override.until) return Date.parse(override.until) <= now;
	return state.task?.id !== override.task || state.task?.phase === "done";
}

function describe(override: Override): string {
	return override.until
		? `until ${override.until}`
		: `until task ${override.task} is done`;
}

function levelsFor(config: ProjectConfig, state: RuntimeState, now: number) {
	const levels: Record<Gate, GateLevel> = {
		...config.gates,
		lock: "hard",
		system: "hard",
	};
	const expired = gates.filter((gate) => {
		const override = state.overrides?.[gate];
		return override !== undefined && isExpired(override, state, now);
	});
	for (const gate of gates)
		if (state.overrides?.[gate] && !expired.includes(gate))
			levels[gate] = "shadow";
	return { levels, expired };
}

// The levels effectiveLevels would return, read without touching state or
// audit, for reports such as trume status.
export function currentLevels(
	projectRoot: string,
	config: ProjectConfig,
	now = Date.now(),
): Record<Gate, GateLevel> {
	return levelsFor(config, readState(stateFilePath(projectRoot)), now).levels;
}

// Configured levels with open overrides lowered to shadow. Expired overrides
// are removed (and audited) on the way.
export function effectiveLevels(
	projectRoot: string,
	config: ProjectConfig,
	now = Date.now(),
): Record<Gate, GateLevel> {
	const current = readState(stateFilePath(projectRoot));
	const { levels, expired } = levelsFor(config, current, now);
	if (expired.length) {
		// Test edits made while the lock was open become the locked version.
		if (expired.includes("lock")) relockTests(projectRoot);
		updateState(stateFilePath(projectRoot), (state) => {
			const overrides = { ...state.overrides };
			for (const gate of expired) delete overrides[gate];
			state.overrides = overrides;
		});
		for (const gate of expired) {
			appendTaskAudit(projectRoot, {
				action: "override-expired",
				taskId: "-",
				reason: `gate ${gate} override expired, back to ${levels[gate]}`,
				targets: [gate],
			});
		}
	}
	return levels;
}

export function setOverride(
	projectRoot: string,
	gate: Gate,
	duration: Duration,
	by: Override["by"],
	now = Date.now(),
): Override {
	ensureRuntimeDir(projectRoot);
	const override = updateState(stateFilePath(projectRoot), (state) => {
		let next: Override;
		if (duration === "task") {
			if (!state.task || state.task.phase === "done") {
				throw new Error(
					"No task is open, so the gate cannot be opened until the task is done.",
				);
			}
			next = { at: new Date(now).toISOString(), by, task: state.task.id };
		} else {
			const ms = Math.min(duration.ms, maxOverrideMs);
			next = {
				at: new Date(now).toISOString(),
				by,
				until: new Date(now + ms).toISOString(),
			};
		}
		state.overrides = { ...state.overrides, [gate]: next };
		return next;
	});
	appendTaskAudit(projectRoot, {
		action: "override-open",
		taskId: override.task ?? "-",
		reason: `the user opened gate ${gate} (${by}) ${describe(override)}`,
		targets: [gate],
	});
	return override;
}

export function clearOverride(
	projectRoot: string,
	gate: Gate,
	by: Override["by"],
): boolean {
	ensureRuntimeDir(projectRoot);
	if (gate === "lock" && readState(stateFilePath(projectRoot)).overrides?.lock)
		relockTests(projectRoot);
	const removed = updateState(stateFilePath(projectRoot), (state) => {
		if (!state.overrides?.[gate]) return false;
		const overrides = { ...state.overrides };
		delete overrides[gate];
		state.overrides = overrides;
		return true;
	});
	if (removed) {
		appendTaskAudit(projectRoot, {
			action: "override-close",
			taskId: "-",
			reason: `the user locked gate ${gate} again (${by})`,
			targets: [gate],
		});
	}
	return removed;
}

// "1h", "30m", "2h30m"; "task" until the open task is done; nothing means
// one hour.
export function parseDuration(text: string | undefined): Duration | undefined {
	if (text === undefined) return { ms: hour };
	if (/^task$/i.test(text)) return "task";
	const match = /^(?:(\d+)h)?(?:(\d+)m)?$/i.exec(text);
	if (!match || (!match[1] && !match[2])) return undefined;
	const ms = Number(match[1] ?? 0) * hour + Number(match[2] ?? 0) * 60_000;
	return ms > 0 ? { ms } : undefined;
}

type PromptCommand =
	| { action: "open"; gate: Gate; duration: Duration }
	| { action: "close"; gate: Gate }
	| { action: "error"; line: string };

const commandLine = /^\s*!trume\s+(\S+)\s+(\S+)(?:\s+(\S+))?\s*$/i;

const openVerbs = new Set(["open"]);
const closeVerbs = new Set(["lock", "close"]);

// A `!trume open|lock …` line; other `!trume` verbs belong to other commands.
export function isGateCommand(line: string): boolean {
	const verb = /^\s*!trume\s+(\S+)/i.exec(line)?.[1]?.toLowerCase();
	return verb !== undefined && (openVerbs.has(verb) || closeVerbs.has(verb));
}

// Only lines starting with `!trume` count; nothing is guessed from prose.
export function parsePromptCommands(prompt: string): PromptCommand[] {
	const commands: PromptCommand[] = [];
	for (const raw of prompt.split(/\r?\n/)) {
		if (!isGateCommand(raw)) continue;
		const line = raw.trim();
		const match = commandLine.exec(raw);
		const verb = match?.[1]?.toLowerCase();
		const gate = match?.[2]?.toLowerCase() as Gate | undefined;
		if (!match || !gate || !gates.includes(gate)) {
			commands.push({ action: "error", line });
			continue;
		}
		if (verb && openVerbs.has(verb)) {
			const duration = parseDuration(match[3]);
			commands.push(
				duration
					? { action: "open", gate, duration }
					: { action: "error", line },
			);
		} else if (verb && closeVerbs.has(verb) && match[3] === undefined) {
			commands.push({ action: "close", gate });
		} else {
			commands.push({ action: "error", line });
		}
	}
	return commands;
}

// Run the user's `!trume` lines and return context lines for the agent.
export function applyPromptCommands(
	projectRoot: string,
	prompt: string,
): string[] {
	return parsePromptCommands(prompt).map((command) => {
		if (command.action === "error") {
			return `trume: unknown command "${command.line}". Describe which gate should change in plain words. Gates: ${gates.join(", ")}.`;
		}
		if (command.action === "close") {
			clearOverride(projectRoot, command.gate, "prompt");
			return `trume: the user locked gate ${command.gate} again.`;
		}
		try {
			const override = setOverride(
				projectRoot,
				command.gate,
				command.duration,
				"prompt",
			);
			return `trume: the user opened gate ${command.gate} ${describe(override)}; trume does not block work under this gate, so you may do what the user asked.`;
		} catch (error) {
			return `trume: could not open gate ${command.gate}: ${error instanceof Error ? error.message : String(error)}`;
		}
	});
}

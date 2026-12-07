// Gate levels and time-limited user overrides for trume's workflow checks.

import {
	type GateLevel,
	type ProjectConfig,
	readProjectConfig,
} from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
} from "./state.ts";
import { relockTests } from "./test-lock.ts";

export const gates = ["verify", "tdd", "lock", "system"] as const;
export type Gate = (typeof gates)[number];
type Override = NonNullable<NonNullable<RuntimeState["overrides"]>[Gate]>;
type Duration = { ms: number } | "task";

export type GuardCategory =
	| "trume-system"
	| "gh-pr-merge"
	| "trume-command"
	| "locked-test"
	| "readonly-repository"
	| "task-guard"
	| "reviewer-readonly"
	| "pr-review-gate";

export type GuardDecision =
	| { type: "allow" }
	| (({ type: "ask" } | { type: "block" }) & {
			reason: string;
			category: GuardCategory;
			targets: string[];
			command?: string;
			requiresAuthorization?: true;
	  });

const hour = 3_600_000;
const maxOverrideMs = 24 * hour;

export function categoryGate(category: GuardCategory): Gate | undefined {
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
		case "gh-pr-merge":
			return undefined;
	}
}

export function guardLevel(
	decision: Exclude<GuardDecision, { type: "allow" }>,
	levels?: Record<Gate, GateLevel>,
): GateLevel {
	const gate = categoryGate(decision.category);
	if (decision.requiresAuthorization || !gate) return "hard";
	return levels?.[gate] ?? "hard";
}

// Lower a Guard decision by the level of the gate it belongs to: shadow lets
// it through (the caller still audits it), soft turns a block into a
// question, hard keeps it.
export function applyGateLevel(
	decision: GuardDecision,
	levels: Record<Gate, GateLevel>,
): GuardDecision {
	if (decision.type === "allow") return decision;
	const level = guardLevel(decision, levels);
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

function baseLevels(config: ProjectConfig): Record<Gate, GateLevel> {
	return {
		...config.gates,
		lock: "hard",
		system: "hard",
	};
}

function levelsFor(config: ProjectConfig, state: RuntimeState, now: number) {
	const levels = baseLevels(config);
	const expired = gates.filter((gate) => {
		const override = state.overrides?.[gate];
		return override !== undefined && isExpired(override, state, now);
	});
	for (const gate of gates)
		if (state.overrides?.[gate] && !expired.includes(gate))
			levels[gate] = "shadow";
	return { levels, expired };
}

function expireOverrides(
	projectRoot: string,
	state: RuntimeState,
	expired: Gate[],
	levels: Record<Gate, GateLevel>,
): void {
	if (!expired.length) return;
	// Test edits made while the lock was open become the locked version.
	if (expired.includes("lock")) relockTests(projectRoot, state);
	const overrides = { ...state.overrides };
	for (const gate of expired) {
		delete overrides[gate];
		appendTaskAudit(projectRoot, {
			action: "override-expired",
			taskId: "-",
			reason: `gate ${gate} override expired, back to ${levels[gate]}`,
			targets: [gate],
		});
	}
	state.overrides = overrides;
}

export function expireTaskOverrides(
	projectRoot: string,
	state: RuntimeState,
): void {
	const expired = gates.filter((gate) => state.overrides?.[gate]?.task);
	if (!expired.length) return;
	expireOverrides(
		projectRoot,
		state,
		expired,
		baseLevels(readProjectConfig(projectRoot)),
	);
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
	const path = stateFilePath(projectRoot);
	const current = levelsFor(config, readState(path), now);
	if (!current.expired.length) return current.levels;
	return updateState(path, (state) => {
		const { levels, expired } = levelsFor(config, state, now);
		expireOverrides(projectRoot, state, expired, levels);
		return levels;
	});
}

export function workflowGateLevels(
	projectRoot: string,
	config: ProjectConfig,
): Record<Gate, GateLevel> {
	const levels = effectiveLevels(projectRoot, config);
	if (levels.lock === "shadow") relockTests(projectRoot);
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
	const removed = updateState(stateFilePath(projectRoot), (state) => {
		if (!state.overrides?.[gate]) return false;
		if (gate === "lock") relockTests(projectRoot, state);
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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectConfig } from "./project.ts";
import { appendLog, ensureRuntimeDir } from "./raw-log.ts";
import {
	type SignalContext,
	type SignalSkill as Skill,
	signalSkills as skills,
} from "./skill-names.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
} from "./state.ts";

// Match the feature hints and the skills assigned to the task agents.
export function skillSignalContext(
	{ task, feature }: Pick<RuntimeState, "task" | "feature">,
	sessionId?: string,
): SignalContext {
	const taskStep = task?.phase === "blocked" ? task.blockedFrom : task?.phase;
	let skill: Skill | undefined;
	if (taskStep === "test" || taskStep === "code" || taskStep === "refactor")
		skill = "tdd";
	else if (taskStep === "review") skill = "review";
	else if (feature && feature.phase !== "closed") {
		if (feature.route === "fix") skill = "tdd";
		// EVALUATE works through the ship skill (see the step hint).
		else if (feature.phase === "evaluate") skill = "ship";
		else skill = skills.find((name) => name === feature.phase);
	}
	return skill ? { skill, ...(sessionId && { sessionId }) } : {};
}

const signalActions = new Set([
	"review-fail",
	"reopen-test",
	"scope-warning",
	"verify-retry",
	"escalation",
]);

function* logRows(
	root: string,
	file: string,
): Generator<Record<string, unknown>> {
	let log: string;
	try {
		log = readFileSync(join(root, ".trume", file), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const line of log.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line);
			if (row && typeof row === "object") yield row;
		} catch {
			// An interrupted or older writer can leave an unusable row.
		}
	}
}

function* signalRows(root: string) {
	for (const row of logRows(root, "audit.jsonl")) {
		if (typeof row.skill !== "string") continue;
		const denied =
			row.event === "tool-pre" &&
			(row.decision === "block" ||
				((row.cli === "codex" || row.cli === "cursor") &&
					row.decision === "ask"));
		const action = denied ? row.decision : row.action;
		if (typeof action === "string" && (denied || signalActions.has(action)))
			yield {
				skill: row.skill,
				action,
				ts: row.ts,
				sessionId: row.sessionId,
				reason: row.reason,
			};
	}
}

export function skillOwner(root: string): string {
	try {
		return readState(stateFilePath(root)).parent?.root ?? root;
	} catch {
		// Keep local signals available to doctor when runtime state is broken.
		return root;
	}
}

export function skillSignalReport(
	root: string,
	{ minSignals, minSessions }: ProjectConfig["skillSignals"],
	appliedAt?: (skill: string) => string | undefined,
): string[] {
	const counts = new Map<Skill, { total: number; sessions: Set<string> }>();
	for (const row of signalRows(skillOwner(root))) {
		const skill = skills.find((name) => name === row.skill);
		if (!skill) continue;
		const since = appliedAt?.(skill);
		if (since && (typeof row.ts !== "string" || row.ts < since)) continue;
		const { sessionId } = row;
		const count = counts.get(skill) ?? {
			total: 0,
			sessions: new Set<string>(),
		};
		count.total++;
		if (typeof sessionId === "string" && sessionId)
			count.sessions.add(sessionId);
		counts.set(skill, count);
	}
	return [...counts.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.flatMap(([skill, { total, sessions }]) =>
			total >= minSignals && sessions.size >= minSessions
				? [
						`Skill ${skill} should be reviewed (${total} signals across ${sessions.size} sessions).`,
					]
				: [],
		);
}

export function skillSignalEvidence(root: string, skill: string): string[] {
	const rows = Array.from(signalRows(skillOwner(root)))
		.filter((row) => row.skill === skill)
		.map(({ ts, action, reason }) => ({
			ts: typeof ts === "string" ? ts : "",
			action,
			reason: typeof reason === "string" ? reason : "No reason recorded.",
		}));
	return rows
		.reverse()
		.sort((a, b) => b.ts.localeCompare(a.ts))
		.slice(0, 40)
		.map(
			({ ts, action, reason }) =>
				`${ts || "Unknown time"} ${action}: ${reason}`,
		);
}

export function recordSkillSession(
	root: string,
	skill: Skill,
	sessionId: string,
): void {
	if (!sessionId) return;
	root = skillOwner(root);
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		const key = `${sessionId}:${skill}`;
		const seen = state.skillSessionsSeen ?? [];
		if (seen.includes(key)) return;
		appendLog(root, "skill-sessions.jsonl", {
			ts: new Date().toISOString(),
			skill,
			sessionId,
		});
		state.skillSessionsSeen = [...seen, key].slice(-200);
	});
}

// After an overlay applies, the next use in an open session counts again,
// so a session active on both sides counts on both sides.
export function resetSkillSessions(root: string, skill: string): void {
	updateState(stateFilePath(skillOwner(root)), (state) => {
		if (!state.skillSessionsSeen) return;
		state.skillSessionsSeen = state.skillSessionsSeen.filter(
			(key) => !key.endsWith(`:${skill}`),
		);
	});
}

type Comparison = {
	result: "better" | "unclear" | "worse";
	before: { signals: number; sessions: number };
	after: { signals: number; sessions: number };
};

export function compareOverlay(
	root: string,
	skill: string,
	appliedAt: string,
	minSessions: number,
): Comparison {
	root = skillOwner(root);
	const before = { signals: 0, sessions: 0 };
	const after = { signals: 0, sessions: 0 };
	const beforeSessions = new Set<string>();
	const afterSessions = new Set<string>();
	// ponytail: No split by model or step kind until audit rows record them.
	for (const row of signalRows(root)) {
		if (row.skill === skill && typeof row.ts === "string")
			(row.ts < appliedAt ? before : after).signals++;
	}
	for (const { ts, skill: name, sessionId } of logRows(
		root,
		"skill-sessions.jsonl",
	)) {
		if (
			name === skill &&
			typeof ts === "string" &&
			typeof sessionId === "string" &&
			sessionId
		)
			(ts < appliedAt ? beforeSessions : afterSessions).add(sessionId);
	}
	before.sessions = beforeSessions.size;
	after.sessions = afterSessions.size;
	let result: Comparison["result"] = "unclear";
	if (before.sessions >= minSessions && after.sessions >= minSessions) {
		// Compare with a common denominator so the boundaries are exact.
		const beforeRate = before.signals * after.sessions;
		const afterRate = after.signals * before.sessions;
		if (!beforeRate) {
			if (afterRate) result = "worse";
		} else if (4 * afterRate <= 3 * beforeRate) result = "better";
		else if (4 * afterRate >= 5 * beforeRate) result = "worse";
	}
	return { result, before, after };
}

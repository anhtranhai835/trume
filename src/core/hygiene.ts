// Long-session hygiene: track each session's context size and nudge the
// agent toward a short handoff plus a fresh session. Everything here is a
// reminder; nothing blocks the user.
import { createHash } from "node:crypto";
import {
	closeSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
} from "node:fs";
import { join } from "node:path";
import type { ProjectConfig } from "./project.ts";
import { ensureRuntimeDir } from "./raw-log.ts";
import { skillName } from "./skill-names.ts";
import {
	type RuntimeState,
	readState,
	type SessionState,
	stateFilePath,
	updateState,
} from "./state.ts";

const maxSessions = 20;
const transcriptTailBytes = 256 * 1024;
export const handoffFile = "trume/handoff.md";
const handoffMaxLines = 30;

// Claude has no token hook; the last assistant turn's usage in the
// transcript is the current context size. Only the tail is read because
// transcripts grow to megabytes. Any read problem means "no data".
export function readClaudeContextTokens(
	transcriptPath: string | undefined,
): number | undefined {
	if (!transcriptPath) return undefined;
	let text: string;
	try {
		const fd = openSync(transcriptPath, "r");
		try {
			const size = fstatSync(fd).size;
			const start = Math.max(0, size - transcriptTailBytes);
			const buffer = Buffer.alloc(size - start);
			readSync(fd, buffer, 0, buffer.length, start);
			text = buffer.toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
	const lines = text.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const usage = JSON.parse(lines[i] ?? "")?.message?.usage;
			if (typeof usage?.input_tokens === "number") {
				return (
					usage.input_tokens +
					(usage.cache_read_input_tokens ?? 0) +
					(usage.cache_creation_input_tokens ?? 0)
				);
			}
		} catch {
			// The first line of the tail is usually cut; skip malformed lines.
		}
	}
	return undefined;
}

function getSession(
	state: RuntimeState,
	sessionId: string,
): SessionState | undefined {
	return state.sessions && Object.hasOwn(state.sessions, sessionId)
		? state.sessions[sessionId]
		: undefined;
}

// Store a session entry as the newest one, keeping the map bounded.
function putSession(
	state: RuntimeState,
	sessionId: string,
	entry: SessionState,
): void {
	const others = Object.entries(state.sessions ?? {}).filter(
		([id]) => id !== sessionId,
	);
	state.sessions = Object.fromEntries([
		...others.slice(-(maxSessions - 1)),
		[sessionId, entry],
	]);
}

export function recordSessionTokens(
	projectRoot: string,
	sessionId: string,
	tokens: number,
): void {
	if (!sessionId) return;
	ensureRuntimeDir(projectRoot);
	updateState(stateFilePath(projectRoot), (state) => {
		putSession(state, sessionId, {
			...getSession(state, sessionId),
			tokens,
		});
	});
}

// The shell CLI does not receive a host session ID. PreToolUse marks the
// main session that is about to call next, including Stop-driven turns.
export function recordNextInvocation(
	root: string,
	sessionId: string,
	tokens?: number,
): void {
	if (!sessionId) return;
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		const session = getSession(state, sessionId);
		putSession(state, sessionId, {
			...session,
			tokens: tokens ?? session?.tokens ?? 0,
			nextInvocationAt: Date.now(),
		});
	});
}

export function takeNextInvocation(root: string): string | undefined {
	const path = stateFilePath(root);
	const cutoff = Date.now() - 60_000;
	const pending = (state: RuntimeState) =>
		Object.entries(state.sessions ?? {}).filter(
			([, session]) => (session.nextInvocationAt ?? 0) > cutoff,
		);
	if (pending(readState(path)).length !== 1) return undefined;
	return updateState(path, (state) => {
		const calls = pending(state);
		const call = calls.length === 1 ? calls[0] : undefined;
		if (!call) return undefined;
		const [sessionId, session] = call;
		delete session.nextInvocationAt;
		return sessionId;
	});
}

// SessionStart announces the initial step. Prompts only announce a new one.
export function workflowAnnouncement(
	projectRoot: string,
	sessionId: string,
	step: string,
	startup: boolean,
): { changed: boolean; firstStart: boolean } {
	if (!sessionId) return { changed: false, firstStart: startup };
	ensureRuntimeDir(projectRoot);
	return updateState(stateFilePath(projectRoot), (state) => {
		const previous = getSession(state, sessionId);
		const changed = (previous?.workflowStep ?? "") !== step;
		const firstStart = startup && !previous?.workflowStarted;
		if (changed || firstStart)
			putSession(state, sessionId, {
				tokens: 0,
				...previous,
				workflowStep: step,
				workflowStarted: startup || previous?.workflowStarted,
			});
		return { changed, firstStart };
	});
}

function handoffAction(config: ProjectConfig): string {
	return `Write ${handoffFile} in English (at most ${handoffMaxLines} lines, skill ${skillName("handoff", config.install)}). Tell the user in one line to open a new chat and say "continue", then stop.`;
}

// Context lines for UserPromptSubmit: a one-time warning past the warn
// threshold, or a one-time task-switch warning when this session moved to
// another task (or finished one) while already past it.
export function promptHygiene(
	projectRoot: string,
	sessionId: string,
	config: ProjectConfig,
): { lines: string[]; notice?: string } {
	if (config.execution === "multi") return { lines: [] };
	ensureRuntimeDir(projectRoot);
	return updateState(stateFilePath(projectRoot), (state) => {
		const session = getSession(state, sessionId);
		const task = state.task;
		if (!sessionId || (!session && !task)) return { lines: [] };
		const next: SessionState = { tokens: 0, ...session };
		// One threshold, and only once the task is finished or left: never
		// interrupt work in progress.
		const over = next.tokens >= config.context.handoff;
		const previous = session?.task;
		const switched = previous !== undefined && task?.id !== previous;
		const finished =
			previous !== undefined &&
			task?.id === previous &&
			task.phase === "done" &&
			!session?.taskDone;
		if (task) {
			next.task = task.id;
			next.taskDone = task.phase === "done";
		} else {
			delete next.task;
			delete next.taskDone;
		}

		let line: string | undefined;
		if (over && (switched || finished) && !next.switchWarned) {
			const change = finished
				? `just finished task ${previous}`
				: `moved from task ${previous} to ${task?.id ?? "other work"}`;
			line = `trume: this session has used ~${next.tokens} tokens and ${change}. ${handoffAction(config)}`;
			next.switchWarned = true;
			next.warned = true;
			next.handoffAsked = true;
		}
		putSession(state, sessionId, next);
		return { lines: line ? [line] : [] };
	});
}

// Stop-time reason (asked once per session) to write the handoff before the
// context grows further.
export function handoffReminder(
	projectRoot: string,
	sessionId: string,
	config: ProjectConfig,
	boundary?: { from: string; to: string },
): string | undefined {
	if (
		config.execution === "multi" ||
		(boundary?.from === "grill" && boundary.to === "spec") ||
		(boundary && config.gates.context === "shadow")
	)
		return undefined;
	const threshold = config.context.handoff;
	ensureRuntimeDir(projectRoot);
	return updateState(stateFilePath(projectRoot), (state) => {
		const session = getSession(state, sessionId);
		if (!session || session.handoffAsked || session.tokens < threshold) {
			return undefined;
		}
		// Past the threshold mid-work, wait for the step or task to finish:
		// a document advance passes `boundary`, a finished task ends the task.
		const taskOpen = state.task !== undefined && state.task.phase !== "done";
		const docOpen =
			state.feature !== undefined &&
			!["implement", "evaluate", "closed"].includes(state.feature.phase);
		if (!boundary && (taskOpen || docOpen)) return undefined;
		putSession(state, sessionId, { ...session, handoffAsked: true });
		const step = boundary
			? ` ${boundary.to.toUpperCase()} is ready for the next session.`
			: "";
		return `trume: ${(boundary?.from ?? state.task?.phase ?? state.feature?.phase ?? "context").toUpperCase()} — this session has used ~${session.tokens} tokens (threshold ${threshold}).${step}\nNext: ${handoffAction(config)}`;
	});
}

// SessionStart context: the handoff, only when it changed since it was last
// loaded, so later sessions do not keep replaying a stale one.
export function loadHandoff(projectRoot: string): string | undefined {
	let content: string;
	try {
		content = readFileSync(join(projectRoot, handoffFile), "utf8");
	} catch {
		return undefined;
	}
	const lines = content.trimEnd().split(/\r?\n/).slice(0, handoffMaxLines);
	if (!lines.join("").trim()) return undefined;
	const fingerprint = createHash("sha256").update(content).digest("hex");
	ensureRuntimeDir(projectRoot);
	const fresh = updateState(stateFilePath(projectRoot), (state) => {
		if (state.handoffLoaded === fingerprint) return false;
		state.handoffLoaded = fingerprint;
		return true;
	});
	if (!fresh) return undefined;
	return `trume: summary of the previous session (${handoffFile}):\n${lines.join("\n")}\n`;
}

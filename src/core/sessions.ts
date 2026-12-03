// Per-session bookkeeping: which workflow step a session was told about
// and which session is about to run `trume next`.
import { ensureRuntimeDir } from "./raw-log.ts";
import {
	type RuntimeState,
	readState,
	type SessionState,
	stateFilePath,
	updateState,
} from "./state.ts";

const maxSessions = 20;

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

// The shell CLI does not receive a host session ID. PreToolUse marks the
// main session that is about to call next, including Stop-driven turns.
export function recordNextInvocation(root: string, sessionId: string): void {
	if (!sessionId) return;
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		const session = getSession(state, sessionId);
		putSession(state, sessionId, {
			...session,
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
				...previous,
				workflowStep: step,
				workflowStarted: startup || previous?.workflowStarted,
			});
		return { changed, firstStart };
	});
}

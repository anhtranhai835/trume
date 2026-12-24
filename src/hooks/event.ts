import type { HookCli } from "./types.ts";

type ToolKind = "write" | "edit" | "read" | "patch" | "question" | "other";

export type HookTool = {
	name: string;
	writes: string[];
	deletes?: string[];
} & (
	| { kind: "shell"; input: { command: string } }
	| {
			kind: "plan-exit";
			input: { plan?: string; planFilePath?: string };
			toolUseId: string;
	  }
	| { kind: ToolKind; input: unknown }
);

type HookMetadata = {
	cli: HookCli;
	sessionId: string;
	cwd: string;
	agentId?: string;
	agentType?: string;
	model?: string;
	transcriptPath?: string;
};

export type HookEvent = HookMetadata &
	(
		| { kind: "session-start"; source: string }
		| { kind: "prompt"; prompt: string }
		| { kind: "tool-pre"; tool: HookTool }
		| {
				kind: "tool-post";
				tool: HookTool;
				result:
					| { ok: true; output: unknown }
					| { ok: false; error: string }
					| { ok: "unknown"; output: unknown };
		  }
		| { kind: "stop"; stopHookActive: boolean; lastMessage?: string }
		| { kind: "subagent-start"; agentType: string }
		| {
				kind: "subagent-stop";
				agentType: string;
				stopHookActive: boolean;
				// The run was stopped or broke off, so it finished nothing.
				failed?: boolean;
				lastMessage?: string;
				agentTranscriptPath?: string;
		  }
		| { kind: "session-end"; reason: string }
		| { kind: "ignored"; event: string }
	);

export type HookDecision =
	| { type: "allow" }
	| { type: "ask"; reason: string }
	| { type: "block"; reason: string }
	| { type: "context"; text: string }
	| { type: "continue"; reason: string };

export type HookResponse = {
	exitCode: number;
	stdout: string;
	stderr: string;
};

export function hookMetadata(cli: HookCli, payload: unknown): HookMetadata {
	// The parser accepts ignored events with just a hook_event_name.
	const fields =
		typeof payload === "object" && payload !== null
			? (payload as Record<string, unknown>)
			: {};
	const { session_id, cwd, agent_id, agent_type, model, transcript_path } =
		fields;
	return {
		cli,
		sessionId: typeof session_id === "string" ? session_id : "",
		cwd: typeof cwd === "string" ? cwd : "",
		...(typeof agent_id === "string" && { agentId: agent_id }),
		...(typeof agent_type === "string" && { agentType: agent_type }),
		...(typeof model === "string" && { model }),
		...(typeof transcript_path === "string" && {
			transcriptPath: transcript_path,
		}),
	};
}

export function encodeHookResponse(
	event: Pick<HookEvent, "cli" | "kind">,
	decision: HookDecision,
): HookResponse {
	const response = { exitCode: 0, stdout: "", stderr: "" };
	switch (decision.type) {
		case "allow":
			return response;
		case "ask":
			if (event.kind === "tool-pre") {
				return {
					...response,
					stdout: JSON.stringify({
						hookSpecificOutput: {
							hookEventName: "PreToolUse",
							permissionDecision: "ask",
							permissionDecisionReason: decision.reason,
						},
					}),
				};
			}
			break;
		case "block":
			if (event.kind === "tool-pre") {
				return {
					...response,
					stdout: JSON.stringify({
						hookSpecificOutput: {
							hookEventName: "PreToolUse",
							permissionDecision: "deny",
							permissionDecisionReason: decision.reason,
						},
					}),
				};
			}
			if (event.kind === "prompt") {
				return {
					...response,
					stdout: JSON.stringify({
						decision: "block",
						reason: decision.reason,
					}),
				};
			}
			break;
		case "continue":
			if (event.kind === "stop" || event.kind === "subagent-stop") {
				return {
					...response,
					stdout: JSON.stringify({
						decision: "block",
						reason: decision.reason,
					}),
				};
			}
			break;
		case "context":
			if (event.cli === "claude" && event.kind === "tool-post") {
				return {
					...response,
					stdout: JSON.stringify({
						hookSpecificOutput: {
							hookEventName: "PostToolUse",
							additionalContext: decision.text,
						},
					}),
				};
			}
			if (
				event.kind === "session-start" ||
				event.kind === "prompt" ||
				event.kind === "subagent-start"
			) {
				// Claude Code adds plain stdout to the context only at SessionStart
				// and UserPromptSubmit; a subagent gets it as additionalContext.
				if (event.cli === "claude" && event.kind === "subagent-start") {
					return {
						...response,
						stdout: JSON.stringify({
							hookSpecificOutput: {
								hookEventName: "SubagentStart",
								additionalContext: decision.text,
							},
						}),
					};
				}
				return { ...response, stdout: decision.text };
			}
			break;
	}
	throw new Error(
		`Cannot encode ${decision.type} for ${event.cli} ${event.kind} hooks`,
	);
}

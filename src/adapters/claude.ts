import {
	encodeHookResponse,
	type HookDecision,
	type HookEvent,
	type HookResponse,
	type HookTool,
	hookMetadata,
} from "../hooks/event.ts";
import { parseHookPayload, parseToolInput } from "../hooks/types.ts";

// A failed call may carry input the tool rejected: it records as "other"
// instead of failing the hook.
function failedTool(name: string, raw: unknown): HookTool {
	try {
		return claudeTool(name, raw);
	} catch {
		return { name, kind: "other", input: raw, writes: [] };
	}
}

function claudeTool(name: string, raw: unknown, toolUseId = ""): HookTool {
	const field = (key: string) =>
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)[key]
			: undefined;
	// Grep reads file contents; NotebookEdit writes the notebook it names.
	if (name === "Grep") return { name, kind: "read", input: raw, writes: [] };
	const notebook = field("notebook_path");
	if (name === "NotebookEdit" && typeof notebook === "string")
		return { name, kind: "edit", input: raw, writes: [notebook] };
	const parsed = parseToolInput("claude", name, raw);
	if (parsed.kind === "unknown") {
		return { name, kind: "other", input: raw, writes: [] };
	}
	const { input, tool } = parsed;
	switch (tool) {
		case "Write":
		case "Edit":
			return {
				name,
				kind: tool === "Write" ? "write" : "edit",
				input,
				writes: [input.file_path],
			};
		case "Bash":
		case "PowerShell":
			return { name, kind: "shell", input, writes: [] };
		case "Read":
			return { name, kind: "read", input, writes: [] };
		case "AskUserQuestion":
			return { name, kind: "question", input, writes: [] };
		case "ExitPlanMode":
			return { name, kind: "plan-exit", input, toolUseId, writes: [] };
		default:
			return { name, kind: "other", input, writes: [] };
	}
}

export function claudeToEvent(raw: unknown): HookEvent {
	const parsed = parseHookPayload("claude", raw);
	if (parsed.kind === "ignored") {
		return {
			...hookMetadata("claude", raw),
			kind: "ignored",
			event: parsed.event,
		};
	}
	const { payload } = parsed;
	const metadata = hookMetadata("claude", payload);
	switch (payload.hook_event_name) {
		case "SessionStart":
			return { ...metadata, kind: "session-start", source: payload.source };
		case "UserPromptSubmit":
			// Claude Code reports a finished background task as a prompt.
			return payload.prompt.trimStart().startsWith("<task-notification>")
				? { ...metadata, kind: "ignored", event: payload.hook_event_name }
				: { ...metadata, kind: "prompt", prompt: payload.prompt };
		case "PreToolUse":
			return {
				...metadata,
				kind: "tool-pre",
				tool: claudeTool(
					payload.tool_name,
					payload.tool_input,
					payload.tool_use_id,
				),
			};
		case "PostToolUse":
			return {
				...metadata,
				kind: "tool-post",
				tool: claudeTool(
					payload.tool_name,
					payload.tool_input,
					payload.tool_use_id,
				),
				result: { ok: true, output: payload.tool_response },
			};
		case "PostToolUseFailure":
			return {
				...metadata,
				kind: "tool-post",
				tool: failedTool(payload.tool_name, payload.tool_input),
				result: { ok: false, error: payload.error },
			};
		case "Stop":
		case "SubagentStop": {
			const lastMessage = payload.last_assistant_message ?? undefined;
			const stop = {
				...metadata,
				stopHookActive: payload.stop_hook_active,
				...(lastMessage !== undefined && { lastMessage }),
			};
			return payload.hook_event_name === "Stop"
				? { ...stop, kind: "stop" }
				: {
						...stop,
						kind: "subagent-stop",
						agentType: payload.agent_type,
						agentTranscriptPath: payload.agent_transcript_path ?? undefined,
					};
		}
		case "SubagentStart":
			return {
				...metadata,
				kind: "subagent-start",
				agentType: payload.agent_type,
			};
		case "SessionEnd":
			return { ...metadata, kind: "session-end", reason: payload.reason };
	}
}

// Format from the docs, checked by the lab in M1.7.
export function claudeResponse(
	event: Pick<HookEvent, "cli" | "kind">,
	decision: HookDecision,
): HookResponse {
	return encodeHookResponse(event, decision);
}

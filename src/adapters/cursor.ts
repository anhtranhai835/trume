import { z } from "zod";
import type {
	HookDecision,
	HookEvent,
	HookResponse,
	HookTool,
} from "../hooks/event.ts";

// Cursor hook payloads: https://cursor.com/docs/hooks
const base = z.looseObject({
	conversation_id: z.string(),
	cwd: z.string().optional(),
	workspace_roots: z.array(z.string()).optional(),
	model: z.string().optional(),
	transcript_path: z.string().nullish(),
});
const toolFields = { tool_name: z.string(), tool_input: z.unknown() };
const subagentFields = {
	subagent_id: z.string().optional(),
	subagent_type: z.string(),
	parent_conversation_id: z.string().optional(),
};
const payloadSchema = z.discriminatedUnion("hook_event_name", [
	base.extend({ hook_event_name: z.literal("sessionStart") }),
	base.extend({
		hook_event_name: z.literal("beforeSubmitPrompt"),
		prompt: z.string(),
	}),
	base.extend({ hook_event_name: z.literal("preToolUse"), ...toolFields }),
	base.extend({
		hook_event_name: z.literal("subagentStart"),
		...subagentFields,
	}),
	base.extend({
		hook_event_name: z.literal("subagentStop"),
		...subagentFields,
		summary: z.string().nullish(),
		loop_count: z.number().optional(),
		agent_transcript_path: z.string().nullish(),
	}),
	base.extend({
		hook_event_name: z.literal("stop"),
		loop_count: z.number().optional(),
	}),
	base.extend({
		hook_event_name: z.literal("sessionEnd"),
		reason: z.string().optional(),
	}),
]);

const readTools = new Set(["Read", "Grep", "Glob", "LS"]);

function cursorTool(name: string, raw: unknown): HookTool {
	const field = (key: string) =>
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)[key]
			: undefined;
	const command = field("command");
	if (name === "Shell" && typeof command === "string")
		return { name, kind: "shell", input: { command }, writes: [] };
	if (readTools.has(name))
		return { name, kind: "read", input: raw, writes: [] };
	const path = field("file_path") ?? field("path") ?? field("target_file");
	if ((name === "Write" || name === "Delete") && typeof path === "string")
		return {
			name,
			kind: name === "Write" ? "write" : "edit",
			input: raw,
			writes: [path],
			...(name === "Delete" && { deletes: [path] }),
		};
	return { name, kind: "other", input: raw, writes: [] };
}

export function cursorToEvent(raw: unknown): HookEvent {
	const { hook_event_name: event } = z
		.object({ hook_event_name: z.string() })
		.parse(raw);
	const fields = raw as Record<string, unknown>;
	if (
		!payloadSchema.options.some(
			({ shape }) => shape.hook_event_name.value === event,
		)
	) {
		return {
			cli: "cursor",
			sessionId: String(fields.conversation_id ?? ""),
			cwd: String(fields.cwd ?? ""),
			kind: "ignored",
			event,
		};
	}
	const payload = payloadSchema.parse(raw);
	const subagent =
		payload.hook_event_name === "subagentStart" ||
		payload.hook_event_name === "subagentStop"
			? payload
			: undefined;
	const metadata = {
		cli: "cursor" as const,
		sessionId: subagent?.parent_conversation_id ?? payload.conversation_id,
		cwd: payload.cwd ?? payload.workspace_roots?.[0] ?? "",
		...(subagent?.subagent_id ? { agentId: subagent.subagent_id } : {}),
		...(subagent ? { agentType: subagent.subagent_type } : {}),
		...(payload.model ? { model: payload.model } : {}),
		...(payload.transcript_path
			? { transcriptPath: payload.transcript_path }
			: {}),
	};
	switch (payload.hook_event_name) {
		case "sessionStart":
			return { ...metadata, kind: "session-start", source: "startup" };
		case "beforeSubmitPrompt":
			return { ...metadata, kind: "prompt", prompt: payload.prompt };
		case "preToolUse":
			return {
				...metadata,
				kind: "tool-pre",
				tool: cursorTool(payload.tool_name, payload.tool_input),
			};
		case "subagentStart":
			return {
				...metadata,
				kind: "subagent-start",
				agentType: payload.subagent_type,
			};
		case "subagentStop":
			return {
				...metadata,
				kind: "subagent-stop",
				agentType: payload.subagent_type,
				stopHookActive: (payload.loop_count ?? 0) > 0,
				...(payload.summary ? { lastMessage: payload.summary } : {}),
				...(payload.agent_transcript_path
					? {
							agentTranscriptPath: payload.agent_transcript_path,
						}
					: {}),
			};
		case "stop":
			return {
				...metadata,
				kind: "stop",
				stopHookActive: (payload.loop_count ?? 0) > 0,
			};
		case "sessionEnd":
			return { ...metadata, kind: "session-end", reason: payload.reason ?? "" };
	}
}

// Cursor reads one JSON object from every hook; "{}" leaves the decision to
// Cursor. It has no context output before a prompt or a subagent, so trume
// drops that context there. "ask" from preToolUse is not enforced, so trume
// blocks instead.
export function cursorResponse(
	event: Pick<HookEvent, "kind">,
	decision: HookDecision,
): HookResponse {
	const json = (value: object) => ({
		exitCode: 0,
		stdout: JSON.stringify(value),
		stderr: "",
	});
	switch (decision.type) {
		case "ask":
		case "block":
			if (event.kind === "tool-pre")
				return json({
					permission: "deny",
					user_message: decision.reason,
					agent_message: decision.reason,
				});
			if (event.kind === "prompt")
				return json({ continue: false, user_message: decision.reason });
			break;
		case "continue":
			if (event.kind === "stop" || event.kind === "subagent-stop")
				return json({ followup_message: decision.reason });
			break;
		case "context":
			if (event.kind === "session-start")
				return json({ additional_context: decision.text });
			return json({});
		case "allow":
			return json({});
	}
	throw new Error(
		`Cannot encode ${decision.type} for cursor ${event.kind} hooks`,
	);
}

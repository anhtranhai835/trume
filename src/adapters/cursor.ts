import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { sha256 } from "../core/hash.ts";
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
	task: z.string().optional(),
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
		status: z.string().optional(),
		loop_count: z.number().optional(),
		agent_transcript_path: z.string().nullish(),
		child_conversation_id: z
			.string()
			.regex(/^[\w-]+$/)
			.nullish()
			.catch(null),
	}),
	base.extend({
		hook_event_name: z.literal("stop"),
		status: z.string().optional(),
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

const broken = (status?: string) =>
	status !== undefined && status !== "completed";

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
	// Cursor names the run only when it starts. Its stop repeats the task text,
	// so both events carry a digest of it: "<subagent_id>#<digest>".
	const label = subagent?.task ? `#${sha256(subagent.task).slice(0, 16)}` : "";
	const agentId = `${subagent?.subagent_id ?? ""}${label}`;
	const metadata = {
		cli: "cursor" as const,
		sessionId: subagent?.parent_conversation_id ?? payload.conversation_id,
		cwd: payload.cwd ?? payload.workspace_roots?.[0] ?? "",
		...(agentId ? { agentId } : {}),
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
			// Cursor sends the follow-up of a stop hook as the next user message.
			return /^trume(?: \([^)\n]*\))?: /.test(payload.prompt)
				? { ...metadata, kind: "ignored", event }
				: { ...metadata, kind: "prompt", prompt: payload.prompt };
		case "preToolUse": {
			const { working_directory: dir } = (payload.tool_input ?? {}) as Record<
				string,
				unknown
			>;
			return {
				...metadata,
				...(payload.tool_name === "Shell" &&
					typeof dir === "string" &&
					dir && { cwd: resolve(metadata.cwd, dir) }),
				kind: "tool-pre",
				tool: cursorTool(payload.tool_name, payload.tool_input),
			};
		}
		case "subagentStart":
			return {
				...metadata,
				kind: "subagent-start",
				agentType: payload.subagent_type,
			};
		case "subagentStop": {
			// Cursor leaves summary and agent_transcript_path empty. The run's own
			// transcript sits beside its parent's.
			const transcript =
				payload.agent_transcript_path ??
				(payload.transcript_path && payload.child_conversation_id
					? join(
							dirname(payload.transcript_path),
							"subagents",
							`${payload.child_conversation_id}.jsonl`,
						)
					: undefined);
			return {
				...metadata,
				kind: "subagent-stop",
				agentType: payload.subagent_type,
				stopHookActive: (payload.loop_count ?? 0) > 0,
				...(broken(payload.status) && { failed: true }),
				...(payload.summary ? { lastMessage: payload.summary } : {}),
				...(transcript ? { agentTranscriptPath: transcript } : {}),
			};
		}
		case "stop":
			// The user stopped the agent or sent a new message, or the run failed.
			// That new message may be recorded already, so this ends no turn.
			if (broken(payload.status))
				return { ...metadata, kind: "ignored", event: "stop" };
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
	const { kind } = event;
	const output =
		(decision.type === "ask" || decision.type === "block") &&
		kind === "tool-pre"
			? {
					permission: "deny",
					user_message: decision.reason,
					agent_message: decision.reason,
				}
			: decision.type === "block" && kind === "prompt"
				? { continue: false, user_message: decision.reason }
				: decision.type === "continue"
					? { followup_message: decision.reason }
					: decision.type === "context" && kind === "session-start"
						? { additional_context: decision.text }
						: {};
	return { exitCode: 0, stdout: JSON.stringify(output), stderr: "" };
}

import { z } from "zod";
import type {
	HookDecision,
	HookEvent,
	HookResponse,
	HookTool,
} from "../hooks/event.ts";

// Antigravity CLI hook payloads: https://antigravity.google/docs/hooks
const base = z.looseObject({
	conversationId: z.string(),
	rootConversationId: z.string().optional(),
	workspacePaths: z.array(z.string()).optional(),
	cwd: z.string().optional(),
	transcriptPath: z.string().nullish(),
	modelName: z.string().optional(),
	lastUserInput: z.string().optional(),
});
const toolCall = z.looseObject({ name: z.string(), args: z.unknown() });
const payloadSchema = z.discriminatedUnion("hookEventName", [
	base.extend({ hookEventName: z.literal("SessionStart") }),
	base.extend({ hookEventName: z.literal("PreInvocation") }),
	base.extend({ hookEventName: z.literal("PreToolUse"), toolCall }),
	base.extend({
		hookEventName: z.literal("PostToolUse"),
		toolCall,
		result: z.unknown().optional(),
		error: z.unknown().optional(),
	}),
	base.extend({
		hookEventName: z.literal("Stop"),
		continuationActive: z.boolean().optional(),
	}),
]);

// Tool names and argument keys seen in agy 1.5.30; older docs use the
// shorter read_file, write_file and Path forms.
export const agyReadTools = [
	"view_file",
	"read_file",
	"grep_search",
	"find_by_name",
	"list_dir",
];
const writeTools = new Set(["write_to_file", "write_file"]);
const editTools = new Set([
	"edit_file",
	"replace_file_content",
	"multi_replace_file_content",
]);

function agyTool(name: string, raw: unknown): HookTool {
	const field = (key: string) =>
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)[key]
			: undefined;
	const command = field("CommandLine");
	const path = field("TargetFile") ?? field("AbsolutePath") ?? field("Path");
	if (name === "run_command" && typeof command === "string")
		return { name, kind: "shell", input: { command }, writes: [] };
	if (agyReadTools.includes(name))
		return { name, kind: "read", input: raw, writes: [] };
	if ((writeTools.has(name) || editTools.has(name)) && typeof path === "string")
		return {
			name,
			kind: writeTools.has(name) ? "write" : "edit",
			input: raw,
			writes: [path],
		};
	if (name === "ask_question")
		return { name, kind: "question", input: raw, writes: [] };
	return { name, kind: "other", input: raw, writes: [] };
}

// agy has no prompt hook: PreInvocation runs before every model call and
// carries the last user input, which hook-main records once per turn.
export function agyToEvent(raw: unknown): HookEvent {
	const { hookEventName: event } = z
		.object({ hookEventName: z.string() })
		.parse(raw);
	const fields = raw as Record<string, unknown>;
	if (
		!payloadSchema.options.some(
			({ shape }) => shape.hookEventName.value === event,
		)
	) {
		return {
			cli: "agy",
			sessionId: String(
				fields.rootConversationId ?? fields.conversationId ?? "",
			),
			cwd: String(fields.cwd ?? ""),
			kind: "ignored",
			event,
		};
	}
	const payload = payloadSchema.parse(raw);
	const sessionId = payload.rootConversationId ?? payload.conversationId;
	const metadata = {
		cli: "agy" as const,
		sessionId,
		cwd: payload.cwd ?? payload.workspacePaths?.[0] ?? "",
		...(payload.conversationId !== sessionId && {
			agentId: payload.conversationId,
		}),
		...(payload.modelName ? { model: payload.modelName } : {}),
		...(payload.transcriptPath
			? { transcriptPath: payload.transcriptPath }
			: {}),
	};
	switch (payload.hookEventName) {
		case "SessionStart":
			return { ...metadata, kind: "session-start", source: "startup" };
		case "PreInvocation":
			return payload.lastUserInput === undefined
				? { ...metadata, kind: "ignored", event }
				: { ...metadata, kind: "prompt", prompt: payload.lastUserInput };
		case "PreToolUse":
			return {
				...metadata,
				kind: "tool-pre",
				tool: agyTool(payload.toolCall.name, payload.toolCall.args),
			};
		case "PostToolUse": {
			// agy has no subagent start event. invoke_subagent names the agent
			// type and its result the new conversation (seen in agy 1.5.31).
			if (payload.toolCall.name === "invoke_subagent") {
				const type = Object(payload.toolCall.args).TypeName;
				const child =
					typeof payload.result === "string"
						? /"conversationId":\s*"([^"]+)"/.exec(payload.result)?.[1]
						: undefined;
				if (typeof type === "string" && child)
					return {
						...metadata,
						kind: "subagent-start",
						agentId: child,
						agentType: type,
					};
			}
			const tool = agyTool(payload.toolCall.name, payload.toolCall.args);
			return {
				...metadata,
				kind: "tool-post",
				tool,
				result:
					payload.error === undefined || payload.error === null
						? { ok: true, output: payload.result }
						: { ok: false, error: String(payload.error) },
			};
		}
		case "Stop": {
			// A subagent runs in its own conversation under the root one.
			const stopHookActive = payload.continuationActive === true;
			return metadata.agentId
				? { ...metadata, kind: "subagent-stop", agentType: "", stopHookActive }
				: { ...metadata, kind: "stop", stopHookActive };
		}
	}
}

// agy has no context output after a tool, so trume drops that context.
export function agyResponse(
	event: Pick<HookEvent, "kind">,
	decision: HookDecision,
): HookResponse {
	const { kind } = event;
	const output =
		(decision.type === "ask" || decision.type === "block") &&
		kind === "tool-pre"
			? {
					decision: decision.type === "ask" ? "ask" : "deny",
					reason: decision.reason,
				}
			: decision.type === "block" && kind === "prompt"
				? {
						errorMessage: { userMessage: decision.reason },
						terminationBehavior: "terminate",
					}
				: decision.type === "continue"
					? { decision: "continue", reason: decision.reason }
					: decision.type === "context" &&
							(kind === "session-start" || kind === "prompt")
						? {
								injectSteps: [
									{ systemMessage: { systemMessage: decision.text } },
								],
							}
						: {};
	return { exitCode: 0, stdout: JSON.stringify(output), stderr: "" };
}

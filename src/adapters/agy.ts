import { resolve } from "node:path";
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
		terminationReason: z.string().optional(),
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
	if (name === "grep_search")
		return {
			name,
			kind: "read",
			input: { path: field("SearchPath") ?? path },
			writes: [],
		};
	if (agyReadTools.includes(name))
		return {
			name,
			kind: "read",
			input: { file_path: path ?? field("file_path") },
			writes: [],
		};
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
		case "PreToolUse": {
			// agy 1.5 starts a command in its Cwd argument.
			const { Cwd: dir } = (payload.toolCall.args ?? {}) as Record<
				string,
				unknown
			>;
			return {
				...metadata,
				...(payload.toolCall.name === "run_command" &&
					typeof dir === "string" &&
					dir && { cwd: resolve(metadata.cwd, dir) }),
				kind: "tool-pre",
				tool: agyTool(payload.toolCall.name, payload.toolCall.args),
			};
		}
		case "PostToolUse": {
			const tool = agyTool(payload.toolCall.name, payload.toolCall.args);
			return {
				...metadata,
				kind: "tool-post",
				tool,
				result:
					// agy 1.5 sends an empty error with every successful call.
					payload.error === undefined ||
					payload.error === null ||
					payload.error === ""
						? { ok: true, output: payload.result }
						: { ok: false, error: String(payload.error) },
			};
		}
		case "Stop": {
			// A subagent runs in its own conversation under the root one.
			const stopHookActive = payload.continuationActive === true;
			const failed = /^(?:USER_CANCELED|ERROR)$/.test(
				payload.terminationReason ?? "",
			);
			if (metadata.agentId)
				return {
					...metadata,
					kind: "subagent-stop",
					agentType: "",
					stopHookActive,
					...(failed && { failed }),
				};
			return failed
				? { ...metadata, kind: "ignored", event: "Interrupt" }
				: { ...metadata, kind: "stop", stopHookActive };
		}
	}
}

// agy has no subagent-start event. The invoke_subagent result names the
// conversation each requested agent type runs in.
export function agySubagents(
	event: HookEvent,
): { agentId: string; agentType: string }[] {
	if (
		event.kind !== "tool-post" ||
		event.tool.name !== "invoke_subagent" ||
		event.result.ok !== true
	)
		return [];
	const spec = z.looseObject({ TypeName: z.string() });
	const args = z
		.union([
			z.looseObject({ Subagents: z.array(spec) }).transform((a) => a.Subagents),
			spec.transform((one) => [one]),
		])
		.safeParse(event.tool.input);
	const ids = [
		...String(event.result.output).matchAll(
			/"conversationId"\s*:\s*"([\w-]+)"/g,
		),
	].map(([, id = ""]) => id);
	// Without one conversation per request, nothing ties a type to a run.
	if (!args.success || args.data.length !== ids.length) return [];
	return args.data.map(({ TypeName }, index) => ({
		agentId: ids[index] ?? "",
		agentType: TypeName,
	}));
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
						injectSteps: [{ errorMessage: { userMessage: decision.reason } }],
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

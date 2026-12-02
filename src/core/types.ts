import { z } from "zod";

export type HookCli = "claude" | "codex";

const hookEnvelope = z.object({ hook_event_name: z.string() });
const inputRecord = z.record(z.string(), z.unknown());
const agentFields = {
	agent_id: z.string(),
	agent_type: z.string(),
};
const commonFields = {
	session_id: z.string(),
	cwd: z.string(),
	permission_mode: z.string().optional(),
	agent_id: agentFields.agent_id.optional(),
	agent_type: agentFields.agent_type.optional(),
};
const toolFields = {
	tool_name: z.string(),
	tool_input: inputRecord,
};
const toolUseFields = {
	...toolFields,
	tool_use_id: z.string(),
};
const stopFields = {
	stop_hook_active: z.boolean(),
	// Codex sends null where Claude leaves a field out.
	last_assistant_message: z.string().nullish(),
};
const subagentStopFields = {
	...agentFields,
	...stopFields,
	agent_transcript_path: z.string().nullish(),
};

const claudeBase = z.looseObject({
	...commonFields,
	transcript_path: z.string(),
});
const claudePayloadSchema = z.discriminatedUnion("hook_event_name", [
	claudeBase.extend({
		hook_event_name: z.literal("SessionStart"),
		source: z.string(),
	}),
	claudeBase.extend({
		hook_event_name: z.literal("UserPromptSubmit"),
		prompt: z.string(),
	}),
	claudeBase.extend({
		hook_event_name: z.literal("PreToolUse"),
		...toolUseFields,
	}),
	claudeBase.extend({
		hook_event_name: z.literal("PostToolUse"),
		...toolUseFields,
		tool_response: z.unknown(),
	}),
	claudeBase.extend({
		hook_event_name: z.literal("PostToolUseFailure"),
		// A failed call may carry input the tool itself rejected.
		tool_name: z.string(),
		tool_input: z.unknown(),
		tool_use_id: z.string(),
		error: z.string(),
		is_interrupt: z.boolean().optional(),
	}),
	claudeBase.extend({
		hook_event_name: z.literal("PermissionRequest"),
		...toolFields,
	}),
	claudeBase.extend({ hook_event_name: z.literal("Stop"), ...stopFields }),
	claudeBase.extend({
		hook_event_name: z.literal("SubagentStart"),
		...agentFields,
	}),
	claudeBase.extend({
		hook_event_name: z.literal("SubagentStop"),
		...subagentStopFields,
	}),
	claudeBase.extend({
		hook_event_name: z.literal("PreCompact"),
		trigger: z.string(),
	}),
	claudeBase.extend({
		hook_event_name: z.literal("PostCompact"),
		trigger: z.string(),
	}),
	claudeBase.extend({
		hook_event_name: z.literal("SessionEnd"),
		reason: z.string(),
	}),
]);

const codexBase = z.looseObject({
	...commonFields,
	transcript_path: z.string().nullable(),
	turn_id: z.string().optional(),
	model: z.string().optional(),
});
const codexPayloadSchema = z.discriminatedUnion("hook_event_name", [
	codexBase.extend({
		hook_event_name: z.literal("SessionStart"),
		source: z.string(),
	}),
	codexBase.extend({
		hook_event_name: z.literal("UserPromptSubmit"),
		prompt: z.string(),
	}),
	codexBase.extend({
		hook_event_name: z.literal("PreToolUse"),
		...toolUseFields,
	}),
	codexBase.extend({
		hook_event_name: z.literal("PostToolUse"),
		...toolUseFields,
		tool_response: z.unknown(),
	}),
	codexBase.extend({
		hook_event_name: z.literal("PermissionRequest"),
		...toolFields,
	}),
	codexBase.extend({ hook_event_name: z.literal("Stop"), ...stopFields }),
	codexBase.extend({
		hook_event_name: z.literal("SubagentStart"),
		...agentFields,
	}),
	codexBase.extend({
		hook_event_name: z.literal("SubagentStop"),
		...subagentStopFields,
	}),
	codexBase.extend({
		hook_event_name: z.literal("PreCompact"),
		trigger: z.string(),
	}),
	codexBase.extend({
		hook_event_name: z.literal("PostCompact"),
		trigger: z.string(),
	}),
	codexBase.extend({
		hook_event_name: z.literal("PostModelRequest"),
		model: z.string(),
		status: z.string(),
		token_usage: z
			.looseObject({
				input_tokens: z.number(),
				cached_input_tokens: z.number(),
				output_tokens: z.number(),
				reasoning_output_tokens: z.number(),
				total_tokens: z.number(),
			})
			.nullish(),
	}),
	codexBase.extend({
		hook_event_name: z.literal("SessionEnd"),
		reason: z.string(),
	}),
]);

export type ClaudePayload = z.infer<typeof claudePayloadSchema>;
export type CodexPayload = z.infer<typeof codexPayloadSchema>;

type ClaudeEvent<Event extends ClaudePayload["hook_event_name"]> = Extract<
	ClaudePayload,
	{ hook_event_name: Event }
>;
type CodexEvent<Event extends CodexPayload["hook_event_name"]> = Extract<
	CodexPayload,
	{ hook_event_name: Event }
>;

export type ClaudeSessionStart = ClaudeEvent<"SessionStart">;
export type ClaudeUserPromptSubmit = ClaudeEvent<"UserPromptSubmit">;
export type ClaudePreToolUse = ClaudeEvent<"PreToolUse">;
export type ClaudePostToolUse = ClaudeEvent<"PostToolUse">;
export type ClaudePostToolUseFailure = ClaudeEvent<"PostToolUseFailure">;
export type ClaudePermissionRequest = ClaudeEvent<"PermissionRequest">;
export type ClaudeStop = ClaudeEvent<"Stop">;
export type ClaudeSubagentStart = ClaudeEvent<"SubagentStart">;
export type ClaudeSubagentStop = ClaudeEvent<"SubagentStop">;
export type ClaudePreCompact = ClaudeEvent<"PreCompact">;
export type ClaudePostCompact = ClaudeEvent<"PostCompact">;
export type ClaudeSessionEnd = ClaudeEvent<"SessionEnd">;

export type CodexSessionStart = CodexEvent<"SessionStart">;
export type CodexUserPromptSubmit = CodexEvent<"UserPromptSubmit">;
export type CodexPreToolUse = CodexEvent<"PreToolUse">;
export type CodexPostToolUse = CodexEvent<"PostToolUse">;
export type CodexPermissionRequest = CodexEvent<"PermissionRequest">;
export type CodexStop = CodexEvent<"Stop">;
export type CodexSubagentStart = CodexEvent<"SubagentStart">;
export type CodexSubagentStop = CodexEvent<"SubagentStop">;
export type CodexPreCompact = CodexEvent<"PreCompact">;
export type CodexPostCompact = CodexEvent<"PostCompact">;
export type CodexPostModelRequest = CodexEvent<"PostModelRequest">;
export type CodexSessionEnd = CodexEvent<"SessionEnd">;

export function parseHookPayload(
	cli: "claude",
	value: unknown,
):
	| { kind: "known"; payload: ClaudePayload }
	| { kind: "ignored"; event: string };
export function parseHookPayload(
	cli: "codex",
	value: unknown,
):
	| { kind: "known"; payload: CodexPayload }
	| { kind: "ignored"; event: string };
export function parseHookPayload(
	cli: HookCli,
	value: unknown,
):
	| { kind: "known"; payload: ClaudePayload | CodexPayload }
	| { kind: "ignored"; event: string };
export function parseHookPayload(
	cli: HookCli,
	value: unknown,
):
	| { kind: "known"; payload: ClaudePayload | CodexPayload }
	| { kind: "ignored"; event: string } {
	const { hook_event_name: event } = hookEnvelope.parse(value);
	const schema = cli === "claude" ? claudePayloadSchema : codexPayloadSchema;
	if (
		!schema.options.some(({ shape }) => shape.hook_event_name.value === event)
	) {
		return { kind: "ignored", event };
	}
	return { kind: "known", payload: schema.parse(value) };
}

const commandInput = z.looseObject({ command: z.string() });
const readInput = z.looseObject({ file_path: z.string() });
const writeInput = readInput.extend({ content: z.string() });
const editInput = readInput.extend({
	old_string: z.string(),
	new_string: z.string(),
});
const questionInput = z.looseObject({
	questions: z.array(z.unknown()),
	answers: inputRecord.optional(),
});

function knownTool<Tool extends string, Input>(
	tool: Tool,
	input: Input,
): { kind: "known"; tool: Tool; input: Input } {
	return { kind: "known", tool, input };
}

export function parseToolInput(
	cli: HookCli,
	toolName: string,
	toolInput: unknown,
) {
	if (
		toolName === "Bash" ||
		(cli === "claude" && toolName === "PowerShell") ||
		(cli === "codex" && toolName === "apply_patch")
	) {
		return knownTool(toolName, commandInput.parse(toolInput));
	}
	if (cli === "codex" && toolName === "request_user_input")
		return knownTool(toolName, questionInput.parse(toolInput));
	if (cli === "claude") {
		switch (toolName) {
			case "Write":
				return knownTool(toolName, writeInput.parse(toolInput));
			case "Edit":
				return knownTool(toolName, editInput.parse(toolInput));
			case "Read":
				return knownTool(toolName, readInput.parse(toolInput));
			case "AskUserQuestion":
				return knownTool(toolName, questionInput.parse(toolInput));
		}
	}
	return { kind: "unknown" as const, toolName };
}

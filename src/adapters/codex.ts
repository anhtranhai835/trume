import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	encodeHookResponse,
	type HookDecision,
	type HookEvent,
	type HookResponse,
	type HookTool,
	hookMetadata,
} from "../core/event.ts";
import type { DangerousAction } from "../core/shell.ts";
import { parseHookPayload, parseToolInput } from "../core/types.ts";

type PrefixToken = string | readonly string[];

// Mirrors the decision = "prompt" prefix_rule entries shipped in
// src/templates/native/trume.rules so Hook yields direct/compound commands to
// Codex's native Allow dialog instead of blocking them via fallbackDeny.
const codexPromptPrefixes: readonly (readonly PrefixToken[])[] = [
	["rm"],
	["rmdir"],
	["del"],
	["Remove-Item"],
	["ri"],
	["git", ["rm", "clean"]],
	["git", "reset", "--hard"],
	["git", "push", ["--force", "-f", "--force-with-lease"]],
	["git", "branch", "-D"],
	["git", "checkout", "--", "."],
	["git", "restore", "."],
];

function matchesPrefix(
	argv: readonly string[],
	pattern: readonly PrefixToken[],
): boolean {
	if (argv.length < pattern.length) return false;
	return pattern.every((expected, index) => {
		const token = argv[index] ?? "";
		return typeof expected === "string"
			? token === expected
			: expected.includes(token);
	});
}

export function isCodexNativePrompted(action: DangerousAction): boolean {
	if (action.category !== "delete" && action.category !== "git-destructive") {
		return false;
	}
	if (action.nested || !action.argv?.length) return false;
	return codexPromptPrefixes.some((pattern) =>
		matchesPrefix(action.argv ?? [], pattern),
	);
}

export function hasCodexSafetyRules(projectRoot: string): boolean {
	try {
		const content = readFileSync(
			join(projectRoot, ".codex", "rules", "trume.rules"),
			"utf8",
		);
		return /decision\s*=\s*"prompt"/.test(content);
	} catch {
		return false;
	}
}

export function patchWrites(patch: string): string[] {
	const paths = new Set<string>();
	for (const line of patch.split(/\r?\n/)) {
		const path = /^\*\*\* (?:Add File|Update File|Delete File|Move to):(.*)$/
			.exec(line)?.[1]
			?.trim();
		if (path) {
			paths.add(path);
		}
	}
	return [...paths];
}

export function patchDeletes(patch: string): string[] {
	const paths = new Set<string>();
	for (const line of patch.split(/\r?\n/)) {
		const path = /^\*\*\* Delete File:(.*)$/.exec(line)?.[1]?.trim();
		if (path) {
			paths.add(path);
		}
	}
	return [...paths];
}

function codexTool(name: string, raw: unknown): HookTool {
	const parsed = parseToolInput("codex", name, raw);
	if (parsed.kind === "unknown") {
		return { name, kind: "other", input: raw, writes: [] };
	}
	const { input } = parsed;
	if (name === "request_user_input")
		return { name, kind: "question", input, writes: [] };
	if (name === "apply_patch") {
		const command = input.command;
		if (typeof command !== "string") {
			throw new Error("Expected a parsed command for Codex apply_patch");
		}
		return {
			name,
			kind: "patch",
			input,
			writes: patchWrites(command),
			deletes: patchDeletes(command),
		};
	}
	return { name, kind: name === "Bash" ? "shell" : "other", input, writes: [] };
}

export function codexToEvent(raw: unknown): HookEvent {
	const parsed = parseHookPayload("codex", raw);
	if (parsed.kind === "ignored") {
		return {
			...hookMetadata("codex", raw),
			kind: "ignored",
			event: parsed.event,
		};
	}
	const { payload } = parsed;
	const metadata = hookMetadata("codex", payload);
	switch (payload.hook_event_name) {
		case "SessionStart":
			return { ...metadata, kind: "session-start", source: payload.source };
		case "UserPromptSubmit":
			return { ...metadata, kind: "prompt", prompt: payload.prompt };
		case "PreToolUse":
			return {
				...metadata,
				kind: "tool-pre",
				tool: codexTool(payload.tool_name, payload.tool_input),
			};
		case "PostToolUse":
			return {
				...metadata,
				kind: "tool-post",
				tool: codexTool(payload.tool_name, payload.tool_input),
				result: { ok: "unknown", output: payload.tool_response },
			};
		case "PermissionRequest":
			return {
				...metadata,
				kind: "permission",
				tool: codexTool(payload.tool_name, payload.tool_input),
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
		case "PreCompact":
			return { ...metadata, kind: "compact-pre", trigger: payload.trigger };
		case "PostCompact":
			return { ...metadata, kind: "compact-post", trigger: payload.trigger };
		case "PostModelRequest": {
			const usage = payload.token_usage;
			if (!usage)
				return { ...metadata, kind: "ignored", event: "PostModelRequest" };
			return {
				...metadata,
				kind: "model-usage",
				model: payload.model,
				inputTokens: usage.input_tokens,
				cachedInputTokens: usage.cached_input_tokens,
				outputTokens: usage.output_tokens,
				reasoningOutputTokens: usage.reasoning_output_tokens,
				totalTokens: usage.total_tokens,
			};
		}
		case "SessionEnd":
			return { ...metadata, kind: "session-end", reason: payload.reason };
	}
}

// Format from the docs, checked by the lab in M1.7 and M1.5a.
// Codex 0.171.0 fails open on PreToolUse permissionDecision: "ask", so map ask
// to deny (with fallbackDeny explanation generated by guard/explain).
export function codexResponse(
	event: HookEvent,
	decision: HookDecision,
): HookResponse {
	if (event.kind === "tool-pre" && decision.type === "ask") {
		return encodeHookResponse(event, {
			type: "block",
			reason: decision.reason,
		});
	}
	return encodeHookResponse(event, decision);
}

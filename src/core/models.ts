import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ModelsConfig, readProjectConfig } from "./project.ts";
import type { HookCli } from "./types.ts";

export const agentRoles = [
	"implementer",
	"reviewer",
	"debugger",
	"designer",
	"researcher",
	"planner",
	"tester",
	"simplifier",
] as const;

export type AgentRole = (typeof agentRoles)[number];

const roleTier = {
	implementer: "small",
	reviewer: "strong",
	debugger: "strong",
	designer: "strong",
	researcher: "strong",
	planner: "strong",
	tester: "strong",
	simplifier: "small",
} as const;

const claudeAliases = new Set(["sonnet", "haiku", "opus"]);

// Every agent file trume writes carries this line; a same-name file without
// it is the user's own agent, which trume neither overwrites nor governs.
export const agentMarker = "trume-generated";

export function agentFilePath(cli: HookCli, role: AgentRole): string {
	return cli === "claude"
		? `.claude/agents/${role}.md`
		: `.codex/agents/${role}.toml`;
}

export function resolveAgentRole(
	agentType: string | undefined,
	projectRoot: string,
	cli: HookCli,
	config?: { clis: readonly HookCli[] },
): AgentRole | undefined {
	const role = agentType?.trim().toLowerCase() as AgentRole | undefined;
	if (!role || !agentRoles.includes(role)) return undefined;
	if (!config) {
		try {
			config = readProjectConfig(projectRoot);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	if (config && !config.clis.includes(cli)) return undefined;
	try {
		const file = readFileSync(join(projectRoot, agentFilePath(cli, role)));
		return file.includes(agentMarker) ? role : undefined;
	} catch (error) {
		// No project file of that name: the agent can only be trume's.
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? role
			: undefined;
	}
}

export function roleModel(
	models: ModelsConfig,
	cli: HookCli,
	role: AgentRole,
): string {
	const tiers = models[cli];
	return (
		(role === "debugger" ? tiers.debugger : undefined) ?? tiers[roleTier[role]]
	);
}

export function isReadOnlyRole(role: AgentRole | undefined): boolean {
	return role === "reviewer" || role === "debugger";
}

// How hook messages name the subagent the main thread must call.
export function subagentCall(
	cli: HookCli,
	role: AgentRole,
	models: ModelsConfig,
): string {
	const parts = [`model ${roleModel(models, cli, role)}`];
	if (isReadOnlyRole(role)) parts.push("read-only, fresh context");
	if (cli === "claude") parts.push("foreground, run_in_background: false");
	return `subagent ${role} (${parts.join(", ")})`;
}

export function matchesExpectedModel(
	cli: HookCli,
	expected: string,
	actual: string,
): boolean {
	// Bedrock (`us.anthropic.claude-…-v1:0`), Vertex (`claude-…@20250929`)
	// and the 1M-context suffix (`[1m]`) name the same Claude model.
	const claudeName = (model: string) =>
		model
			.trim()
			.toLowerCase()
			.replace(/\[1m\]$/, "")
			.replace(/^(?:[a-z]{2,4}\.)?anthropic\./, "")
			.replace(/@[\w.-]+$/, "")
			.replace(/-v\d+(?::\d+)?$/, "");
	if (cli === "codex") {
		const exp = expected.trim().toLowerCase();
		return exp !== "" && actual.trim().toLowerCase() === exp;
	}
	const exp = claudeName(expected);
	const act = claudeName(actual);
	if (!exp || !act) return false;

	if (claudeAliases.has(exp)) {
		return (
			act === exp ||
			act.startsWith(`claude-${exp}-`) ||
			new RegExp(`^claude-\\d+(?:-\\d+)?-${exp}(?:$|[-.])`).test(act)
		);
	}
	return act === exp || act.startsWith(`${exp}-`);
}

export function readClaudeTranscriptModels(
	transcriptPath: string | undefined,
): string[] {
	if (!transcriptPath || !existsSync(transcriptPath)) return [];
	let content: string;
	try {
		content = readFileSync(transcriptPath, "utf8");
	} catch {
		return [];
	}
	const models: string[] = [];
	const seen = new Set<string>();
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as {
				message?: { model?: unknown };
			};
			const model = parsed?.message?.model;
			if (
				typeof model === "string" &&
				model.trim() &&
				model !== "<synthetic>" &&
				!seen.has(model)
			) {
				seen.add(model);
				models.push(model);
			}
		} catch {
			// Skip malformed JSONL lines in transcript.
		}
	}
	return models;
}

export function verifySubagentModels(
	cli: HookCli,
	expected: string,
	actualModels: readonly string[],
): { ok: true; model: string } | { ok: false; reason: string } {
	const models = actualModels.map((m) => m.trim()).filter(Boolean);
	if (models.length === 0) {
		return {
			ok: false,
			reason: `Could not verify the subagent's actual model (required "${expected}").`,
		};
	}
	const mismatch = models.find(
		(actual) => !matchesExpectedModel(cli, expected, actual),
	);
	if (mismatch !== undefined) {
		return {
			ok: false,
			reason: `Subagent runs model "${mismatch}", not the required "${expected}".`,
		};
	}
	const lastModel = models[models.length - 1] ?? expected;
	return { ok: true, model: lastModel };
}

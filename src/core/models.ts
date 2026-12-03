import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HookCli } from "../hooks/types.ts";
import { type ModelsConfig, readProjectConfig } from "./project.ts";

export const agentRoles = [
	"implementer",
	"reviewer",
	"debugger",
	"designer",
	"researcher",
	"planner",
	"tester",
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
} as const;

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

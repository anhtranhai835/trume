import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HookCli } from "../hooks/types.ts";
import { readProjectConfig } from "./project.ts";

export const agentRoles = [
	"implementer",
	"reviewer",
	"debugger",
	"designer",
	"researcher",
	"planner",
	"tester",
	"code-simplifier",
	"docs-manager",
] as const;

export type AgentRole = (typeof agentRoles)[number];

// Every agent file trume writes carries this line; a same-name file without
// it is the user's own agent, which trume neither overwrites nor governs.
export const agentMarker = "trume-generated";

const agentDirs = {
	claude: ".claude/agents",
	codex: ".codex/agents",
	cursor: ".cursor/agents",
	agy: ".agents/agents",
} as const satisfies Record<HookCli, string>;

export function agentFilePath(cli: HookCli, role: AgentRole): string {
	return `${agentDirs[cli]}/${role}.${cli === "codex" ? "toml" : "md"}`;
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

export function isReadOnlyRole(role: AgentRole | undefined): boolean {
	return role === "reviewer" || role === "debugger" || role === "docs-manager";
}

// The way back to REVIEW after a change. In parallel execution CODE waits for
// the implementer, so stopping again would only use up the attempts.
export function reviewAgain(execution: "single" | "multi"): string {
	return `${execution === "multi" ? `Call ${subagentCall("implementer")} to check the change and run the tests` : "Stop again to rerun the tests"}, then have the reviewer review the new diff.`;
}

// How hook messages name the subagent the main thread must call.
export function subagentCall(role: AgentRole): string {
	return isReadOnlyRole(role)
		? `subagent ${role} (read-only, fresh context)`
		: `subagent ${role}`;
}

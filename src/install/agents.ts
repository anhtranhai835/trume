import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { agyReadTools } from "../adapters/agy.ts";
import {
	type AgentRole,
	agentFilePath,
	agentMarker,
	agentRoles,
} from "../core/models.ts";
import { type InstallMode, readProjectConfig } from "../core/project.ts";
import { nameSkills } from "../core/skill-names.ts";
import type { HookCli } from "../hooks/types.ts";
import {
	installDigest,
	localProjectFile,
	readAsset,
} from "./install-assets.ts";
import { shippedAgentDigests } from "./shipped-agents.ts";

function tomlMultiline(value: string): string {
	const escaped = value.replaceAll("\\", "\\\\").replaceAll('"""', '\\"""');
	return `"""\n${escaped}\n"""`;
}

const catalog = "trume/component-catalog.md";
const markerNote = `${agentMarker}: created by trume; configure the model in this agent file.`;

type AgentSpec = {
	description: string;
	readOnly: boolean;
	skill?: string;
	codexEffort: "low" | "medium" | "high";
	instructions: string;
};

const agents: Record<AgentRole, AgentSpec> = {
	researcher: {
		description:
			"Writes research, brainstorm, grill or spec documents assigned by the trume orchestrator.",
		readOnly: false,
		skill: "research",
		codexEffort: "medium",
		instructions: [
			"Take the assigned Research, Brainstorm, Grill or Spec step in a fresh context.",
			"Use `trume:research`, `trume:brainstorm`, `trume:grill` or `trume:spec` for that step.",
			"",
			"## Inputs and scope",
			"Read the digests and source map under `trume/00-baseline/` and any preceding stage documents.",
			"Write only the assigned document under `trume/01-research/`, `trume/01a-brainstorm/`, `trume/02-grill/` or `trume/03-specs/`.",
			"State assumptions, cite evidence and keep each change within the assigned scope.",
			"",
			"## Done",
			"Check the required sections for the assigned stage and mark any assumption still open.",
			"Return the document for checking and flag questions that need product judgment.",
		].join("\n"),
	},
	planner: {
		description:
			"Drafts a feature plan with architecture, test cases and implementation tasks.",
		readOnly: false,
		skill: "plan",
		codexEffort: "medium",
		instructions: [
			"Take the PLAN step in a fresh context. Use `trume:plan`.",
			"",
			"## Inputs",
			"Read the approved spec in `trume/03-specs/`, earlier decisions and the selected design in `trume/04-design/` if present.",
			`Inspect the affected code and read \`trume/architecture.md\` and \`${catalog}\` if it exists.`,
			"",
			"## Scope and done rule",
			"Prepare the assigned plan using the feature's current template. Write the project draft only if the main agent delegates that file.",
			"State assumptions, keep tasks small and give each task its REQ IDs, exact files, dependencies and checks. For layered plans include its Test Plan cases, path and interfaces.",
			"Verify each listed path and order tasks that share a file.",
			"Flag an unresolved decision with the evidence needed to settle it.",
			"Return the complete draft to the main agent for independent review and user approval.",
		].join("\n"),
	},
	tester: {
		description:
			"Writes requirement tests and verifies that they fail for the missing behavior.",
		readOnly: false,
		skill: "tdd",
		codexEffort: "medium",
		instructions: [
			"Take the IMPLEMENT TEST step for one assigned task. Use `trume:tdd`.",
			"",
			"## Inputs and scope",
			"Read the task, its Test Plan rows and relevant signatures in `trume/05-plans/`, its REQs in `trume/03-specs/` and the selected design if relevant.",
			"Write only test files. Use the existing test runner and name the REQ IDs and assigned TC IDs in the new tests. Copy the literal expected values from the plan.",
			"State assumptions, make surgical changes and define observable checks for the requested behavior.",
			"Check behavior through the interfaces named in the spec.",
			"",
			"## Done",
			"Resolve setup and syntax errors before reporting a valid red.",
			"Run the suite and confirm the tests fail because the behavior is missing. Return the command, result and changed test paths so Stop can lock them.",
		].join("\n"),
	},
	implementer: {
		description:
			"Implements product code for one assigned trume task with locked requirement tests.",
		readOnly: false,
		skill: "tdd",
		codexEffort: "low",
		instructions: [
			"Take the IMPLEMENT CODE step for one assigned task. Use `trume:tdd`.",
			"Read the task in `trume/05-plans/`, its REQs in `trume/03-specs/` and the locked tests.",
			"- State assumptions and ask the orchestrator when unclear.",
			"- Write the minimum code that meets the REQs, with nothing speculative.",
			"- Make surgical changes and touch only what the task needs.",
			"- Define the check first (a red test), then loop until it passes.",
			"Edit only the product files needed by the task.",
			"- NEVER edit or delete locked test files.",
			"- Keep the change minimal and inside the task scope, and make the whole test suite pass.",
			"- From the second retry on, follow `trume:debug` to verify the cause before editing.",
			"- Read the debugger's diagnosis in `.trume/advice.md` if present.",
			"- For a web UI task, build to the chosen option in `trume/04-design/` and `DESIGN.md`, follow the taste-skill `design-taste-frontend` skill (or the UI skill the user named) and the modern web rules of `trume:design`.",
			`- Read \`${catalog}\` if it exists and reuse the components, services and functions it lists instead of rewriting them. When done, add any new shared piece you created to the catalog (name, path, one-line API); create the file if it is missing.`,
			"Return the product changes and suite result when green.",
		].join("\n"),
	},
	"code-simplifier": {
		description:
			"Simplifies the current task's green product changes before independent review.",
		readOnly: false,
		skill: "tdd",
		codexEffort: "medium",
		instructions: [
			"Take only the REFACTOR step of `trume:tdd` after CODE passes.",
			"Read the task, REQs, locked tests and product diff. Limit edits to code changed for this task.",
			"Remove duplication or unnecessary nesting only where it improves clarity. Preserve public APIs, results, errors and side effects.",
			"Never change tests, configuration or unrelated code. If nothing is clearer, leave the code alone.",
			"Report what changed or why no edit helped. Return the suite result and flag any regression for correction before REVIEW.",
		].join("\n"),
	},
	"docs-manager": {
		description:
			"Audits documentation against a confirmed feature merge in a fresh read-only context.",
		readOnly: true,
		codexEffort: "medium",
		instructions: [
			"Read the supplied repository, merged PR diff, merge SHA and feature requirements. Never edit files or publish changes.",
			"Compare observable behavior, commands, examples and upgrade steps with docs/, README variants and CHANGELOG or CHANGES.",
			"Respect the project's release conventions and existing entries. Avoid duplicate changelog notes.",
			"Report each gap with path, section, evidence and proposed wording. If current, name the files checked and why no update is needed. Flag unavailable evidence.",
		].join("\n"),
	},
	reviewer: {
		description:
			"Independent reviewer subagent (strong model, read-only, fresh context) that reviews the diff and returns VERDICT pass/fail.",
		readOnly: true,
		skill: "review",
		codexEffort: "medium",
		instructions: [
			"You are trume's independent reviewer for the current document or code, in a fresh read-only context.",
			"Check for speculative code, unrelated changes, and a missing check.",
			"Use `trume:review` and, when the change calls for it, `trume:security`. For a web UI change, also check it with the UI review heuristics of `trume:design`.",
			"- NEVER edit, create or delete any file (no Write/Edit/apply_patch/shell writes).",
			"",
			"## Evidence and verdict",
			"- For a document review, read the assigned document and evidence (spec: Research, Brainstorm when present, and Grill; baseline: inventory and sources; overlay: current asset, draft and score). Include Reviewed: <document path> before the verdict.",
			"- For a code review, read the diff in `.trume/review-diff.patch` (trume writes it when the task enters REVIEW, with the new files listed at the end; read those in full), the locked test files and the product code. Check them against the task's REQs and include Reviewed: task <task ID> before the verdict.",
			"- Fail hard on: hardcoding to pass tests, skipped edge cases, changes outside the scope, or wrong/unsafe logic.",
			`- Check against \`${catalog}\` if it exists: code that rewrites something already in the catalog is a failure (give \`file:line\` and the catalog entry to use).`,
			"- Your final answer MUST have a `## Summary` section and an `## Issues` section (on fail: give `file:line` and how to fix), and end with exactly one standalone line: `VERDICT: pass` or `VERDICT: fail`.",
		].join("\n"),
	},
	debugger: {
		description:
			"Read-only diagnosis after the second failed Stop or a failed review.",
		readOnly: true,
		skill: "debug",
		codexEffort: "high",
		instructions: [
			"Diagnose the failure in a fresh read-only context. Use `trume:debug`.",
			"",
			"## Inputs",
			"Read the error log or review under `trume/06-implementation/`, the task in `trume/05-plans/` and the affected code or tests.",
			"Read the prior attempts from the main agent and identify what each one established.",
			"State assumptions and trace the failure to the earliest confirmed cause.",
			"",
			"## Done",
			"Leave files untouched. Return a short diagnosis to the main agent.",
			"- Cause and the affected behavior.",
			"- Evidence from the log or code, including any gap that prevents confirmation.",
			"- Smallest fix and the check that would verify it.",
		].join("\n"),
	},
	designer: {
		description:
			"Designer subagent that prepares UI directions and mockups for an approved feature spec.",
		readOnly: false,
		skill: "design",
		codexEffort: "medium",
		instructions: [
			"You prepare Design options for an approved spec with Screens in a fresh context.",
			"",
			"## Inputs and scope",
			"State assumptions, follow existing patterns and limit changes to the assigned screens.",
			"Use `trume:design`. Read the spec, the UI grill answers and the design system.",
			"Find the approved spec under `trume/03-specs/` and the design system in `DESIGN.md` if present.",
			"Write only the assigned files in the feature folder under trume/04-design/. Use the UI grill answers supplied by the main thread.",
			"",
			"## Done",
			"Check that each option covers the required screens and their interaction states.",
			"Build three distinct standalone HTML options and describe their trade-offs and UI states in design.md. The main thread presents them and only the user chooses.",
		].join("\n"),
	},
};

export function agentSkill(
	role: AgentRole,
	phase?: string,
): string | undefined {
	if (
		role === "researcher" &&
		(phase === "brainstorm" || phase === "grill" || phase === "spec")
	)
		return phase;
	return agents[role].skill;
}

export function claudePreloadsSkill(
	root: string,
	role: AgentRole,
	skill: string,
): boolean {
	const file = localProjectFile(root, agentFilePath("claude", role));
	const text = readOrUndefined(file)?.replaceAll("\r\n", "\n");
	const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text ?? "")?.[1];
	const skills = /^skills:\s*\n((?:[ \t]+- [^\n]+\n?)+)/m.exec(
		header ?? "",
	)?.[1];
	return (
		skills?.split("\n").some((line) => line.trim() === `- ${skill}`) ?? false
	);
}

function renderClaude(
	role: AgentRole,
	install: InstallMode,
	includeSkill = true,
): string {
	const spec = agents[role];
	const tools = [
		...(spec.readOnly
			? ["Read", "Grep", "Glob"]
			: ["Read", "Edit", "Write", "Bash", "Grep", "Glob"]),
		...(includeSkill ? ["Skill"] : []),
	];
	return [
		"---",
		`name: ${role}`,
		`description: ${spec.description}`,
		"tools:",
		...tools.map((tool) => `  - ${tool}`),
		...(spec.readOnly
			? ["disallowedTools:", "  - Write", "  - Edit", "  - Bash"]
			: []),
		"---",
		"",
		`<!-- ${markerNote} -->`,
		"",
		nameSkills(spec.instructions, install),
		"",
	].join("\n");
}

function isUneditedWithoutSkill(role: AgentRole, content: string): boolean {
	const normalized = content.replaceAll("\r\n", "\n");
	return (
		normalized === renderClaude(role, "link", false) ||
		normalized === renderClaude(role, "plugin", false)
	);
}

function claudeMissingSkill(content: string): boolean {
	const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(
		content.replaceAll("\r\n", "\n"),
	)?.[1];
	const match =
		/^tools:[ \t]*([^\n]*)(?:\n((?:[ \t]+-[ \t]+[^\n]+\n?)*))?/m.exec(
			header ?? "",
		);
	if (!match) return false;
	const tools = `${match[1] ?? ""}\n${match[2] ?? ""}`
		.replace(/^\[|\]$/gm, "")
		.split(/[\n,]/)
		.map((item) =>
			item
				.replace(/^[ \t]*-[ \t]*/, "")
				.trim()
				.replace(/^['"]|['"]$/g, ""),
		)
		.filter(Boolean);
	return tools.length > 0 && !tools.some((tool) => /^Skill(?:\(|$)/.test(tool));
}

function renderCodex(role: AgentRole, install: InstallMode): string {
	const spec = agents[role];
	return [
		`# ${markerNote}`,
		`name = ${JSON.stringify(role)}`,
		`description = ${JSON.stringify(spec.description)}`,
		`model_reasoning_effort = "${spec.codexEffort}"`,
		`developer_instructions = ${tomlMultiline(nameSkills(spec.instructions, install))}`,
		"",
	].join("\n");
}

// Cursor enforces read-only roles with readonly: true.
function renderCursor(role: AgentRole, install: InstallMode): string {
	const spec = agents[role];
	return [
		"---",
		`name: ${role}`,
		`description: ${spec.description}`,
		"model: inherit",
		...(spec.readOnly ? ["readonly: true"] : []),
		"---",
		"",
		`<!-- ${markerNote} -->`,
		"",
		nameSkills(spec.instructions, install),
		"",
	].join("\n");
}

// agy limits a read-only role to its read tools with a tools allowlist.
function renderAgy(role: AgentRole, install: InstallMode): string {
	const spec = agents[role];
	return [
		"---",
		`name: ${role}`,
		`description: ${spec.description}`,
		...(spec.readOnly
			? [
					"tools:",
					...agyReadTools
						.filter((tool) => tool !== "read_file")
						.map((tool) => `  - ${tool}`),
				]
			: []),
		"---",
		"",
		`<!-- ${markerNote} -->`,
		"",
		nameSkills(spec.instructions, install),
		"",
	].join("\n");
}

const renderers = {
	claude: renderClaude,
	codex: renderCodex,
	cursor: renderCursor,
	agy: renderAgy,
} satisfies Record<HookCli, (role: AgentRole, install: InstallMode) => string>;

// Names trume used before its agents dropped the prefix; sync removes them.
const legacyFiles = (["implementer", "reviewer", "advisor"] as const).flatMap(
	(role) => [
		`.claude/agents/trume-${role}.md`,
		`.codex/agents/trume_${role}.toml`,
	],
);
legacyFiles.push(
	".claude/agents/advisor.md",
	".codex/agents/advisor.toml",
	".claude/agents/simplifier.md",
	".codex/agents/simplifier.toml",
);

function agentFiles({ install, clis }: ReturnType<typeof readProjectConfig>): {
	cli: HookCli;
	role: AgentRole;
	path: string;
	content: string;
}[] {
	return clis.flatMap((cli) =>
		agentRoles.map((role) => ({
			cli,
			role,
			path: agentFilePath(cli, role),
			content: renderers[cli](role, install),
		})),
	);
}

function readOrUndefined(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

// The user's own agent files with a trume agent's name (no marker line):
// trume leaves them alone, so that agent cannot run.
export function agentClashes(projectRoot: string): string[] {
	return agentChanges(projectRoot).clashes;
}

export function missingAgentFiles(projectRoot: string): string[] {
	return agentChanges(projectRoot).files.map(([path]) => path);
}

export function agentChanges(
	projectRoot: string,
	config?: ReturnType<typeof readProjectConfig>,
) {
	const files: [string, string][] = [];
	const updates: [string, string][] = [];
	const clashes: string[] = [];
	const existing: string[] = [];
	const missingSkill: string[] = [];
	const selected = config ?? readProjectConfig(projectRoot);
	const otherMode = selected.install === "plugin" ? "link" : "plugin";
	for (const { cli, role, path, content } of agentFiles(selected)) {
		const current = readOrUndefined(localProjectFile(projectRoot, path));
		if (current !== undefined && !current.includes(agentMarker)) {
			clashes.push(path);
			continue;
		}
		if (current === undefined) {
			files.push([path, content]);
			continue;
		}
		const render = renderers[cli];
		const normalized = current.replaceAll("\r\n", "\n");
		if (
			(cli === "claude" && isUneditedWithoutSkill(role, current)) ||
			(normalized !== content &&
				(normalized === render(role, otherMode) ||
					shippedAgentDigests.has(installDigest(current))))
		) {
			updates.push([path, content]);
			continue;
		}
		existing.push(path);
		if (cli === "claude" && claudeMissingSkill(current))
			missingSkill.push(path);
	}
	return { files, updates, clashes, existing, missingSkill };
}

export function legacyAgentFiles(
	projectRoot: string,
	{ clis } = readProjectConfig(projectRoot),
): string[] {
	return legacyFiles.filter((path) => {
		if (
			!clis.some((cli) =>
				path.startsWith(dirname(agentFilePath(cli, "reviewer"))),
			)
		)
			return false;
		const content = readAsset(projectRoot, path)?.toString("utf8");
		return content !== undefined && isTrumeLegacyAgent(content);
	});
}

// A marker survives project edits. Retire only recognized templates and let
// removeInstallFiles recheck their digests when the plan is applied.
export function planDroppedAgents(
	root: string,
	dropped: readonly HookCli[],
	remove: Map<string, string>,
) {
	const kept: string[] = [];
	for (const cli of dropped) {
		for (const role of agentRoles) {
			const path = agentFilePath(cli, role);
			const content = readAsset(root, path, true)?.toString("utf8");
			if (!content?.includes(agentMarker)) continue;
			const normalized = content.replaceAll("\r\n", "\n");
			const render = renderers[cli];
			if (
				normalized === render(role, "link") ||
				normalized === render(role, "plugin") ||
				shippedAgentDigests.has(installDigest(content)) ||
				(cli === "claude" && isUneditedWithoutSkill(role, normalized))
			)
				remove.set(path, installDigest(content));
			else kept.push(path);
		}
	}
	return kept;
}

// Writes trume's agent files, skipping clashes; returns the paths written.
export function installMissingAgents(
	projectRoot: string,
	{ files, updates } = agentChanges(projectRoot),
	legacy = legacyAgentFiles(projectRoot),
): string[] {
	const written: string[] = [];
	for (const [relativePath, content] of files) {
		const absolutePath = localProjectFile(projectRoot, relativePath);
		mkdirSync(dirname(absolutePath), { recursive: true });
		try {
			writeFileSync(absolutePath, content, { flag: "wx" });
			written.push(relativePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	for (const [relativePath, content] of updates) {
		writeFileSync(localProjectFile(projectRoot, relativePath), content);
		written.push(relativePath);
	}
	for (const path of legacy)
		rmSync(localProjectFile(projectRoot, path), { force: true });
	return written;
}

// Old prefixed agent files had no marker line; trume's own always opened
// their instructions with "You are trume's `<role>`". Anything else under an
// old name is the user's file and stays.
function isTrumeLegacyAgent(content: string): boolean {
	return (
		content.includes(agentMarker) ||
		/You are trume's (?:independent )?`(?:implementer|reviewer|advisor)`/.test(
			content,
		)
	);
}

export function clashMessage(clashes: readonly string[]): string {
	return `${clashes.join(", ")} already exist without the ${agentMarker} line, so they are your own agents and trume does not overwrite them. Rename or move them, then run trume init.`;
}

export function missingSkillMessage(paths: readonly string[]): string {
	return `edited Claude agent files omit Skill from tools (${paths.join(", ")}). Add \`  - Skill\` under \`tools:\` in their frontmatter so they can invoke trume skills.`;
}

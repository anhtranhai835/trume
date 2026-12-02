import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { localProjectFile } from "./install-assets.ts";
import {
	type AgentRole,
	agentFilePath,
	agentMarker,
	agentRoles,
	roleModel,
} from "./models.ts";
import { type InstallMode, readProjectConfig } from "./project.ts";
import { nameSkills, skillName } from "./skill-names.ts";
import { writeAtomic } from "./state.ts";
import type { HookCli } from "./types.ts";

function tomlMultiline(value: string): string {
	const escaped = value.replaceAll("\\", "\\\\").replaceAll('"""', '\\"""');
	return `"""\n${escaped}\n"""`;
}

function yamlScalar(value: string): string {
	return /^[A-Za-z0-9._-]+$/.test(value) ? value : JSON.stringify(value);
}

const catalog = "trume/component-catalog.md";
const markerNote = `${agentMarker}: written by \`trume agents sync\` from the models in trume/project.yaml; edits here are overwritten.`;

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
			"Writes research, grill or spec documents assigned by the trume orchestrator.",
		readOnly: false,
		skill: "research",
		codexEffort: "medium",
		instructions: [
			"Take the assigned Research, Grill or Spec step in a fresh context.",
			"Use `trume:research`, `trume:grill` or `trume:spec` for that step.",
			"",
			"## Inputs and scope",
			"Read the digests and source map under `trume/00-baseline/` and any preceding stage documents.",
			"Write only the assigned document under `trume/01-research/`, `trume/02-grill/` or `trume/03-specs/`.",
			"State assumptions, cite evidence and keep each change within the assigned scope.",
			"",
			"## Done",
			"Check the required sections for the assigned stage and mark any assumption still open.",
			"Return the document for checking and flag questions that need product judgment.",
		].join("\n"),
	},
	planner: {
		description:
			"Breaks an approved feature spec into small implementation tasks.",
		readOnly: false,
		skill: "plan",
		codexEffort: "medium",
		instructions: [
			"Take the PLAN step in a fresh context. Use `trume:plan`.",
			"",
			"## Inputs",
			"Read the approved spec in `trume/03-specs/`, earlier decisions and the selected design in `trume/04-design/` if present.",
			`Inspect the affected code and read \`${catalog}\` if it exists.`,
			"",
			"## Scope and done rule",
			"Write only the assigned feature plan in `trume/05-plans/`. Keep writes within `trume/`.",
			"State assumptions, keep tasks small and give each task its REQ IDs, exact files, dependencies and checks.",
			"Verify each listed path and order tasks that share a file.",
			"Flag an unresolved decision with the evidence needed to settle it.",
			"Return the plan once every REQ is covered and each task has an observable done rule.",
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
			"Read the task in `trume/05-plans/`, its REQs in `trume/03-specs/` and the selected design if relevant.",
			"Write only test files. Use the existing test runner and name the REQ IDs in the new tests.",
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
			"- For a web UI task, build to the chosen option in `trume/04-design/` and `DESIGN.md`, follow `trume:ui-craft` (read its craft floor before any UI edit) and the modern web rules of `trume:design`.",
			`- Read \`${catalog}\` if it exists and reuse the components, services and functions it lists instead of rewriting them. When done, add any new shared piece you created to the catalog (name, path, one-line API); create the file if it is missing.`,
			"Return the product changes and suite result when green.",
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
			"Use `trume:review` and, when the change calls for it, `trume:security`. For a web UI change, also check it with the UI review heuristics of `trume:design` and the critique and audit playbooks of `trume:ui-craft`.",
			"- NEVER edit, create or delete any file (no Write/Edit/apply_patch/shell writes).",
			"",
			"## Evidence and verdict",
			"- For a document review, read the assigned document and evidence (spec: the paired research and grill; baseline: inventory and sources; overlay: current asset, draft and score). Include Reviewed: <document path> before the verdict.",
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
	simplifier: {
		description:
			"Simplifies the task's green product changes while preserving behavior.",
		readOnly: false,
		codexEffort: "low",
		instructions: [
			"Take the IMPLEMENT SIMPLIFY step after CODE is green and before REVIEW.",
			"",
			"## Inputs and scope",
			"Read the task in `trume/05-plans/`, the REQs in `trume/03-specs/` and the current product diff.",
			"Use the rules below for this pass. Edit only the given list of changed product files. Leave locked tests untouched.",
			"State assumptions, make surgical changes and keep only code needed for the current behavior.",
			"Keep public interfaces and error behavior intact. Follow nearby conventions.",
			"",
			"## Done",
			"Simplify where it improves clarity. A no-op is valid when the diff is already clear.",
			"Return a summary of the refinements. Stop runs the full suite before REVIEW.",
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
	if (role === "researcher" && (phase === "grill" || phase === "spec"))
		return phase;
	return agents[role].skill;
}

function renderClaude(
	role: AgentRole,
	model: string,
	install: InstallMode,
): string {
	const spec = agents[role];
	const tools = spec.readOnly
		? ["Read", "Grep", "Glob"]
		: ["Read", "Edit", "Write", "Bash", "Grep", "Glob"];
	return [
		"---",
		`name: ${role}`,
		`description: ${spec.description}`,
		`model: ${yamlScalar(model)}`,
		"tools:",
		...tools.map((tool) => `  - ${tool}`),
		...(spec.readOnly
			? ["disallowedTools:", "  - Write", "  - Edit", "  - Bash"]
			: []),
		...(spec.skill ? ["skills:", `  - ${skillName(spec.skill, install)}`] : []),
		"---",
		"",
		`<!-- ${markerNote} -->`,
		"",
		nameSkills(spec.instructions, install),
		"",
	].join("\n");
}

function renderCodex(
	role: AgentRole,
	model: string,
	install: InstallMode,
): string {
	const spec = agents[role];
	return [
		`# ${markerNote}`,
		`name = ${JSON.stringify(role)}`,
		`description = ${JSON.stringify(spec.description)}`,
		`model = ${JSON.stringify(model)}`,
		`model_reasoning_effort = "${spec.codexEffort}"`,
		`sandbox_mode = "${spec.readOnly ? "read-only" : "workspace-write"}"`,
		`developer_instructions = ${tomlMultiline(nameSkills(spec.instructions, install))}`,
		"",
	].join("\n");
}

// Names trume used before its agents dropped the prefix; sync removes them.
const legacyFiles = (["implementer", "reviewer", "advisor"] as const).flatMap(
	(role) => [
		`.claude/agents/trume-${role}.md`,
		`.codex/agents/trume_${role}.toml`,
	],
);
legacyFiles.push(".claude/agents/advisor.md", ".codex/agents/advisor.toml");

// The agent files trume generates from project.yaml models, as
// [relative path, content]; `trume doctor` compares them with the disk.
export function agentFiles(
	projectRoot: string,
	{ models, install, clis } = readProjectConfig(projectRoot),
): [string, string][] {
	return clis.flatMap((cli) =>
		agentRoles.map((role): [string, string] => [
			agentFilePath(cli, role),
			(cli === "claude" ? renderClaude : renderCodex)(
				role,
				roleModel(models, cli, role),
				install,
			),
		]),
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

// trume's agent files that are missing or differ from project.yaml. CLIs
// load agents when a session starts, so a fix only helps the next session.
export function driftedAgentFiles(projectRoot: string): string[] {
	return agentChanges(projectRoot).drifted;
}

export function agentChanges(
	projectRoot: string,
	config?: ReturnType<typeof readProjectConfig>,
) {
	const files: [string, string][] = [];
	const clashes: string[] = [];
	const drifted: string[] = [];
	for (const [path, content] of agentFiles(projectRoot, config)) {
		const current = readOrUndefined(localProjectFile(projectRoot, path));
		if (current !== undefined && !current.includes(agentMarker)) {
			clashes.push(path);
			continue;
		}
		files.push([path, content]);
		// Git with core.autocrlf=true checks the files out with CRLF.
		if (current?.replaceAll("\r\n", "\n") !== content.replaceAll("\r\n", "\n"))
			drifted.push(path);
	}
	return { files, clashes, drifted };
}

export function legacyAgentFiles(
	projectRoot: string,
	{ clis } = readProjectConfig(projectRoot),
	dropped: readonly HookCli[] = [],
): string[] {
	return [
		...legacyFiles.filter((path) =>
			[...clis, ...dropped].some((cli) => path.startsWith(`.${cli}/`)),
		),
		...dropped.flatMap((cli) =>
			agentRoles.map((role) => agentFilePath(cli, role)),
		),
	].filter((path) => {
		const content = readOrUndefined(localProjectFile(projectRoot, path));
		return (
			content !== undefined &&
			(legacyFiles.includes(path)
				? isTrumeLegacyAgent(content)
				: content.includes(agentMarker))
		);
	});
}

// Writes trume's agent files, skipping clashes; returns the paths written.
export function syncAgents(
	projectRoot: string,
	{ files } = agentChanges(projectRoot),
	legacy = legacyAgentFiles(projectRoot),
): string[] {
	for (const [relativePath, content] of files) {
		const absolutePath = localProjectFile(projectRoot, relativePath);
		mkdirSync(dirname(absolutePath), { recursive: true });
		writeAtomic(absolutePath, content);
	}
	for (const path of legacy)
		rmSync(localProjectFile(projectRoot, path), { force: true });
	return files.map(([relativePath]) => relativePath);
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
	return `${clashes.join(", ")} already exist without the ${agentMarker} line, so they are your own agents and trume does not overwrite them. Rename or move them, then run trume agents sync.`;
}

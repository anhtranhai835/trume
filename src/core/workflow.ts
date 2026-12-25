import manual from "../templates/WORKFLOW.md" with { type: "text" };
import { designDoc, designPath, stagePath } from "./layout.ts";
import type { AgentRole } from "./models.ts";
import type { ProjectConfig } from "./project.ts";
import { skillName } from "./skill-names.ts";
import type { FeatureDoc } from "./templates.ts";

export type StopDecision =
	| { type: "allow" }
	| { type: "continue"; reason: string };

export const workflowFile = "trume/WORKFLOW.md";
export const documentOrder = [
	"research",
	"brainstorm",
	"grill",
	"spec",
	"plan",
] as const satisfies readonly FeatureDoc[];
export const featureOrder = documentOrder.flatMap<
	(typeof documentOrder)[number] | "design"
>((doc) => (doc === "spec" ? (["spec", "design"] as const) : [doc]));

const skillRows = [
	["Research", "research"],
	["Brainstorm", "brainstorm"],
	["Grill", "grill"],
	["Spec", "spec"],
	["Design", "design"],
	["Plan", "plan"],
	["Test / Code / Refactor", "tdd"],
	["Review", "review", "security"],
	["Debug", "debug"],
	["Catalog", "catalog"],
	["Risky change", "predict"],
	["Ship", "ship"],
	["Release", "release"],
	["Continue", "next"],
] as const;

export function skillTable(install: ProjectConfig["install"]): string[] {
	return [
		"| Step | Skill | Step | Skill |",
		"| --- | --- | --- | --- |",
		...skillRows
			.filter((_, index) => index % 2 === 0)
			.map(
				(_, row) =>
					`| ${skillRows
						.slice(row * 2, row * 2 + 2)
						.flatMap(([step, primary, extra]) => [
							step,
							`\`${skillName(primary, install)}\`${extra ? ` + \`${skillName(extra, install)}\` when relevant` : ""}`,
						])
						.join(" | ")} |`,
			),
	];
}

export function renderWorkflow(config: ProjectConfig, cli: string): string {
	const { install, mode = "idea", execution, maxParallel } = config;
	const at = { id: "Fxxx", dir: "Fxxx-slug" };
	const row = (
		step: string,
		task: string,
		skill: string | undefined,
		file: string,
		check: string,
		advance: string,
		next: string,
		role: AgentRole | "main",
	) =>
		`| ${step} | ${execution === "multi" || role === "reviewer" || role === "debugger" || role === "code-simplifier" ? `\`${role}\`` : "Main agent"} | ${task} | ${skill ? `\`${skillName(skill, install)}\`` : "Karpathy rules"} | ${file} | ${check} | ${advance} | ${next} |`;
	const path = (stage: Parameters<typeof stagePath>[1]) =>
		`\`${stagePath(at, stage)}\``;
	const next = "Agent runs `trume next`.";
	const steps = {
		research: row(
			"RESEARCH",
			"Cite findings, constraints and candidate approaches.",
			"research",
			path("research"),
			"Context, Findings and Options are filled.",
			next,
			"BRAINSTORM",
			"researcher",
		),
		brainstorm: row(
			"BRAINSTORM",
			"Compare grounded approaches and prepare questions for Grill.",
			"brainstorm",
			path("brainstorm"),
			"Outcome, two options, recommendation and questions are filled.",
			next,
			"GRILL",
			"researcher",
		),
		grill: row(
			"GRILL",
			"Settle the decisions. If the foundation is open, settle stack choices, complete `trume/architecture.md`, install the test runner and set `commands.test`.",
			"grill",
			path("grill"),
			"Questions, scope and at least one sourced Decisions row are recorded.",
			next,
			"SPEC",
			"researcher",
		),
		spec: row(
			"SPEC",
			"Write testable REQs and get an independent review.",
			"spec",
			path("spec"),
			"Required sections and REQs pass validation, open questions are resolved and the current spec is approved.",
			"Agent runs `trume approve spec` after reviewer pass, then `trume next`.",
			"DESIGN for Screens, otherwise PLAN",
			"researcher",
		),
		design: row(
			"DESIGN",
			"Create three mockups and present them for the user's pick.",
			"design",
			`\`${designPath(at, designDoc)}\` and its three HTML options`,
			"The design and three previews are valid and the user picked the current version.",
			"Agent runs `trume approve design <choice>` in the answer turn, then `trume next`.",
			"PLAN",
			"designer",
		),
		plan: row(
			"PLAN",
			"Review the product, architecture, program design, Test Plan and tasks with the user.",
			"plan",
			path("plan"),
			`Foundation and inputs are ready. The current plan passes validation and has user approval${mode === "migration" ? ", and legacy behavior evidence is recorded" : ""}.`,
			"Approve in Claude's native plan dialog or run `trume approve plan` in the user's chat answer turn. Then run `trume next`.",
			"IMPLEMENT",
			"planner",
		),
	};
	const rows = [
		...featureOrder.map((phase) => steps[phase]),
		row(
			"IMPLEMENT · TEST",
			"Turn the planned edge cases into REQ tests and verify red.",
			"tdd",
			"Test files listed in the plan",
			"New tests cite the REQs and fail for the intended behavior.",
			"Agent runs `trume next` to start the task, then Stop locks the tests.",
			"CODE",
			"tester",
		),
		row(
			"IMPLEMENT · CODE",
			"Write the minimum product code for the REQs.",
			"tdd",
			"Product files listed in the plan",
			"The suite passes and locked tests match their hashes.",
			"Stop prepares the task diff.",
			"REFACTOR",
			"implementer",
		),
		row(
			"IMPLEMENT · REFACTOR",
			"Simplify changed code without changing behavior, or explain why no edit helps.",
			"tdd",
			"Changed product files in the task",
			"The simplifier finishes, locked tests match and the full suite passes again.",
			"Stop refreshes the review diff.",
			"REVIEW",
			"code-simplifier",
		),
		row(
			"IMPLEMENT · REVIEW",
			"Get an independent read-only verdict and check off passed work.",
			"review",
			`${path("plan")} and task review under ${path("implement")}`,
			"Reviewer passes and the task checklist is complete.",
			"Agent runs `trume next` for the next task.",
			"TEST for a ready task, otherwise EVALUATE",
			"reviewer",
		),
		...(config.debugger
			? [
					row(
						"DEBUG",
						"Request a read-only diagnosis after the second failed Stop or a failed review.",
						"debug",
						"`.trume/advice.md`",
						"The debugger returns the cause, evidence and smallest fix.",
						"Use the diagnosis in the next fix attempt.",
						"Resume the failed step",
						"debugger",
					),
				]
			: []),
		row(
			"EVALUATE",
			mode === "migration"
				? "Verify parity, ship and fill Delivery, then record the user's cutover decision."
				: "Verify the feature, ship and fill Delivery.",
			"ship",
			path("evaluation"),
			"Checks pass and Delivery records the exact commit, branch, open PR and green CI.",
			mode === "migration"
				? "Agent runs `trume approve cutover` in the user's answer turn. Stop closes the feature after cutover approval."
				: "Stop closes the feature after delivery.",
			"CLOSED",
			"main",
		),
	];
	const setup = {
		idea: "Open features directly. Write input digests and the backlog if inputs are provided.",
		docs: "Use the baseline sources in `trume/00-baseline/sources/` and map each section before drafting requirements.",
		inherit:
			"Before opening a feature, inventory inherited code in `trume/00-baseline/baseline.md` and get an independent review. Run `trume approve baseline` after a pass. Characterize existing behavior before editing inherited files.",
		migration:
			"Before opening a feature, map legacy units in the baseline and unit map under `trume/00-baseline/`, get an independent review and run `trume approve baseline` after a pass. Keep the legacy repositories read-only.",
	};
	const values: Record<string, string> = {
		cli,
		mode,
		execution,
		setup: setup[mode as keyof typeof setup] ?? setup.idea,
		steps: rows.join("\n"),
		research:
			mode === "idea"
				? "Keep Research short. Use input digests, the backlog and outside references. Record stack candidates and constraints when the foundation is open."
				: "If there is no source code, keep Research short. Use input digests, the backlog and outside references. Record stack candidates and constraints when the foundation is open.",
		"execution-rules":
			execution === "single"
				? "The main agent owns the steps in the table. Call `code-simplifier` after green CODE, a separate `reviewer` for independent reviews and a separate `debugger` when diagnosis is needed. Carry Grill answers straight into Spec."
				: `Delegate each step to its role agent in a fresh context. Keep only the plan and verdicts in the orchestrator context. Run independent plan tasks in separate workspaces, with at most ${maxParallel} active at once (\`maxParallel\`).`,
	};
	return manual.replace(/\{([\w:-]+)\}/g, (match, key: string) =>
		key.startsWith("skill:")
			? skillName(key.slice(6), install)
			: (values[key] ?? match),
	);
}

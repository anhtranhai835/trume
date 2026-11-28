import manual from "../templates/WORKFLOW.md" with { type: "text" };
import { designDoc, designPath, stagePath } from "./layout.ts";
import type { AgentRole } from "./models.ts";
import type { ProjectConfig } from "./project.ts";
import { skillName } from "./skill-names.ts";
import type { FeatureDoc } from "./templates.ts";

export const workflowFile = "trume/WORKFLOW.md";
export const documentOrder = [
	"research",
	"grill",
	"spec",
	"plan",
] as const satisfies readonly FeatureDoc[];
export const featureOrder = documentOrder.flatMap<
	(typeof documentOrder)[number] | "design"
>((doc) => (doc === "spec" ? (["spec", "design"] as const) : [doc]));

const skillRows = [
	["Research", "research"],
	["Grill", "grill"],
	["Spec", "spec"],
	["Design", "design"],
	["Plan", "plan"],
	["Test / Code", "tdd"],
	["Review", "review", "security"],
	["Debug", "debug"],
	["Handoff", "handoff"],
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
	const { install, mode = "idea", execution, maxParallel, simplify } = config;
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
		`| ${step} | ${execution === "multi" || role === "reviewer" || role === "debugger" ? `\`${role}\`` : "Main agent"} | ${task} | ${skill ? `\`${skillName(skill, install)}\`` : "Karpathy rules"} | ${file} | ${check} | ${advance} | ${next} |`;
	const path = (stage: Parameters<typeof stagePath>[1]) =>
		`\`${stagePath(at, stage)}\``;
	const next = "Agent runs `trume next`.";
	const steps = {
		research: row(
			"RESEARCH",
			"Cite findings and recommend an approach.",
			"research",
			path("research"),
			"Context, Findings and Options are filled.",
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
			"Split REQs into tasks with files, dependencies and checks.",
			"plan",
			path("plan"),
			`Foundation and inputs pass the entry gate. Tasks cover every REQ with valid dependencies${mode === "migration" ? " and legacy behavior evidence is recorded" : ""}.`,
			next,
			"IMPLEMENT",
			"planner",
		),
	};
	const rows = [
		...featureOrder.map((phase) => steps[phase]),
		row(
			"IMPLEMENT · TEST",
			"Write requirement tests and run them red.",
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
			"Stop advances after the agent runs the check.",
			simplify
				? "SIMPLIFY when product files changed, otherwise REVIEW"
				: "REVIEW",
			"implementer",
		),
		...(simplify
			? [
					row(
						"IMPLEMENT · SIMPLIFY",
						"Simplify only the task's green product changes. Preserve behavior and the locked tests.",
						undefined,
						"Changed product files assigned by Stop",
						"The full suite passes after the pass or after restoring the green CODE files.",
						"Stop reruns the suite and discards simplifier changes on failure.",
						"REVIEW",
						"simplifier",
					),
				]
			: []),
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
				? "Verify parity, record the user's cutover decision, then ship and fill Delivery."
				: "Verify the feature, ship and fill Delivery.",
			"ship",
			path("evaluation"),
			"Checks pass and Delivery records the exact commit, branch, open PR and green CI.",
			mode === "migration"
				? "Agent runs `trume approve cutover` in the user's answer turn. Stop closes the feature after delivery."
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
				? "Keep Research short. Use input digests, the backlog and outside references. Compare stack options and recommend one when the foundation is open."
				: "If there is no source code, keep Research short. Use input digests, the backlog and outside references. Compare stack options and recommend one when the foundation is open.",
		"execution-rules":
			execution === "single"
				? "The main agent owns the steps in the table. Call a separate `reviewer` for independent reviews and a separate `debugger` when diagnosis is needed. Never stop mid-task for context. Past `context.handoff` tokens, when trume says so after a finished task or step, write `trume/handoff.md`, tell the user in one line to open a new chat and say “continue”, then stop. Carry Grill answers straight into Spec."
				: `Delegate each step to its role agent in a fresh context. Keep only the plan, verdicts and handoff in the orchestrator context. Run independent plan tasks in separate workspaces, with at most ${maxParallel} active at once (\`maxParallel\`).`,
	};
	return manual.replace(/\{([\w:-]+)\}/g, (match, key: string) =>
		key.startsWith("skill:")
			? skillName(key.slice(6), install)
			: (values[key] ?? match),
	);
}

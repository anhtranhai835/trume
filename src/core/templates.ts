// Feature doc templates, bundled into trume.js. Headings and guidance
// comments are English; gates read the headings. A section counts as filled
// once it has text outside comments.

import { effectiveOverlay } from "../overlays/overlay-store.ts";
import specTemplate from "../templates/feature/03-spec.md" with {
	type: "text",
};
import { decisionsTable, layeredPlanSections } from "./plan.ts";

const specBody = specTemplate.replace(
	/^---\r?\n[\s\S]*?\r?\n---\r?\n+[\s\S]*?(?=^## )/m,
	"",
);

const taskTemplate = [
	"### T01 <short name>",
	"- REQ: REQ-1, REQ-2",
	"- Files: src/a.ts, src/a.test.ts",
	"- Depends: (leave empty if none)",
];

const edgeTemplate = [
	"- [ ] Edge REQ-1 [Input] <trigger> => <observable result>",
	"- [ ] Edge REQ-2 [State] <trigger> => <observable result>",
];

export const featureDocs = {
	research: {
		sections: ["Context", "Findings", "Options"],
		body: [
			"## Context",
			"<!-- The problem to solve, who uses it, why it is needed. -->",
			"",
			"## Findings",
			"<!-- Codebase/doc investigation: related files and functions, what can be reused (see trume/component-catalog.md), risks. Cite sources (path or link). -->",
			"",
			"## Options",
			"<!-- Candidates found in the evidence and any feasibility constraints. -->",
		],
	},
	brainstorm: {
		sections: [
			"Outcome",
			"Option A",
			"Option B",
			"Recommendation",
			"Questions for GRILL",
		],
		body: [
			"## Outcome",
			"<!-- Who needs this outcome, what success looks like and what bounds the decision. -->",
			"",
			"## Option A",
			"<!-- Approach, benefits, costs or risks, and the evidence it relies on. -->",
			"",
			"## Option B",
			"<!-- A different approach with its benefits, costs or risks, and evidence. -->",
			"",
			"## Recommendation",
			"<!-- Pick an option and explain why it fits. Name what would change the recommendation. -->",
			"",
			"## Questions for GRILL",
			"<!-- Decisions still open, a recommended answer and why. Write None. if all are settled. -->",
		],
	},
	grill: {
		sections: ["Questions and Answers", "Decisions", "Out of Scope"],
		body: [
			"## Questions and Answers",
			"<!-- Ask genuine product, UX, data and risk trade-offs in short plain-word rounds with recommendations. Record answers or None. -->",
			"",
			"## Decisions",
			"<!-- Mark agent decisions as decided by the agent. Source is user, doc, code or assumed. Cite doc and code decisions. -->",
			decisionsTable,
			"",
			"## Out of Scope",
			"<!-- What this feature will not do. -->",
		],
	},
	spec: {
		sections: [
			"Goal",
			"Requirements",
			"Out of Scope",
			"User Stories",
			"Interface Contracts",
			"Definition of Done",
			"Decisions",
			"Changelog",
		],
		body: specBody.trimEnd().split(/\r?\n/),
	},
	plan: {
		sections: layeredPlanSections,
		body: [
			"## Product Review",
			"<!-- In 3–6 lines, summarize the problem and desired behavior. Link to the spec and selected design, or to the spec's Examples. -->",
			"",
			"## Architecture",
			"### Existing Code",
			"<!-- Search before designing. List every table or side effect. Cite path:line, or none found: <search command>. Verdicts: reuse, extend, supersede, duplicate. -->",
			"",
			"| Table / side effect | Existing writer or caller (file:line) | Verdict | Note |",
			"| --- | --- | --- | --- |",
			"",
			"### Components",
			"<!-- New or changed responsibilities and external dependencies with reasons. -->",
			"",
			"### Contracts",
			"<!-- For each component interaction, give the call or event, inputs, outputs and errors. -->",
			"",
			"### Data Model",
			"<!-- Describe entity, field and relationship changes. -->",
			"",
			"### Constraints",
			"<!-- List new performance, security and compatibility constraints, or write None. -->",
			"",
			"## Program Design",
			"### Types",
			"<!-- List new or changed types in a fenced code block, or write None. -->",
			"",
			"### Signatures",
			"<!-- List public signatures in a fenced code block, or write None. -->",
			"",
			"### Call Graph",
			"<!-- Write one caller → callee edge per line, or None. for an internal-only change. -->",
			"",
			"## Test Plan",
			"<!-- Give every REQ at least one unique TC-n. Use literal expected values from the spec and assign each case to one task. -->",
			"",
			"| TC | REQ | Seam | Given / Input | Expected | Task |",
			"| --- | --- | --- | --- | --- | --- |",
			"",
			"## Tasks",
			"<!-- Split the spec into small end-to-end tasks, one section each:",
			...taskTemplate,
			"- Tests: TC-1, TC-2",
			"- Path: <entry point> → <observable result>",
			"- Interfaces: <signatures from Program Design, or None.>",
			"- [ ] Tests: TC-1, TC-2 in src/a.test.ts",
			"- [ ] Reuse: <Existing Code reference>",
			"- [ ] Contract: <contract this task must match>",
			...edgeTemplate,
			"Tick only verified items. Keep the text and give a changed or skipped item a reason.",
			"Include trume/architecture.md in Files if Components or Data Model changes. -->",
		],
	},
} as const;

export type FeatureDoc = keyof typeof featureDocs;

export function featureTemplateSource(
	doc: FeatureDoc,
	layeredPlan = true,
): string {
	if (!layeredPlan && doc === "plan")
		return [
			"## Tasks",
			"<!-- Split the spec into small tasks, one section each:",
			...taskTemplate,
			...edgeTemplate,
			"- [ ] <step to do>",
			"Every REQ in the spec must belong to at least 1 task. -->",
			"",
		].join("\n");
	if (!layeredPlan && doc === "spec")
		return (
			specBody
				.replace(/^## Problem [\s\S]*?(?=^## Requirements )/m, "")
				.trimEnd() + "\n"
		);
	return `${featureDocs[doc].body.join("\n")}\n`;
}

export function renderFeatureDoc(
	doc: FeatureDoc,
	feature: { id: string; name: string; layeredPlan?: true },
	root?: string,
): string {
	const base = featureTemplateSource(doc, feature.layeredPlan === true);
	// Overlays are based on the current template. A feature opened before layered
	// plans keeps its own plan and spec template.
	const current = base === featureTemplateSource(doc);
	const body =
		root && current
			? effectiveOverlay(root, {
					kind: "template",
					id: `feature/${doc}`,
					base,
				})
			: base;
	const header = [
		featureDocFrontmatter(doc, feature.id).trimEnd(),
		"",
		`# ${feature.id} — ${feature.name}`,
		"",
		"<!-- Write this file in English. -->",
		"",
		"",
	].join("\n");
	return `${header}${body}`;
}

export function featureDocFrontmatter(doc: FeatureDoc, id: string): string {
	return [
		"---",
		`template: feature/${doc}`,
		`feature: ${id}`,
		"---",
		"",
		"",
	].join("\n");
}

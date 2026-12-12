// Feature doc templates, bundled into trume.js. Headings and guidance
// comments are English; gates read the headings. A section counts as filled
// once it has text outside comments.

import { effectiveOverlay } from "../overlays/overlay-store.ts";
import specTemplate from "../templates/feature/03-spec.md" with {
	type: "text",
};
import { decisionsTable } from "./plan.ts";

const specBody = specTemplate.replace(
	/^---\r?\n[\s\S]*?\r?\n---\r?\n+[\s\S]*?(?=^## )/m,
	"",
);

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
		sections: ["Tasks"],
		body: [
			"## Tasks",
			"<!-- Split the spec into small tasks, one section each:",
			"### T01 <short name>",
			"- REQ: REQ-1, REQ-2",
			"- Files: src/a.ts, src/a.test.ts",
			"- Depends: (leave empty if none)",
			"- [ ] Edge REQ-1 [Input] <trigger> => <observable result>",
			"- [ ] Edge REQ-2 [State] <trigger> => <observable result>",
			"- [ ] <step to do>",
			"Every REQ in the spec must belong to at least 1 task. -->",
		],
	},
} as const;

export type FeatureDoc = keyof typeof featureDocs;

export function featureTemplateSource(doc: FeatureDoc): string {
	return `${featureDocs[doc].body.join("\n")}\n`;
}

export function renderFeatureDoc(
	doc: FeatureDoc,
	feature: { id: string; name: string },
	root?: string,
): string {
	const base = featureTemplateSource(doc);
	const body = root
		? effectiveOverlay(root, { kind: "template", id: `feature/${doc}`, base })
		: base;
	const header = [
		"---",
		`template: feature/${doc}`,
		`feature: ${feature.id}`,
		"---",
		"",
		`# ${feature.id} — ${feature.name}`,
		"",
		"<!-- Write this file in English. -->",
		"",
		"",
	].join("\n");
	return `${header}${body}`;
}

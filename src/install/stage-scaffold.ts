// The README in each stage folder and the empty input index that init and
// upgrade create when missing.
import { emptyInputIndex } from "../core/inputs.ts";
import {
	inputIndex,
	type Stage,
	stageDirectory,
	stages,
} from "../core/layout.ts";

const descriptions: Record<Stage, string> = {
	inputs:
		"Drop requirement documents, designs and references here.\nYou own the inputs. The agent maintains INDEX.md from the first digest and any refresh you request.",
	baseline:
		"Input digests, backlog.md and source-map.md live here.\nIn Inherit and Migration, the agent writes the baseline and approves it after an independent review.",
	research:
		"Cited findings and options for each feature live here.\nThe agent writes cited research using input digests, the backlog, repo history and outside references.",
	brainstorm:
		"Feature approaches, trade-offs and recommendations live here.\nThe agent compares options and brings unresolved decisions to Grill.",
	grill:
		"Decisions and answers from the feature interview live here.\nThe agent asks hard decisions in plain words and records user answers and its own decisions with sources.",
	spec: "Requirements, contracts and acceptance criteria live here.\nThe agent drafts the spec and approves it after an independent review.",
	design:
		"UI grill notes, design decisions and HTML options live here.\nThe agent prepares three previews, asks the user to choose in plain words, then records their choice.",
	plan: "Tasks, dependencies and checklists live here.\nThe agent plans after the foundation is ready and input headings are mapped. Independent tasks get separate workspaces in multi mode.",
	implement:
		"Task reviews, escalations and migration parity evidence live here.\nThe agent follows Test, Code, Refactor and independent Review. Trume records the results. The agent records parity runs where applicable.",
	evaluation:
		"Requirement coverage and feature evaluation results live here.\nTrume assembles the report. The agent records the shipped commit, branch, PR and green CI, then gives the user the same report.",
};

export const stageScaffold = [
	...(Object.keys(stages) as Stage[]).map(
		(stage) =>
			[
				`${stageDirectory(stage)}/README.md`,
				`# ${stages[stage]}\n\n${descriptions[stage]}\n`,
			] as const,
	),
	[inputIndex, emptyInputIndex] as const,
];

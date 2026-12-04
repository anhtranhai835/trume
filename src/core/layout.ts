import { posix } from "node:path";

export const workspaceDirectory = "trume";
export const stages = {
	inputs: "00-inputs",
	baseline: "00-baseline",
	research: "01-research",
	brainstorm: "01a-brainstorm",
	grill: "02-grill",
	spec: "03-specs",
	design: "04-design",
	plan: "05-plans",
	implement: "06-implementation",
	evaluation: "07-evaluation",
} as const;

export type Stage = keyof typeof stages;
export const stageDirectory = (stage: Stage) =>
	posix.join(workspaceDirectory, stages[stage]);
export const inputsDirectory = stageDirectory("inputs");
export const inputIndex = posix.join(inputsDirectory, "INDEX.md");
export const baselineSources = posix.join(
	stageDirectory("baseline"),
	"sources",
);
export const runtimeReviews = ".trume/reviews";
export const runtimeEscalation = ".trume/escalation.md";
export const runtimeState = ".trume/state.json";

export type FeatureLocation = { id: string; dir?: string };

export const stagedFeature = (id: string, name: string) => ({
	id,
	dir: posix.join(stageDirectory("implement"), name),
});

export const featureKey = (feature: FeatureLocation) =>
	feature.dir ? posix.basename(feature.dir) : feature.id;

export function stagePath(
	feature: FeatureLocation,
	stage: Exclude<Stage, "inputs" | "baseline">,
): string {
	const name = featureKey(feature);
	const separateFolder = stage === "design" || stage === "implement";
	return posix.join(
		stageDirectory(stage),
		separateFolder ? name : `${name}.md`,
	);
}

export const designDoc = "design.md";
export const designGrill = "grill-ui.md";
export const designOptionFile = (option: "A" | "B" | "C") =>
	`option-${option.toLowerCase()}.html`;
export const designFiles = [
	designDoc,
	designGrill,
	...(["A", "B", "C"] as const).map(designOptionFile),
];
export const designPath = (feature: FeatureLocation, file: string) =>
	posix.join(stagePath(feature, "design"), file);

const safeId = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "_");
const featureTaskName = (feature: FeatureLocation, taskId: string) =>
	taskId.startsWith(`${feature.id}-`)
		? taskId.slice(feature.id.length + 1)
		: "";

export function taskReview(
	feature: FeatureLocation | undefined,
	taskId: string,
	attempt: number,
): string {
	const name = feature && featureTaskName(feature, taskId);
	if (feature?.dir && name) {
		const suffix = attempt === 1 ? "" : `-${attempt}`;
		return posix.join(
			stagePath(feature, "implement"),
			`${safeId(name)}-review${suffix}.md`,
		);
	}
	return posix.join(runtimeReviews, safeId(taskId), `review-${attempt}.md`);
}

export function taskEscalation(
	feature?: FeatureLocation,
	taskId?: string,
): string {
	const name = feature && taskId && featureTaskName(feature, taskId);
	return feature?.dir && name
		? posix.join(
				stagePath(feature, "implement"),
				`${safeId(name)}-escalation.md`,
			)
		: runtimeEscalation;
}

export const parityDirectory = (feature: FeatureLocation) =>
	stagePath(feature, "implement");

export const parityDocument = (feature: FeatureLocation, unit: string) =>
	posix.join(parityDirectory(feature), `${unit}-parity-evidence.md`);

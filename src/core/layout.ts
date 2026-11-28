import { posix } from "node:path";

export const workspaceDirectory = "trume";
export const stages = {
	inputs: "00-inputs",
	baseline: "00-baseline",
	research: "01-research",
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
export const legacyFeatures = posix.join(workspaceDirectory, "features");
export const runtimeReviews = ".trume/reviews";
export const runtimeEscalation = ".trume/escalation.md";
export const runtimeState = ".trume/state.json";

export const legacyDocuments = {
	research: "01-research.md",
	grill: "02-grill.md",
	spec: "03-spec.md",
	plan: "05-plan.md",
	evaluation: "06-evaluation.md",
} as const;

export type FeatureLocation = { id: string; dir?: string };

export const stagedFeature = (id: string, name: string) => ({
	id,
	dir: posix.join(stageDirectory("implement"), name),
});

export const featureKey = (feature: FeatureLocation) =>
	feature.dir ? posix.basename(feature.dir) : feature.id;
export const isLegacyFeature = (feature: FeatureLocation) =>
	feature.dir === `${legacyFeatures}/${featureKey(feature)}`;

export function stagePath(
	feature: FeatureLocation,
	stage: Exclude<Stage, "inputs" | "baseline">,
): string {
	const legacy = isLegacyFeature(feature) ? feature.dir : undefined;
	if (legacy) {
		if (stage === "design") return posix.join(legacy, stages.design);
		if (stage === "implement") return legacy;
		return posix.join(legacy, legacyDocuments[stage]);
	}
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
	if (feature?.dir && name && !isLegacyFeature(feature)) {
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
	return feature?.dir && name && !isLegacyFeature(feature)
		? posix.join(
				stagePath(feature, "implement"),
				`${safeId(name)}-escalation.md`,
			)
		: runtimeEscalation;
}

export const parityDirectory = (feature: FeatureLocation) =>
	isLegacyFeature(feature)
		? posix.join(stagePath(feature, "implement"), "tasks")
		: stagePath(feature, "implement");

export const parityDocument = (feature: FeatureLocation, unit: string) =>
	posix.join(
		parityDirectory(feature),
		isLegacyFeature(feature)
			? `${unit}/parity-evidence.md`
			: `${unit}-parity-evidence.md`,
	);

export function migratedFeaturePath(
	feature: FeatureLocation,
	name: string,
): string {
	for (const stage of Object.keys(
		legacyDocuments,
	) as (keyof typeof legacyDocuments)[]) {
		if (name === legacyDocuments[stage]) return stagePath(feature, stage);
	}
	if (name.startsWith(`${stages.design}/`))
		return designPath(feature, name.slice(stages.design.length + 1));
	const unit = /^tasks\/(unit-[^/]+)\/parity-evidence\.md$/.exec(name)?.[1];
	if (unit) return parityDocument(feature, unit);
	const task =
		/^tasks\/(T\d+)(?:-[^/]+)?\/(review(?:-(\d+))?|escalation)\.md$/.exec(name);
	if (task?.[1]) {
		const id = `${feature.id}-${task[1]}`;
		return task[2] === "escalation"
			? taskEscalation(feature, id)
			: taskReview(feature, id, Number(task[3] ?? 1));
	}
	return posix.join(stagePath(feature, "implement"), name);
}

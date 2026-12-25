import { overlayAsset } from "../overlays/overlay-assets.ts";
import {
	approveOverlay,
	improveOverlayInstructions,
	rejectOverlayTarget,
} from "../overlays/overlay-drafts.ts";
import { baselineContext } from "./baseline.ts";
import {
	closeWork,
	startBacklogFeature,
	startFeature,
	startFix,
	unfinishedDocuments,
} from "./feature.ts";
import { approveFeature, reviseFeature } from "./feature-approval.ts";
import { featureContextLine } from "./feature-documents.ts";
import { featureStop } from "./feature-stop.ts";
import { startNextTask } from "./feature-tasks.ts";
import { initialDigestGuide, pendingInitialInputs } from "./inputs.ts";
import { readProjectConfig } from "./project.ts";
import { stuckNotes } from "./project-commands.ts";
import { dirtyRepos } from "./repos.ts";
import {
	type Feature,
	readState,
	stateFilePath,
	type UserPrompt,
} from "./state.ts";
import { taskStepLine } from "./task.ts";
import {
	approvalArgs,
	type CheckDocumentReview,
	promptNotice,
} from "./user-turn.ts";

function overlayTarget(args: readonly string[], command: string) {
	const [kind, id] = args;
	if ((kind !== "skill" && kind !== "template") || !id || args.length !== 2)
		throw new Error(`Usage: ${command} <skill|template> <id>`);
	return { kind, id } as const;
}

function commandAsset(args: readonly string[], command: string) {
	const { kind, id } = overlayTarget(args, command);
	return overlayAsset(kind, id);
}

export function pendingInitialDigestGuide(
	root: string,
	feature: Feature | undefined,
) {
	const initialFiles = feature?.initialInputFiles;
	if (
		!feature ||
		!initialFiles?.length ||
		!["research", "brainstorm", "grill"].includes(feature.phase)
	)
		return undefined;
	return pendingInitialInputs(root, initialFiles).length
		? initialDigestGuide(root, feature.id)
		: undefined;
}

// The verbs userCommand resolves.
export const workflowVerbs = [
	"feature",
	"fix",
	"next",
	"done",
	"revise",
	"improve",
	"approve",
	"reject",
];

// A paused feature resumes in the middle of the task it was paused in.
function openedFeature(
	projectRoot: string,
	feature: Feature,
	warning = "",
): string {
	const config = readProjectConfig(projectRoot);
	const { task } = readState(stateFilePath(projectRoot));
	return [
		pendingInitialDigestGuide(projectRoot, feature),
		featureContextLine(feature, config.install, projectRoot) + warning,
		taskStepLine({ task, feature }, config),
	]
		.filter(Boolean)
		.join("\n");
}

// Resolve a workflow CLI command. Refusals propagate to the CLI exit status.
export function userCommand(
	projectRoot: string,
	verbRaw: string,
	rest: readonly string[],
	sessionId = "",
	prompt?: UserPrompt,
	checkReview?: CheckDocumentReview,
): (() => string) | undefined {
	const verb = verbRaw.toLowerCase();
	const text = rest.join(" ");
	if (verb === "feature" && text)
		return () => {
			const feature = startFeature(projectRoot, text);
			const dirty = dirtyRepos(projectRoot);
			const warning = dirty.length
				? ` Warning: ${dirty.join(", ")} already have uncommitted changes; they would move to the feature's branch with its first change there. Preserve them while working on the feature.`
				: "";
			return openedFeature(projectRoot, feature, warning);
		};
	if (verb === "fix" && text)
		return () => {
			const fix = startFix(projectRoot, text);
			return `trume: opened a quick fix: ${fix.name}. Fix it directly; trume still runs the tests when you stop.`;
		};
	// One task per session is the default; the user may skip it.
	if (verb === "next" && !text)
		return () => {
			const step = featureStop(projectRoot, sessionId, true);
			if (step?.type === "continue") return step.reason;
			const task = step
				? undefined
				: startNextTask(projectRoot, sessionId, true);
			if (task) return task;
			const state = readState(stateFilePath(projectRoot));
			const config = readProjectConfig(projectRoot);
			const line = taskStepLine(state, config);
			if (line) return line;
			const feature = step ? undefined : startBacklogFeature(projectRoot);
			if (feature) return openedFeature(projectRoot, feature);
			// Nothing can start, so say what the open work needs.
			if (state.feature && state.feature.phase !== "closed")
				return [
					step && "trume: finish the current step before advancing.",
					featureContextLine(state.feature, config.install, projectRoot),
					...stuckNotes(projectRoot, state),
				]
					.filter(Boolean)
					.join("\n");
			const baseline = baselineContext(projectRoot, state);
			if (baseline) return baseline;
			const documents = unfinishedDocuments(projectRoot, state.feature?.id);
			return documents.length
				? `trume: no work is open, but trume/ has documents of unfinished features: ${documents.join(", ")}. Ask the user which one to go on with, then run trume feature <name>.`
				: "trume: no work is open. Ask the user what to build, then run trume feature <name>.";
		};
	if (verb === "done" && !text) return () => closeWork(projectRoot);
	if (verb === "revise" && rest.length < 2)
		return () => reviseFeature(projectRoot, rest[0]);
	if (verb === "improve")
		return () =>
			improveOverlayInstructions(
				projectRoot,
				commandAsset(rest, "trume improve"),
			);
	if (rest[0]?.toLowerCase() === "overlay") {
		if (verb === "approve")
			return () =>
				approveOverlay(
					projectRoot,
					commandAsset(rest.slice(1), "trume approve overlay"),
					checkReview,
				);
		if (verb === "reject")
			return () => {
				const { kind, id } = overlayTarget(
					rest.slice(1),
					"trume reject overlay",
				);
				return rejectOverlayTarget(projectRoot, kind, id);
			};
	}
	if (verb === "approve")
		return () => {
			const result = approveFeature(
				projectRoot,
				rest,
				sessionId,
				checkReview,
				prompt,
			);
			const [subject] = approvalArgs(rest);
			return subject === "design" || subject === "plan" || subject === "cutover"
				? promptNotice(projectRoot, `approve ${subject}`, result, prompt)
				: result;
		};
	return undefined;
}

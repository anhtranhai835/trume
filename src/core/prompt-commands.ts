// The user's `!trume …` lines in their own prompt. They are the user's
// voice: the agent cannot type into the user's prompt, so these lines can
// start work, approve docs and open gates. Results go back as context lines.

import { applyPromptCommands, gates, isGateCommand } from "../hooks/gates.ts";
import { overlayAsset } from "../overlays/overlay-assets.ts";
import {
	approveOverlay,
	improveOverlayInstructions,
	rejectOverlayTarget,
} from "../overlays/overlay-drafts.ts";
import {
	approveFeature,
	closeWork,
	featureContextLine,
	featureStop,
	reviseFeature,
	startBacklogFeature,
	startFeature,
	startFix,
	startNextTask,
} from "./feature.ts";
import { initialDigestGuide } from "./inputs.ts";
import { readProjectConfig } from "./project.ts";
import { dirtyRepos } from "./repos.ts";
import type { UserPrompt } from "./state.ts";
import {
	approvalArgs,
	type CheckDocumentReview,
	promptNotice,
	recordUserPrompt,
} from "./workflow-commands.ts";

const help = "Describe what you want to do in plain words";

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

function run(action: () => string): string {
	try {
		return action();
	} catch (error) {
		return `trume: ${error instanceof Error ? error.message : String(error)}`;
	}
}

export function applyUserCommands(
	projectRoot: string,
	prompt: string,
	sessionId = "",
): string[] {
	const lines: string[] = [];
	const promptRecord = sessionId
		? recordUserPrompt(projectRoot, sessionId, prompt)
		: undefined;
	// A command quoted inside a fenced code block is text, not a command.
	let fence: string | undefined;
	for (const raw of prompt.split(/\r?\n/)) {
		const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
		if (
			marker &&
			(!fence || (marker[0] === fence[0] && marker.length >= fence.length))
		) {
			fence = fence ? undefined : marker;
			continue;
		}
		if (fence || !/^\s*!trume\b/i.test(raw)) continue;
		if (isGateCommand(raw)) {
			lines.push(...applyPromptCommands(projectRoot, raw));
			continue;
		}
		const [, verb = "", ...rest] = raw.trim().split(/\s+/);
		const action = userCommand(
			projectRoot,
			verb,
			rest,
			sessionId,
			promptRecord,
		);
		lines.push(
			action
				? run(action)
				: `trume: unknown command "${raw.trim()}". ${help}. Gates: ${gates.join(", ")}.`,
		);
	}
	return lines;
}

// One `!trume <verb> …` command as an action that throws when trume refuses
// it; undefined = no such command. The CLI turns a throw into a non-zero exit.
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
			const config = readProjectConfig(projectRoot);
			const digest = feature.initialInputFiles?.length
				? initialDigestGuide()
				: undefined;
			return [
				digest,
				featureContextLine(feature, config.install, projectRoot) + warning,
			]
				.filter(Boolean)
				.join("\n");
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
			if (step)
				return step.type === "continue"
					? step.reason
					: "trume: finish the current step before advancing. Run trume status for context.";
			const task = startNextTask(projectRoot, sessionId, true);
			if (task) return task;
			const feature = startBacklogFeature(projectRoot);
			return feature
				? [
						feature.initialInputFiles?.length
							? initialDigestGuide()
							: undefined,
						featureContextLine(
							feature,
							readProjectConfig(projectRoot).install,
							projectRoot,
						),
					]
						.filter(Boolean)
						.join("\n")
				: "trume: no task is ready to start. Run trume status for the next action.";
		};
	if (verb === "done" && !text) return () => closeWork(projectRoot);
	if (verb === "revise" && !text) return () => reviseFeature(projectRoot);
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
			const result = approveFeature(projectRoot, rest, sessionId, checkReview);
			const [subject] = approvalArgs(rest);
			return subject === "design" || subject === "cutover"
				? promptNotice(projectRoot, `approve ${subject}`, result, prompt)
				: result;
		};
	return undefined;
}

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { baselineEvidence, baselineFile } from "./baseline.ts";
import { stagePath } from "./layout.ts";
import { overlayAsset } from "./overlay-assets.ts";
import { pendingOverlayReviews } from "./overlay-drafts.ts";
import { overlayKey } from "./overlay-store.ts";
import { readProjectConfig } from "./project.ts";
import { appendLog, ensureRuntimeDir } from "./raw-log.ts";
import {
	type RuntimeState,
	readState,
	stateFilePath,
	type UserPrompt,
	updateState,
} from "./state.ts";

export const needsUserAnswer =
	"this needs the user's answer; ask them in plain words and run it in the turn where they answer";

export function recordUserPrompt(
	root: string,
	sessionId: string,
	text: string,
): UserPrompt {
	const prompt = {
		sessionId,
		at: new Date().toISOString(),
		text: text.trim().slice(0, 300),
	};
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		state.userPrompts = { ...state.userPrompts, [sessionId]: prompt };
		delete state.promptCommands?.[sessionId];
		if (state.inputDigestSession === sessionId) delete state.inputDigestSession;
	});
	return prompt;
}

export function endUserTurn(root: string, sessionId: string): void {
	const path = stateFilePath(root);
	if (!Object.hasOwn(readState(path).userPrompts ?? {}, sessionId)) return;
	updateState(path, (state) => {
		delete state.userPrompts?.[sessionId];
		delete state.promptCommands?.[sessionId];
		if (state.inputDigestSession === sessionId) delete state.inputDigestSession;
	});
}

// A completed host tool answer supplies user context for this turn.
export function recordQuestionAnswer(
	root: string,
	sessionId: string,
	output: unknown,
): void {
	if (!sessionId) return;
	if (typeof output === "string") {
		try {
			output = JSON.parse(output);
		} catch {
			return;
		}
	}
	const answers = (output as { answers?: unknown } | null)?.answers;
	if (!answers || typeof answers !== "object" || Array.isArray(answers)) return;
	const text = Object.values(answers)
		.flatMap((answer: unknown): unknown[] => {
			if (typeof answer === "string") return [answer];
			const selected = (answer as { answers?: unknown } | null)?.answers;
			return Array.isArray(selected) ? selected : [];
		})
		.filter((answer): answer is string => typeof answer === "string")
		.map((answer) => answer.trim())
		.filter(Boolean)
		.join("\n");
	if (text) recordUserPrompt(root, sessionId, text);
}

const commandKey = (args: readonly string[]) => JSON.stringify(args);

export function allowPromptCommands(
	root: string,
	sessionId: string,
	commands: string[][],
): void {
	updateState(stateFilePath(root), (state) => {
		if (!Object.hasOwn(state.userPrompts ?? {}, sessionId)) return;
		// Parallel tool calls each add theirs; each command is taken once.
		state.promptCommands = {
			...state.promptCommands,
			[sessionId]: [
				...(state.promptCommands?.[sessionId] ?? []),
				...commands.map(commandKey),
			],
		};
	});
}

// Shell processes do not get a host session ID. Match the argv authorized by
// PreToolUse and refuse to attribute it if two live sessions authorized it.
export function takeCommandPrompt(
	root: string,
	args: readonly string[],
): UserPrompt | undefined {
	const key = commandKey(args);
	const path = stateFilePath(root);
	if (
		!Object.values(readState(path).promptCommands ?? {}).some((commands) =>
			commands.includes(key),
		)
	)
		return undefined;
	return updateState(path, (state) => {
		const sessions = Object.entries(state.promptCommands ?? {}).filter(
			([session, commands]) =>
				Object.hasOwn(state.userPrompts ?? {}, session) &&
				commands.includes(key),
		);
		if (sessions.length > 1)
			throw new Error(
				"Multiple sessions authorized this command. Retry once their other turn ends.",
			);
		const match = sessions[0];
		if (!match) return undefined;
		const [session, commands] = match;
		commands.splice(commands.indexOf(key), 1);
		return state.userPrompts?.[session];
	});
}

export function promptNotice(
	root: string,
	action: string,
	result: string,
	prompt?: UserPrompt,
): string {
	if (!prompt) return result;
	appendLog(root, "audit.jsonl", {
		ts: new Date().toISOString(),
		action: "prompt-command",
		command: action,
		prompt,
		result,
	});
	return `${result.trimEnd()} (user's message: ${JSON.stringify(prompt.text)})`;
}

export function documentReviewVersions(
	root: string,
	state: RuntimeState,
): Record<string, string> {
	const versions = pendingOverlayReviews(root);
	const feature = state.feature;
	if (feature?.phase === "spec")
		versions[stagePath(feature, "spec")] = specReviewVersion(root, feature);
	if (!feature || feature.phase === "closed") {
		const mode = readProjectConfig(root).mode;
		if (mode === "inherit" || mode === "migration") {
			const proof = baselineEvidence(root, mode);
			if (!proof.problems.length) versions[baselineFile] = proof.version;
		}
	}
	return versions;
}

export function specReviewVersion(
	root: string,
	feature: NonNullable<RuntimeState["feature"]>,
	content?: string,
): string {
	const hash = createHash("sha256");
	for (const doc of ["spec", "research", "grill"] as const) {
		try {
			hash.update(
				JSON.stringify(
					doc === "spec" && content !== undefined
						? content
						: readFileSync(join(root, stagePath(feature, doc)), "utf8"),
				),
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			hash.update("null");
		}
	}
	return hash.digest("hex");
}

export type CheckDocumentReview = (target: string, version: string) => void;

export function approvalArgs(args: readonly string[]) {
	const [first = "", ...rest] = args;
	const [subject = "", ...details] = /^F\d+$/i.test(first) ? rest : args;
	return [subject.toLowerCase(), ...details];
}

export function approvalTarget(
	args: readonly string[],
	state: RuntimeState,
): string | undefined {
	const [subject, kind, id] = approvalArgs(args);
	switch (subject) {
		case "baseline":
			return baselineFile;
		case "spec":
			return state.feature && stagePath(state.feature, "spec");
		case "overlay":
			if ((kind === "skill" || kind === "template") && id) {
				// An unknown asset is the CLI's usage error, not a hook crash.
				try {
					return `trume/overlay-drafts/${overlayKey(overlayAsset(kind, id))}.md`;
				} catch {
					return undefined;
				}
			}
	}
}

export function hasDocumentReview(
	root: string,
	state: RuntimeState,
	target: string,
): boolean {
	const version = state.documentReviews?.[target];
	return (
		version !== undefined &&
		documentReviewVersions(root, state)[target] === version
	);
}

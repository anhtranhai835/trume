import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pendingOverlayReviews } from "../overlays/overlay-drafts.ts";
import {
	baselineApproved,
	baselineEvidence,
	baselineFile,
} from "./baseline.ts";
import { sha256 } from "./hash.ts";
import { stagePath } from "./layout.ts";
import { readProjectConfig } from "./project.ts";
import { appendLog, ensureRuntimeDir } from "./raw-log.ts";
import {
	type Feature,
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
): UserPrompt | undefined {
	if (!sessionId.trim()) return undefined;
	const original = text.trim().slice(0, 300);
	const prompt = {
		sessionId,
		at: new Date().toISOString(),
		text: original,
		prompt: original,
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
	if (!sessionId.trim()) return;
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
	if (!text) return;
	const answer = text.slice(0, 300);
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		const previous = Object.hasOwn(state.userPrompts ?? {}, sessionId)
			? state.userPrompts?.[sessionId]
			: undefined;
		const original = previous?.prompt ?? previous?.text.slice(0, 300) ?? "";
		state.userPrompts = {
			...state.userPrompts,
			[sessionId]: {
				sessionId,
				at: previous?.at ?? new Date().toISOString(),
				text: original ? `${original}\n${answer}` : answer,
				prompt: original,
			},
		};
	});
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

export const ambiguousCommandPrompt = "TRUME_AMBIGUOUS_COMMAND_PROMPT";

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
			throw Object.assign(
				new Error(
					"Multiple sessions authorized this command. Retry once their other turn ends.",
				),
				{ code: ambiguousCommandPrompt },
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

const specReviewPhases = new Set<Feature["phase"]>([
	"spec",
	"design",
	"plan",
	"implement",
	"evaluate",
]);

export function documentReviewVersions(
	root: string,
	state: RuntimeState,
): Record<string, string> {
	const versions = pendingOverlayReviews(root);
	const feature = state.feature;
	// A spec edited after its approval is reviewed and approved again from any
	// phase until the feature closes.
	if (feature?.route === "feature" && specReviewPhases.has(feature.phase)) {
		const target = stagePath(feature, "spec");
		const spec = readReviewDoc(join(root, target));
		if (!specVersionApproved(root, feature, spec))
			versions[target] = specReviewVersion(root, feature, spec);
	}
	const mode = readProjectConfig(root).mode;
	if (mode === "inherit" || mode === "migration") {
		const proof = baselineEvidence(root, mode);
		if (
			!proof.problems.length &&
			!baselineApproved(proof, state.baselineApproval)
		)
			versions[baselineFile] = proof.version;
	}
	return versions;
}

function readReviewDoc(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

const reviewDocs = ["spec", "research", "grill", "brainstorm"] as const;

// Git can check out the same documents with different line endings. Keep
// saved approval hashes byte-for-byte compatible within each checkout.
export function sameSpecDocuments(
	root: string,
	feature: Feature,
	parent: string,
	owner: Feature,
) {
	return reviewDocs.every((doc) => {
		const local = readReviewDoc(join(root, stagePath(feature, doc)));
		const main = readReviewDoc(join(parent, stagePath(owner, doc)));
		return local?.replaceAll("\r\n", "\n") === main?.replaceAll("\r\n", "\n");
	});
}

export function specReviewVersion(
	root: string,
	feature: NonNullable<RuntimeState["feature"]>,
	content?: string,
): string {
	const hash = createHash("sha256");
	for (const doc of reviewDocs) {
		const text =
			doc === "spec" && content !== undefined
				? content
				: readReviewDoc(join(root, stagePath(feature, doc)));
		// Preserve existing review versions when the feature predates Brainstorm.
		if (text !== undefined || doc !== "brainstorm")
			hash.update(JSON.stringify(text ?? null));
	}
	return hash.digest("hex");
}

export function supportingDocsVersion(root: string, feature: Feature) {
	// Design can update the approved spec text separately from its supporting docs.
	return specReviewVersion(root, feature, "");
}

export function specVersionApproved(
	root: string,
	feature: Feature,
	spec: string | undefined,
): boolean {
	const approval = feature.approvals;
	if (spec === undefined || sha256(spec) !== approval?.spec) return false;
	if (approval.specSupport !== undefined)
		return approval.specSupport === supportingDocsVersion(root, feature);
	// Early releases recorded only the approved spec hash.
	return (
		approval.specReview === undefined ||
		approval.specReview === specReviewVersion(root, feature, spec)
	);
}

export type CheckDocumentReview = (target: string, version: string) => void;

export function approvalArgs(args: readonly string[]) {
	const [first = "", ...rest] = args;
	const [subject = "", ...details] = /^F\d+$/i.test(first) ? rest : args;
	return [subject.toLowerCase(), ...details];
}

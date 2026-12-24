import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pendingOverlayReviews } from "../overlays/overlay-drafts.ts";
import {
	baselineApproved,
	baselineEvidence,
	baselineFile,
} from "./baseline.ts";
import { matchesHash } from "./hash.ts";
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
	withNewest,
} from "./state.ts";

export const needsUserAnswer =
	"this needs the user's answer; ask them in plain words and run it in the turn where they answer";

const confirms = new Set(
	"y yes yep yeah yup ok okay oke sure go do agreed approve approved có co ừ uh uk vâng dạ được đồng duyệt chốt merge 👍".split(
		" ",
	),
);
const confirmFillers = new Set(
	"ý luôn đi nhé nhe nha ạ rồi ngay em bạn cả hai please it now ahead and both all squash pr prs the this them recommended khuyến nghị".split(
		" ",
	),
);
const numbers = (text: string): string[] => text.match(/\d+/g) ?? [];

// trume asks before each merge, so a yes is a short reply made only of these
// words. Any other reply merges nothing, and the agent has to ask again.
function confirmsMerge(reply: string, pending: readonly string[]): boolean {
	const words =
		reply
			.normalize("NFC")
			.toLowerCase()
			.replace(/(?<!\p{L})(?:giúp|hộ|cho)\s+(?:tôi|mình|anh|em)(?!\p{L})/gu, "")
			.match(/[\p{L}\p{N}?👍]+/gu) ?? [];
	return (
		words.some((word) => confirms.has(word)) &&
		words.every(
			(word) =>
				confirms.has(word) ||
				confirmFillers.has(word) ||
				(pending.length > 1 && word === String(pending.length)) ||
				pending.some((target) => numbers(target).at(-1) === word),
		)
	);
}

// Questions about how to merge or what comes after it, not about whether to:
// "Which merge method?", "Delete the branch after the merge?". When a question
// names a PR, only its first word tells: "Merge PR 42 after CI passes?".
const asksHow =
	/^\W*(?:which|how|what|delete|remove|cách|xo[áa]|xóa)(?!\p{L})/iu;
const asksAside =
	/(?<!\p{L})(?:which|how|what|delete|remove|branch|method|strategy|after|cách|kiểu|nhánh|sau khi|xo[áa]|xóa)(?!\p{L})/iu;

// The pull requests that a text names. Repos can share a number, and then the
// text has to name the repo too.
function namedMerges(text: string, targets: readonly string[]): string[] {
	const named = new Set(numbers(text));
	return targets.filter((target) => {
		const [number = "", repo] = target.split(" ").reverse();
		return (
			named.has(number) &&
			(targets.filter((other) => other.split(" ").at(-1) === number).length ===
				1 ||
				(repo !== undefined && text.toLowerCase().includes(repo)))
		);
	});
}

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
	// A number that is no waiting PR counts them: "merge both 2".
	const chosen = (pending: string[]) =>
		pending.some((target) =>
			numbers(text).includes(target.split(" ").at(-1) ?? ""),
		)
			? namedMerges(text, pending)
			: pending;
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		const pending = state.pendingMerges?.[sessionId];
		delete state.pendingMerges?.[sessionId];
		state.userPrompts = {
			...state.userPrompts,
			[sessionId]: {
				...prompt,
				...(pending &&
					confirmsMerge(text, pending) && { merge: chosen(pending) }),
			},
		};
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
	input?: unknown,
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
	// Claude keys an answer by its question, Codex by the question's ID.
	const asked = (input as { questions?: unknown } | null | undefined)
		?.questions;
	const questions = new Map<unknown, unknown>(
		(Array.isArray(asked) ? asked : []).map((item) => [
			item?.id,
			item?.question,
		]),
	);
	const replies = Object.entries(answers).flatMap(([key, answer]) => {
		const question = String(questions.get(key) ?? key);
		const selected: unknown =
			typeof answer === "string"
				? [answer]
				: (answer as { answers?: unknown } | null)?.answers;
		const reply = (Array.isArray(selected) ? selected : [])
			.filter((item): item is string => typeof item === "string")
			.map((item) => item.trim())
			.filter(Boolean)
			.join("\n");
		return reply ? [{ question, reply }] : [];
	});
	const text = replies.map(({ reply }) => reply).join("\n");
	if (!text) return;
	const answer = text.slice(0, 300);
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		const previous = Object.hasOwn(state.userPrompts ?? {}, sessionId)
			? state.userPrompts?.[sessionId]
			: undefined;
		const original = previous?.prompt ?? previous?.text.slice(0, 300) ?? "";
		const answeredAt = new Date().toISOString();
		let pending = state.pendingMerges?.[sessionId] ?? [];
		let merge = previous?.merge ?? [];
		for (const { question, reply } of replies) {
			if (!/merge/i.test(question)) continue;
			const about = namedMerges(question, [...new Set([...pending, ...merge])]);
			if ((about.length ? asksHow : asksAside).test(question)) continue;
			if (confirmsMerge(reply, about)) {
				const granted = pending.filter((target) => about.includes(target));
				merge = [...merge, ...granted];
				pending = pending.filter((target) => !granted.includes(target));
				continue;
			}
			// A no also takes back an earlier yes. One that names no PR is about all
			// of them.
			const refused = (target: string) =>
				!about.length || about.includes(target);
			merge = merge.filter((target) => !refused(target));
			pending = pending.filter((target) => !refused(target));
		}
		if (state.pendingMerges)
			state.pendingMerges = { ...state.pendingMerges, [sessionId]: pending };
		state.userPrompts = {
			...state.userPrompts,
			[sessionId]: {
				sessionId,
				at: previous?.at ?? answeredAt,
				answeredAt,
				text: original ? `${original}\n${answer}` : answer,
				prompt: original,
				...(merge.length > 0 && { merge }),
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
		state.sessions = withNewest(state.sessions, sessionId, {
			...state.sessions?.[sessionId],
			commandsAllowedAt: Date.now(),
		});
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
		// An interrupted turn can leave a command it never ran.
		const cutoff = Date.now() - 300_000;
		const live =
			sessions.length > 1
				? sessions.filter(
						([session]) =>
							(state.sessions?.[session]?.commandsAllowedAt ?? 0) > cutoff,
					)
				: sessions;
		if (sessions.length > 1 && live.length !== 1)
			throw Object.assign(
				new Error(
					"Multiple sessions authorized this command. Retry once their other turn ends.",
				),
				{ code: ambiguousCommandPrompt },
			);
		const match = live[0];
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
	lineEnding?: string,
): string {
	const hash = createHash("sha256");
	for (const doc of reviewDocs) {
		const saved =
			doc === "spec" && content !== undefined
				? content
				: readReviewDoc(join(root, stagePath(feature, doc)));
		const text =
			lineEnding === undefined ? saved : saved?.replace(/\r?\n/g, lineEnding);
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
	if (
		spec === undefined ||
		!approval?.spec ||
		!matchesHash(spec, approval.spec)
	)
		return false;
	const supported = approval.specSupport !== undefined;
	const version = supported ? approval.specSupport : approval.specReview;
	// Early releases recorded only the approved spec hash. A checkout can
	// rewrite the line endings of every document.
	return (
		version === undefined ||
		[undefined, "\n", "\r\n"].some(
			(lineEnding) =>
				version ===
				specReviewVersion(root, feature, supported ? "" : spec, lineEnding),
		)
	);
}

export type CheckDocumentReview = (target: string, version: string) => void;

export function approvalArgs(args: readonly string[]) {
	const [first = "", ...rest] = args;
	const [subject = "", ...details] = /^F\d+$/i.test(first) ? rest : args;
	return [subject.toLowerCase(), ...details];
}

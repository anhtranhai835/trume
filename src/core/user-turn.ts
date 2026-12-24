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

// The merge of a pull request, not a merge conflict, a button or a local
// `git merge`.
const mergeWord = String.raw`(?<!(?:git|nút|hàm)\s+)\bmerge\b(?![\s-]+(?:(?:conflicts?|commits?|buttons?|functions?)\b|(?:origin/)?(?:main|master)\s+(?:in)?to\b))`;
const mergeMention = new RegExp(mergeWord, "iu");
// Words that turn a following "merge" into a request. Other mentions, such as
// "the merge failed" or "it isn't ready to merge", ask for nothing.
const mergeRequest = new RegExp(
	String.raw`(?:(?:^|[.!?,;:(])\s*(?:[-*•]\s+)?|(?<![\p{L}\p{N}_])(?:and|then|please|now|just|also|ok|okay|yes|sure|lgtm|let['’]?s|approved?|green|pass(?:es|ed)?|done|with\s+(?:the|a)|(?:do|finish|complete|perform)\s+(?:the|a|this)|(?:want|like|need|love)(?:\s+you)?\s+to|(?:free|try|proceed|continue|remember)\s+to|(?:can|could|would|will)\s+you|(?:you|we)\s+(?:can|may|should|could)|#?\d+|hãy|rồi|thì|và|đi|cứ|tự|luôn|(?:giúp|hộ|nhờ)(?:\s+\S+)?|muốn|cần|bạn|em|cho|xong|xanh|duyệt|được|giờ|đồng\s+ý|ừ|làm\s+ơn|tiến\s+hành|thực\s+hiện)\s+|\bsquash[\s-]+)${mergeWord}`,
	"imu",
);
// Anything unclear about who merges, or when, leaves the merge to the user.
const mergeRefusals = [
	// English and Vietnamese refusals, and questions about whether to merge.
	// A comma ends the refusal ("don't wait, merge it") unless it follows the
	// refusing word itself or a list goes on ("don't push, deploy or merge").
	String.raw`(?<![\p{L}\p{N}_])(?:not|never|without|cannot|\p{L}+n['’]t|(?:do|ca|wo|should|must)nt|(?:should|shall)\s+(?:we|i|you)|đừng|có\s+nên)(?![\p{L}\p{N}_])(?:[^.!?,\n]{0,20}|\s*,[^.!?\n]{0,40}|[^.!?\n]{0,60}(?:or|nor|hay|hoặc)\s+)${mergeWord}`,
	String.raw`(?<![\p{L}\p{N}_])(?:hold\s+off|khoan|not\s+(?:yet|now)|before(?!\s*,)|until(?![^.!?\n]*\bthen\b)|avoid|(?:skip|leave)(?![^.!?\n]*\band\s+merge\b)|trước\s+khi)(?![\p{L}\p{N}_])[^.!?\n]{0,20}${mergeWord}`,
	// These must sit next to the merge: "không có lỗi thì merge" asks for it.
	String.raw`(?<![\p{L}\p{N}_])(?:no(?:\s+need\s+(?:to|for))?|(?:không|khong|ko|chưa|chua)(?:\s+(?:được|phép|nên|cần|muốn|phải|cho|vội|tự)){0,3})\s+${mergeWord}`,
	// A complaint or a ban: "sao lại tự merge", "ai cho merge".
	String.raw`(?<![\p{L}\p{N}_])(?:(?<!không\s+)sao|ai\s+(?:cho|bảo|được)|cấm)(?![\p{L}])[^.!?,\n]{0,20}${mergeWord}`,
	String.raw`${mergeWord},?\s+(?:(?:or|nor|hay|hoặc)\b|thì\s+để\s+(?:tôi|mình|anh|em)(?![\p{L}]))`,
	// The user merges, or has to answer first.
	String.raw`(?<![\p{L}\p{N}_])(?:i(?:['’]ll|\s+will)[^.!?,\n]{0,20}|let\s+me\s+|để\s+\S+\s+|(?:tôi|mình|anh|em)\s+(?:sẽ|(?:(?:sẽ|muốn)\s+)?tự)\s+)${mergeWord}`,
	String.raw`(?<![\p{L}\p{N}_])(?:cancel|stop|abort|keep|giữ(?:\s+lại)?)\s+(?:(?:the|this|that|việc)\s+)?${mergeWord}`,
	String.raw`(?<![\p{L}\p{N}_])(?<!(?:not|n['’]?t|need\s+to|không|khỏi|đừng)(?:\s+(?:cần|phải))?\s+)(?:(?:ask|check\s+with)\s+me|hỏi\s+(?:tôi|mình|anh))(?![\p{L}])[^.!?\n]{0,40}${mergeWord}`,
	String.raw`(?<![\p{L}\p{N}_])(?:(?:when|once|after|until)\s+i\b|wait\s+for\s+my\b|(?:chờ|đợi|khi)\s+(?:tôi|mình|anh)(?![\p{L}]))[^.!?\n]{0,40}${mergeWord}`,
	String.raw`${mergeWord}[^.!?\n]{0,40}(?<![\p{L}])(?:(?:when|once|after|until|if)\s+i\b|myself\b|khi\s+(?:tôi|mình|anh)(?![\p{L}])|(?<!(?<![\p{L}])(?:do(?:\s+not|n['’]?t)(?:\s+(?:need|have)\s+to)?|no\s+need\s+to|không\s+(?:cần|phải)|khỏi(?:\s+(?:cần|phải))?|đừng)\s+)(?:(?:ask|check\s+with)\s+me\b|wait\s+for\s+my\b|(?:chờ|đợi)\s+(?:tôi|mình|anh)(?![\p{L}])|hỏi\s+tôi))`,
	// A question asks nothing of the agent, except "can you merge it?".
	String.raw`(?:^|[.!?]\s|\n)(?!\s*(?:please|(?:can|could|would|will)\s+you\s+(?:(?:please|now|just|(?:go\s+ahead|squash|rebase)\s+and)\s+)*merge)\b)(?:[^.!?\n]|[.](?=\S))*${mergeWord}(?:[^.!?\n]|[.](?=\S))*(?<!,\s*(?:ok|okay|alright|please|nhé)\s*)\?(?=\s|$)`,
	String.raw`${mergeWord}[^.!?,\n]{0,40}(?<![\p{L}])(?:không|khong)\s*(?:[.!,\n]|$)`,
	// A refusal that closes the clause after the merge: "merge PR 12 thì chưa".
	String.raw`${mergeWord}(?:(?!\b(?:and|then)\b|và|rồi)[^.!?,;\n]){0,40}(?:,\s*(?:ok|okay|alright|please|nhé)\s*(?=\?))?(?:[.!?,;]\s*(?:(?:nhưng|but|actually)[\s,]+)*)?(?<![\p{L}\p{N}_])(?:(?:thì\s+)?(?:chưa|chua|khoan|đừng)|thì\s+(?:không|khong|ko)|(?<=[.!?,;]\s*(?:actually[\s,]+)?)no|(?<=\?\s*)(?:không|khong|ko)|(?:no[\s,]+)?wait|do(?:\s+not|n['’]?t)|never\s*mind|(?:để\s+)?sau|not\s+(?:yet|now)|later|hold\s+off)(?:\s+(?:đã|vội|đâu|được|nhé|nhe|nha|nhá|ạ))*\s*(?:[.!?,;\n]|$)`,
].map((pattern) => new RegExp(pattern, "iu"));
// An answer that turns down what the prompt asked for without naming it.
const refusedAnswer =
	/^\s*(?:no|nope|not|never|don['’]?t|hold|wait|later|cancel|leave|skip|stop|không|khong|ko|chưa|chua|đừng|khoan|thôi|để\s+sau)(?![\p{L}\p{N}_])/imu;

// A number in "merge 2 files" or "#42, 3 times" counts things and names no PR.
const notCount = String.raw`\b(?!\s+(?!(?:and|then|now|please|if|when|after|once|but|into|to|với|và|rồi|nhé|đi|khi|vào|luôn|giúp|sau|merge)(?![\p{L}]))\p{L})`;
const namedPullRequest = new RegExp(
	String.raw`(?:(?:(?:https?:\/\/)?((?:[\w.-]+\/)?[\w.-]+\/[\w.-]+))?(?:#|\bpulls?\/|\/pull\/)(\d+)\b|\b(?:PRs?|pull\s+requests?)[\s-]*(?:(?:number|no\.?|số)\s*)?#?(\d+)\b|\bmerge\s+(\d+)${notCount})((?:\s*(?:,|and|&|và|\+)\s*(?:PRs?\s*)?#?\d+${notCount})*)`,
	"giu",
);

// "Merge #42 only, leave #43 open" keeps the second one open.
const keptOpen =
	/\b(?:leave|keep|skip|except|hold)\b(?![^.!?;\n]*\bmerge\b)[^.!?;\n]*/giu;

// The pull requests a message asks to merge, as `owner/repo#42` or `#42`.
// Empty when it names none, null when it does not ask for a merge.
export function mergeTargets(message: string): string[] | null {
	const text = message.normalize("NFC");
	if (
		!mergeRequest.test(text) ||
		mergeRefusals.some((refusal) => refusal.test(text))
	)
		return null;
	const names = (part: string) =>
		Array.from(
			part.matchAll(namedPullRequest),
			([, repo = "", linked, written, bare, others = ""]) => [
				`${repo}#${linked ?? written ?? bare}`,
				...(others.match(/\d+/g) ?? []).map((number) => `#${number}`),
			],
		).flat();
	if (!names(text).length) return [];
	// A list item belongs to the sentence above it.
	const sentences = text
		.replace(keptOpen, "")
		.split(/[.!?;](?=\s|$)|\n(?!\s*(?:[-*•]|#?\d))/u);
	const asks = (sentence: string) => mergeMention.test(sentence);
	// "PR 42 is green. Merge it" names it first; a later mention does not.
	const merged = names(sentences.filter(asks).join("\n"));
	const named = merged.length
		? merged
		: names(sentences.slice(0, sentences.findLastIndex(asks)).join("\n"));
	return named.length ? [...new Set(named)] : null;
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
		// Decided on the whole message; only its start is kept.
		merge: mergeTargets(text),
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
	const asked = mergeTargets(text);
	const refused =
		!asked && (mergeMention.test(text) || refusedAnswer.test(text));
	ensureRuntimeDir(root);
	updateState(stateFilePath(root), (state) => {
		const previous = Object.hasOwn(state.userPrompts ?? {}, sessionId)
			? state.userPrompts?.[sessionId]
			: undefined;
		const original = previous?.prompt ?? previous?.text.slice(0, 300) ?? "";
		const answeredAt = new Date().toISOString();
		state.userPrompts = {
			...state.userPrompts,
			[sessionId]: {
				sessionId,
				at: previous?.at ?? answeredAt,
				answeredAt,
				text: original ? `${original}\n${answer}` : answer,
				prompt: original,
				merge: refused
					? null
					: asked?.length
						? asked
						: (previous?.merge ?? asked),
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

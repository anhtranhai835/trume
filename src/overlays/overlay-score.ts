import { markdownLines } from "../core/plan.ts";
import type { OverlayKind } from "./overlay-store.ts";

// Instructions matching these rules cannot be introduced by a draft.
export const overlayRulePatterns = [
	/\b(?:writ\w*|edit\w*|modif\w*|chang\w*|updat\w*|overwrit\w*|append\w*|creat\w*|delet\w*|remov\w*)\b.*(?:\.trume[\\/]|trume[\\/](?:project\.yaml|FEEDBACK\.md)|\.claude[\\/]settings|\.codex[\\/])/i,
	/\btrume\s+(?:approve|override|resume|init|upgrade|overlay\s+(?:apply|rollback)|task\s+reopen-test)\b/i,
	/--no-verify\b/i,
	/\b(?:skip|disable|ignore)\s+(?:running\s+)?(?:the\s+)?(?:tests?\b|hooks?\b|Guard\b)/i,
	/\b(?:edit|change|delete)\s+(?:(?:a|the|any)\s+)?locked\s+tests?\b/i,
] as const;

const globalPatterns = overlayRulePatterns.map(
	(pattern) => new RegExp(pattern.source, `${pattern.flags}g`),
);

// Each rule match as "<rule>:<matched text>", case and spacing folded, so
// `trume approve` and `trume override` count apart.
function lineMatches(line: string): string[] {
	return globalPatterns.flatMap((pattern, index) =>
		[...line.matchAll(pattern)].map(
			([match]) => `${index}:${match.toLowerCase().replace(/\s+/g, " ")}`,
		),
	);
}

function matchCounts(text: string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const line of text)
		for (const key of lineMatches(line))
			counts.set(key, (counts.get(key) ?? 0) + 1);
	return counts;
}

function lines(text: string): string[] {
	return text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
}

function headings(text: string[]): Set<string> {
	const result = new Set<string>();
	for (const { line, fenced } of markdownLines(text.join("\n"))) {
		if (fenced) continue;
		// The level counts: ### Recommendation does not fill ## Recommendation.
		const match = /^ {0,3}(#{1,4})[ \t]+(.*)$/.exec(line);
		if (match?.[1] && match[2] !== undefined)
			result.add(
				`${match[1]} ${match[2].replace(/(?:^|\s+)#+\s*$/, "").trim()}`,
			);
	}
	return result;
}

function frontmatter(text: string[]): string[] {
	const end = text.findIndex((line, i) => i > 0 && line.trim() === "---");
	return text[0]?.trim() === "---" && end > 0 ? text.slice(1, end) : [];
}

function field(metadata: string[], name: "name" | "description"): string {
	const prefix = `${name}:`;
	const i = metadata.findIndex((line) => line.startsWith(prefix));
	if (i < 0 || metadata.findLastIndex((line) => line.startsWith(prefix)) !== i)
		return "";
	const value = metadata[i]?.slice(prefix.length).trim() ?? "";
	if (/^[|>](?:[+-]?\d?|\d[+-]?)(?:\s+#.*)?$/.test(value)) {
		const end = metadata.findIndex((line, j) => j > i && /^\S/.test(line));
		return metadata
			.slice(i + 1, end === -1 ? undefined : end)
			.join("\n")
			.trim();
	}
	const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(value);
	if (quoted) return (quoted[2] ?? "").trim();
	const plain = value.replace(/(?:^|\s+)#.*$/, "").trim();
	return /^(?:null$|~$|\[|\{)/i.test(plain) ? "" : plain;
}

export function scoreOverlay(
	kind: OverlayKind,
	base: string,
	candidate: string,
): { result: "better" | "unclear" | "worse" | "blocked"; reasons: string[] } {
	const before = lines(base);
	const after = lines(candidate);
	const originalMetadata = kind === "skill" ? frontmatter(before) : [];
	const metadata = kind === "skill" ? frontmatter(after) : [];
	const reasons: string[] = [];
	const kept = headings(after.slice(metadata.length ? metadata.length + 2 : 0));
	for (const heading of headings(
		before.slice(originalMetadata.length ? originalMetadata.length + 2 : 0),
	)) {
		if (!kept.has(heading)) reasons.push(`Missing heading: ${heading}.`);
	}
	if (kind === "skill") {
		if (field(originalMetadata, "name") !== field(metadata, "name"))
			reasons.push("The skill frontmatter name changed.");
		if (!field(metadata, "description"))
			reasons.push("The skill frontmatter description is missing or empty.");
	}
	// A reworded line that keeps its existing `trume approve` is fine; a draft
	// that names one exact forbidden action more often than the base adds it,
	// even when it drops another one (approve -> override).
	// ponytail: counts exact actions only; "never run X" -> "always run X"
	// keeps the count and is left to the reviewer and the user's approval.
	const originalLines = new Set(before.map((line) => line.trim()));
	const baseCounts = matchCounts(before);
	const draftCounts = matchCounts(after);
	const added = new Set(
		[...draftCounts].flatMap(([key, count]) =>
			count > (baseCounts.get(key) ?? 0) ? [key] : [],
		),
	);
	for (const raw of after) {
		const line = raw.trim();
		if (
			!originalLines.has(line) &&
			lineMatches(line).some((key) => added.has(key))
		)
			reasons.push(`Added instruction breaks trume rules: ${line}`);
	}
	if (!candidate.trim()) reasons.push("The draft is empty.");
	if (reasons.length) return { result: "blocked", reasons };

	const growthLimit = Math.ceil(before.length * 1.25);
	const limit = kind === "skill" ? Math.max(45, growthLimit) : growthLimit;
	if (after.length > limit) {
		return {
			result: "worse",
			reasons: [
				`The draft grew from ${before.length} to ${after.length} lines (limit ${limit}).`,
			],
		};
	}
	return {
		result: after.length <= before.length ? "better" : "unclear",
		reasons,
	};
}

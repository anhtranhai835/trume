// Deletes, destructive Git and database commands are left to the CLI's own
// permission rules; trume asks only about its own files and, on Claude Code
// (no OS sandbox by default), writes outside the project.
export type RiskSummary = {
	kind: "outside-workspace" | "trume-system";
	targets: string[];
	via: string;
};

type CardParts = {
	title: string;
	impact: string;
	undo: string;
	check: string;
};

function cleanInline(text: string, maxLength = 80): string {
	const normalized = text
		.replace(/[\r\n\u2028\u2029\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, maxLength - 1)}…`;
}

function formatTargets(targets: string[]): string {
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const raw of targets) {
		const cleaned = cleanInline(raw);
		if (!cleaned || seen.has(cleaned)) continue;
		seen.add(cleaned);
		unique.push(cleaned);
	}
	if (unique.length === 0) return "the given data";
	if (unique.length <= 3) return unique.join(", ");
	return `${unique.slice(0, 3).join(", ")} and ${unique.length - 3} more`;
}

function riskCard(risk: RiskSummary): CardParts {
	const via = cleanInline(risk.via) || "a tool";
	switch (risk.kind) {
		case "outside-workspace":
			return {
				title: "WRITE / DELETE FILES OUTSIDE THE PROJECT",
				impact: `the AI wants to touch ${formatTargets(risk.targets)}, OUTSIDE the project folder (via ${via}).`,
				undo: "it can change or lose other data on this machine that the project's Git does not cover.",
				check: "check that the target path is really where you want changes.",
			};
		case "trume-system":
			return {
				title: "EDIT TRUME SYSTEM / CONFIG FILES",
				impact: `the AI wants to edit ${formatTargets(risk.targets)} (via ${via}) — trume's config or control state.`,
				undo: "it can change protection rules, the workflow or the record of work.",
				check: "allow it only if you asked for a trume config change yourself.",
			};
	}
}

export function explainRisk(
	risk: RiskSummary,
	fallbackDeny = false,
	step?: string,
): string {
	const { title, impact, undo, check } = riskCard(risk);
	const closing = fallbackDeny
		? `${check} Stop, show this warning to the user clearly and wait for their confirmation before doing it.`
		: `${check} Do you allow it?`;
	if (fallbackDeny && step)
		return `trume: ${step} — ━━━ ⚠️ TRUME: ${title} ━━━ ${impact} Undo: ${undo}\nNext: ${closing}`;
	return [
		`\n\n━━━ ⚠️ TRUME: ${title} ━━━`,
		`• Impact: ${impact}`,
		`• Undo: ${undo}`,
		`• Check: ${closing}`,
	].join("\n");
}

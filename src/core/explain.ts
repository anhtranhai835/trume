export type RiskSummary =
	| { kind: "delete"; targets: string[]; via: string }
	| { kind: "git-destructive"; detail: string; via: string }
	| { kind: "outside-workspace"; targets: string[]; via: string }
	| { kind: "db-destructive"; detail: string; via: string }
	| { kind: "trume-system"; targets: string[]; via: string }
	| { kind: "gh-pr-merge"; detail: string; via: string };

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

function gitCard(detail: string): CardParts {
	const cleaned = cleanInline(detail);
	if (/\breset\b/.test(cleaned)) {
		return {
			title: "DESTRUCTIVE GIT — DISCARD UNSAVED CODE",
			impact: `the AI wants to run ${cleaned} to wipe uncommitted changes and go back to an older version.`,
			undo: "uncommitted changes cannot be recovered.",
			check: "run git status / git diff first if work is in progress.",
		};
	}
	if (/\bpush\b/.test(cleaned)) {
		return {
			title: "DESTRUCTIVE GIT — OVERWRITE REMOTE HISTORY",
			impact: `the AI wants to run ${cleaned} to overwrite the commit history on the server.`,
			undo: "hard to recover, and it can drop other people's commits on this branch.",
			check: "confirm the branch, and that it is not a shared branch.",
		};
	}
	if (/\bclean\b/.test(cleaned)) {
		return {
			title: "DESTRUCTIVE GIT — DELETE UNTRACKED FILES",
			impact: `the AI wants to run ${cleaned} to delete new files Git does not track.`,
			undo: "permanent; they skip the Recycle Bin and Git cannot bring them back.",
			check: "look for important new files or local config (.env).",
		};
	}
	if (/\bbranch\b/.test(cleaned)) {
		return {
			title: "DESTRUCTIVE GIT — FORCE-DELETE AN UNMERGED BRANCH",
			impact: `the AI wants to run ${cleaned} to force-delete a Git branch even if it is not merged.`,
			undo: "hard to get the branch back (only briefly in the reflog).",
			check: "confirm the branch has no code you still need.",
		};
	}
	if (/\b(?:checkout|restore)\b/.test(cleaned)) {
		return {
			title: "DESTRUCTIVE GIT — DISCARD UNSAVED CHANGES",
			impact: `the AI wants to run ${cleaned} to throw away all unsaved edits in the working tree.`,
			undo: "uncommitted edits cannot be recovered.",
			check: "run git diff before discarding the current changes.",
		};
	}
	return {
		title: "DESTRUCTIVE GIT COMMAND",
		impact: `the AI wants to run ${cleaned}, which can lose changes or Git history.`,
		undo: "hard or impossible to undo once it runs.",
		check: "check the Git state before going on.",
	};
}

function riskCard(risk: RiskSummary): CardParts {
	const via = cleanInline(risk.via) || "a tool";
	switch (risk.kind) {
		case "delete":
			return {
				title: "PERMANENTLY DELETE FILES / FOLDERS",
				impact: `the AI wants to delete ${formatTargets(risk.targets)} (via ${via}).`,
				undo: "they skip the Recycle Bin — hard to recover unless committed to Git.",
				check: "check the list of files to delete before you agree.",
			};
		case "git-destructive":
			return gitCard(risk.detail);
		case "outside-workspace":
			return {
				title: "WRITE / DELETE FILES OUTSIDE THE PROJECT",
				impact: `the AI wants to touch ${formatTargets(risk.targets)}, OUTSIDE the project folder (via ${via}).`,
				undo: "it can change or lose other data on this machine that the project's Git does not cover.",
				check: "check that the target path is really where you want changes.",
			};
		case "db-destructive":
			return {
				title: "DROP OR RESET A DATABASE",
				impact: `the AI wants to run a destructive database command (${cleanInline(risk.detail)}).`,
				undo: "existing tables or data can be lost for good without a backup.",
				check: "confirm the database environment (local/dev, not production).",
			};
		case "trume-system":
			return {
				title: "EDIT TRUME SYSTEM / CONFIG FILES",
				impact: `the AI wants to edit ${formatTargets(risk.targets)} (via ${via}) — trume's config or control state.`,
				undo: "it can change protection rules, the workflow or the record of work.",
				check: "allow it only if you asked for a trume config change yourself.",
			};
		case "gh-pr-merge":
			return {
				title: "GH PR MERGE — MERGE A PULL REQUEST",
				impact: `the AI wants to run ${cleanInline(risk.detail)} to merge the PR into its target branch.`,
				undo: "hard to undo on GitHub once merged into the main branch.",
				check:
					"confirm the PR is reviewed, CI is green and you really want to merge.",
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

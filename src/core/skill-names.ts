import type { InstallMode } from "./project.ts";

export const skillIds = new Set([
	"brainstorm",
	"catalog",
	"codebase-design",
	"debug",
	"design",
	"domain-modeling",
	"grill",
	"next",
	"plan",
	"predict",
	"prototype",
	"release",
	"research",
	"review",
	"security",
	"ship",
	"spec",
	"tdd",
	"to-questionnaire",
	"wizard",
	"writing-for-agents",
]);

export function skillName(
	name: string,
	install: InstallMode = "plugin",
): string {
	return `trume${install === "plugin" ? ":" : "-"}${name}`;
}

export function nameSkills(text: string, install: InstallMode): string {
	return text.replace(/\btrume:([a-z][\w-]*)\b/g, (mention, name: string) =>
		skillIds.has(name) ? skillName(name, install) : mention,
	);
}

// Overlays store the bundled spelling (`trume:<id>`), while `overlay show`
// prints the install's spelling. Undo it so drafts compare with the base.
export function canonicalSkills(text: string): string {
	return text.replace(/\btrume-([a-z][\w-]*)\b/g, (mention, name: string) =>
		skillIds.has(name) ? skillName(name) : mention,
	);
}

export const signalSkills = [
	"research",
	"brainstorm",
	"grill",
	"spec",
	"design",
	"plan",
	"tdd",
	"review",
	"ship",
] as const;
export type SignalSkill = (typeof signalSkills)[number];

export type SignalContext = { skill?: SignalSkill; sessionId?: string };

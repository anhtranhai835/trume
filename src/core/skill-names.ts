import type { InstallMode } from "./project.ts";

export const skillIds = new Set([
	"catalog",
	"debug",
	"design",
	"grill",
	"handoff",
	"next",
	"plan",
	"predict",
	"release",
	"research",
	"review",
	"security",
	"ship",
	"spec",
	"tdd",
	"ui-craft",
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

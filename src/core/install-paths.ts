import type { HookCli } from "../hooks/types.ts";

export const appliedVersionFile = "trume/version";
export const vendorDir = "trume/vendor";
// Codex, Cursor and agy all read .agents/skills, so they share one copy.
export const skillDir = {
	claude: ".claude/skills",
	codex: ".agents/skills",
	cursor: ".agents/skills",
	agy: ".agents/skills",
} as const satisfies Record<HookCli, string>;
export const skillDirs = [...new Set(Object.values(skillDir))];
export const skillIgnores = skillDirs.map((dir) => `${dir}/trume-*/`);
export const skillIgnore = (cli: HookCli) => `${skillDir[cli]}/trume-*/`;

const projectSkillPrefix = "(?:\\.claude|\\.agents)/skills/trume-";
const projectSkillPath = new RegExp(`^${projectSkillPrefix}[^/]+(?:/|$)`);

export function isProjectSkillPath(path: string): boolean {
	return projectSkillPath.test(path);
}

export function isInstallAsset(path: string): boolean {
	return (
		path === vendorDir ||
		path.startsWith(`${vendorDir}/`) ||
		isProjectSkillPath(path)
	);
}

export const installPathspecs = [
	`:(exclude)${vendorDir}`,
	...skillIgnores.map((path) => `:(exclude,glob)${path}**`),
];

// Plugin and vendor installs may have no global trume command.
export function trumeCommand(): string {
	const script = (process.argv[1] ?? "").replaceAll("\\", "/");
	return /\/trume\.js$/.test(script) ? `node "${script}"` : "trume";
}

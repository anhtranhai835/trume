import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { hookClis } from "../hooks/types.ts";
import { installSettingsPaths } from "../install/project-install.ts";
import { installPathspecs, skillDir } from "./install-paths.ts";
import { agentFilePath, agentMarker, agentRoles } from "./models.ts";
import type { ProjectConfig } from "./project.ts";
import type { Repo } from "./repos.ts";

export const catalog = "trume/component-catalog.md";

export const catalogBase = ".trume/catalog-base.md";
export const planBase = ".trume/plan-base.md";
// The root files a workspace task started from, to merge two tasks' edits.
export const rootBase = ".trume/root-base";

export const agentPaths = hookClis.flatMap((cli) =>
	agentRoles.map((role) => agentFilePath(cli, role)),
);

// The same files never hold a task's unmerged work. An agent file without the
// marker line is the user's own, so its changes still count.
export function generatedExcludes(dir: string): string[] {
	return [
		...installPathspecs,
		...agentPaths
			.filter((path) => {
				const file = join(dir, path);
				return (
					existsSync(file) && readFileSync(file, "utf8").includes(agentMarker)
				);
			})
			.map((path) => `:(exclude)${path}`),
	];
}

export const copiedDirs = ["trume", ".trume"];

export function checkWorkspaceRepoPaths(
	root: string,
	repos: Repo[],
	config: ProjectConfig,
): void {
	const occupied = [
		...copiedDirs,
		...config.clis.map((cli) => dirname(agentFilePath(cli, "reviewer"))),
		...(config.install !== "plugin"
			? [
					...config.clis.map((cli) => skillDir[cli]),
					...installSettingsPaths(config.clis),
				]
			: []),
	].map((name) => (process.platform === "win32" ? name.toLowerCase() : name));
	for (const repo of repos) {
		const path = relative(root, repo.dir).replaceAll("\\", "/");
		const name = process.platform === "win32" ? path.toLowerCase() : path;
		if (
			!name ||
			occupied.some(
				(dir) =>
					dir === name ||
					dir.startsWith(`${name}/`) ||
					name.startsWith(`${dir}/`),
			)
		)
			throw new Error(
				`${repo.key}: ${repo.dir} overlaps another task workspace directory.`,
			);
		occupied.push(name);
	}
}

// Never follow a task directory that was replaced with a symlink or junction.
export function workspaceDirectory(root: string, target: string): boolean {
	// A trailing slash ("api/") would skip the check of "api" itself, and lstat
	// of "file/" throws ENOTDIR on POSIX.
	const path = resolve(target);
	const parent = dirname(path);
	if (path !== root && (path === parent || !workspaceDirectory(root, parent)))
		return false;
	const entry = lstatSync(path, { throwIfNoEntry: false });
	return !entry || entry.isDirectory();
}

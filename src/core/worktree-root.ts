import {
	constants,
	copyFileSync,
	lstatSync,
	mkdirSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { matchesAnyGlob } from "./globs.ts";
import type { ProjectConfig } from "./project.ts";
import type { Repo } from "./repos.ts";
import { snapshotFiles } from "./task-changes.ts";
import { hashFile } from "./test-lock.ts";
import { workspaceDirectory } from "./worktree-paths.ts";

const reserved =
	/^(?:trume|\.trume|\.claude|\.codex|\.cursor|\.agents)(?:\/|$)/i;

export function workspaceRootFiles(
	root: string,
	config: ProjectConfig,
	repos: Repo[],
) {
	return snapshotFiles(
		root,
		(file) =>
			!reserved.test(file) &&
			!repos.some(({ prefix }) => file.startsWith(prefix)) &&
			!matchesAnyGlob(file, config.paths.ignore),
	);
}

export function copyWorkspaceRootFiles(
	root: string,
	workspace: string,
	files: Record<string, string>,
	copied: Record<string, string>,
): void {
	for (const file of Object.keys(files)) {
		const target = join(workspace, file);
		const parent = dirname(target);
		// A retained workspace may hold user files or replaced directories.
		if (!workspaceDirectory(workspace, parent))
			throw new Error(`${parent} is not a workspace directory.`);
		mkdirSync(parent, { recursive: true });
		copyFileSync(join(root, file), target, constants.COPYFILE_EXCL);
		Object.defineProperty(copied, file, {
			value: hashFile(target),
			enumerable: true,
		});
	}
}

export function removeWorkspaceRootFiles(
	workspace: string,
	files: Record<string, string>,
): void {
	const folders = new Set<string>();
	for (const [file, hash] of Object.entries(files)) {
		const target = join(workspace, file);
		const rel = relative(workspace, target);
		if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
			continue;
		const parent = dirname(target);
		if (!workspaceDirectory(workspace, parent)) continue;
		if (
			lstatSync(target, { throwIfNoEntry: false })?.isFile() &&
			hashFile(target) === hash
		)
			rmSync(target);
		for (let dir = parent; dir !== workspace; dir = dirname(dir))
			folders.add(dir);
	}
	for (const dir of [...folders].sort((a, b) => b.length - a.length)) {
		try {
			rmdirSync(dir);
		} catch {
			// Retain folders with user files.
		}
	}
}

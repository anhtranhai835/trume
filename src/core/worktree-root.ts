import {
	constants,
	copyFileSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { matchesAnyGlob } from "./globs.ts";
import { sha256 } from "./hash.ts";
import type { ProjectConfig } from "./project.ts";
import type { Repo } from "./repos.ts";
import { writeAtomic } from "./state.ts";
import { snapshotFiles } from "./task-changes.ts";
import { hashFile } from "./test-lock.ts";
import { workspaceDirectory } from "./worktree-paths.ts";

const reserved =
	/^(?:trume|\.trume|\.claude|\.codex|\.cursor|\.agents)(?:\/|$)/i;

export function workspaceRootInput(file: string, config: ProjectConfig) {
	return (
		!matchesAnyGlob(file, config.paths.ignore) &&
		(config.commands.test !== undefined ||
			matchesAnyGlob(file, config.paths.tests))
	);
}

export function workspaceRootFiles(
	root: string,
	config: ProjectConfig,
	repos: Repo[],
	forStartup = false,
) {
	return snapshotFiles(
		root,
		(file) =>
			!reserved.test(file) &&
			!repos.some(({ prefix }) => file.startsWith(prefix)) &&
			(forStartup
				? file === "DESIGN.md" || !matchesAnyGlob(file, config.paths.ignore)
				: workspaceRootInput(file, config)),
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

// Keep the parent retryable if a later write or the merge record fails.
export function mergeWorkspaceRootFiles(
	root: string,
	workspace: string,
	copies: Record<string, string>,
	inputs: Record<string, string>,
	record: (merged: Record<string, string>) => string | undefined,
): string | undefined {
	const originals = new Map<string, Buffer | undefined>();
	const merged: [string, string][] = [];
	let complete = false;
	try {
		for (const [file, hash] of Object.entries(inputs)) {
			const base = Object.hasOwn(copies, file) ? copies[file] : undefined;
			if (hash === base) continue;
			const target = join(root, file);
			const folder = dirname(target);
			// Only a missing path (undefined) or a regular file can receive a copy.
			const regular =
				workspaceDirectory(root, folder) &&
				lstatSync(target, { throwIfNoEntry: false })?.isFile();
			const original = regular ? readFileSync(target) : undefined;
			if (regular === false || (original && sha256(original)) !== base)
				throw new Error(
					`workspace root test inputs differ from the parent: ${file}`,
				);
			const contents = readFileSync(join(workspace, file));
			if (sha256(contents) !== hash)
				throw new Error(`workspace root input changed during merge: ${file}`);
			mkdirSync(folder, { recursive: true });
			writeAtomic(target, contents, !original);
			originals.set(file, original);
			merged.push([file, hash]);
		}
		const failure = record(Object.fromEntries(merged));
		complete = !failure;
		return failure;
	} finally {
		if (!complete) {
			for (const [file, original] of originals) {
				const target = join(root, file);
				if (hashFile(target) !== inputs[file]) continue;
				if (original) writeAtomic(target, original);
				else rmSync(target);
			}
		}
	}
}

export function removeWorkspaceRootFiles(
	workspace: string,
	files: Record<string, string>,
	merged?: Record<string, string>,
): void {
	const folders = new Set<string>();
	// Only the delivered version is disposable after a merge. The plan and
	// catalog in the same record have their own cleanup under trume/.
	for (const [file, hash] of Object.entries({ ...files, ...merged })) {
		if (reserved.test(file)) continue;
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

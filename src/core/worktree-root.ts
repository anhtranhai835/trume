import { spawnSync } from "node:child_process";
import {
	constants,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { matchesAnyGlob, plannedFile } from "./globs.ts";
import { sha256 } from "./hash.ts";
import type { ProjectConfig } from "./project.ts";
import { type Repo, repoPathKey } from "./repos.ts";
import { readState, stateFilePath, writeAtomic } from "./state.ts";
import { snapshotFiles } from "./task-changes.ts";
import { hashFile } from "./test-lock.ts";
import { rootBase, workspaceDirectory } from "./worktree-paths.ts";

const reserved =
	/^(?:trume|\.trume|\.claude|\.codex|\.cursor|\.agents)(?:\/|$)/i;

// The documents under trume/ that a task can list in Files and deliver.
const taskDocument =
	/^trume\/(?:architecture\.md|06-implementation\/.+parity-evidence\.md)$/;

export function workspaceRootInput(
	file: string,
	config: ProjectConfig,
	planned: readonly string[] = [],
	all = config.execution === "single",
) {
	if (reserved.test(file))
		return taskDocument.test(file) && plannedFile(file, planned);
	if (all && file === "DESIGN.md") return true;
	return (
		!matchesAnyGlob(file, config.paths.ignore) &&
		(all ||
			config.commands.test !== undefined ||
			plannedFile(file, planned) ||
			matchesAnyGlob(file, config.paths.tests))
	);
}

function rootHash(hash: string, mode: number): string {
	const executable = mode & 0o111;
	return executable ? sha256(`${executable}:${hash}`) : hash;
}

export function rootFileHash(path: string, mode = statSync(path).mode): string {
	return rootHash(hashFile(path), mode);
}

export function workspaceRootFiles(
	root: string,
	config: ProjectConfig,
	repos: Repo[],
	planned: readonly string[] = [],
	all?: boolean,
) {
	return snapshotFiles(
		root,
		(file) =>
			!repos.some(({ prefix }) =>
				repoPathKey(file).startsWith(repoPathKey(prefix)),
			) && workspaceRootInput(file, config, planned, all),
		false,
		false,
		rootFileHash,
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
			value: rootFileHash(target),
			enumerable: true,
		});
	}
}

// Another task delivered its own edit of the file. Text that both tasks only
// added at the same place is kept from both; undefined for a real conflict.
function combineRootFile(
	parent: string,
	base: string,
	task: string,
): Buffer | undefined {
	if (!existsSync(base)) return undefined;
	const labels = ["parent", "base", "task"].flatMap((name) => ["-L", name]);
	const { status, stdout } = spawnSync(
		"git",
		["merge-file", "-p", "--diff3", ...labels, parent, base, task],
		{ maxBuffer: 64 * 1024 * 1024 },
	);
	let added = 0;
	const text = stdout
		.toString("latin1")
		.replace(
			/^<{7} parent\r?\n([\s\S]*?)^\|{7} base\r?\n={7}\r?\n([\s\S]*?)^>{7} task(?:\r?\n|$)/gm,
			(_, ours: string, theirs: string) => {
				added++;
				return ours + theirs;
			},
		);
	// The exit status counts the conflicts.
	return status === added ? Buffer.from(text, "latin1") : undefined;
}

// Keep the parent retryable if a later write or the merge record fails.
export function mergeWorkspaceRootFiles(
	root: string,
	workspace: string,
	copies: Record<string, string>,
	inputs: Record<string, string>,
	record: (merged: Record<string, string>) => string | undefined,
): string | undefined {
	const originals = new Map<
		string,
		{ bytes: Buffer; mode: number } | undefined
	>();
	const merged = new Map<string, string>();
	const combined = new Map<string, { contents: Buffer; mode: number }>();
	const delivered = readState(stateFilePath(root)).feature?.deliveredFiles;
	let complete = false;
	try {
		const files = new Set([...Object.keys(copies), ...Object.keys(inputs)]);
		for (const file of files) {
			const hash = Object.hasOwn(inputs, file) ? inputs[file] : undefined;
			const base = Object.hasOwn(copies, file) ? copies[file] : undefined;
			if (hash === base) continue;
			const target = join(root, file);
			const folder = dirname(target);
			// Only a missing path (undefined) or a regular file can receive a copy.
			const stat =
				workspaceDirectory(root, folder) &&
				lstatSync(target, { throwIfNoEntry: false });
			const original =
				stat && stat.isFile()
					? { bytes: readFileSync(target), mode: stat.mode }
					: undefined;
			const source = join(workspace, file);
			const current =
				original && rootHash(sha256(original.bytes), original.mode);
			let both: Buffer | undefined;
			if ((stat !== undefined && !original) || (original && current !== base)) {
				const shared =
					hash !== undefined &&
					current !== undefined &&
					delivered?.[file] === current;
				if (shared)
					both = combineRootFile(
						target,
						join(workspace, rootBase, file),
						source,
					);
				if (!both)
					throw new Error(
						`workspace root test inputs differ from the parent: ${file}${shared ? ". Another task changed the same lines. Combine both versions in the main checkout and copy that file here; the user can run trume override lock if it is a locked test" : ""}`,
					);
			}
			if (!workspaceDirectory(workspace, dirname(source)))
				throw new Error(`Invalid workspace path: ${file}`);
			const entry = lstatSync(source, { throwIfNoEntry: false });
			if (hash === undefined) {
				if (entry)
					throw new Error(`Expected a deleted workspace file: ${file}`);
				rmSync(target);
			} else {
				const contents = readFileSync(source);
				if (!entry?.isFile() || rootHash(sha256(contents), entry.mode) !== hash)
					throw new Error(`Workspace file changed during merge: ${file}`);
				mkdirSync(folder, { recursive: true });
				writeAtomic(target, both ?? contents, !original, entry.mode);
				merged.set(file, both ? rootHash(sha256(both), entry.mode) : hash);
				if (both) combined.set(file, { contents: both, mode: entry.mode });
			}
			originals.set(file, original);
		}
		const failure = record(Object.fromEntries(merged));
		complete = !failure;
		// Cleanup recognizes the delivered version.
		if (complete)
			for (const [file, { contents, mode }] of combined)
				writeAtomic(join(workspace, file), contents, false, mode);
		return failure;
	} finally {
		if (!complete) {
			for (const [file, original] of originals) {
				const target = join(root, file);
				if (!Object.hasOwn(inputs, file)) {
					if (original && !lstatSync(target, { throwIfNoEntry: false }))
						writeAtomic(target, original.bytes, true, original.mode);
				} else if (rootFileHash(target) !== merged.get(file)) continue;
				else if (original)
					writeAtomic(target, original.bytes, false, original.mode);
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
		if (reserved.test(file) && !taskDocument.test(file)) continue;
		const target = join(workspace, file);
		const rel = relative(workspace, target);
		if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
			continue;
		const parent = dirname(target);
		if (!workspaceDirectory(workspace, parent)) continue;
		if (
			lstatSync(target, { throwIfNoEntry: false })?.isFile() &&
			// Older workspaces recorded executable files without their mode.
			[rootFileHash(target), hashFile(target)].includes(hash)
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

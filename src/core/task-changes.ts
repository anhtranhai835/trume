import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
} from "node:fs";
import { join } from "node:path";
import { gitOutput } from "./git.ts";
import { matchesAnyGlob, plannedFile } from "./globs.ts";
import { sha256 } from "./hash.ts";
import { installPathspecs, isInstallAsset } from "./install-paths.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { projectRepos } from "./repos.ts";
import type { TaskState } from "./state.ts";
import { hashFile } from "./test-lock.ts";

const skippedDirs = new Set([".git", "node_modules", ".trume"]);

// The workspace repos project.yaml declares, as root-relative folders.
function declaredRepos(root: string): string[] {
	try {
		return projectRepos(root, readProjectConfig(root))
			.map((repo) => repo.prefix.replace(/\/$/, ""))
			.filter(Boolean);
	} catch {
		return [];
	}
}

// Root copies have no Git mode in their diff. Keep existing fingerprints
// for non-executables while binding executable files to their execute bits.
export function workspaceFileHash(
	path: string,
	mode = lstatSync(path).mode,
	contents: Buffer = readFileSync(path),
) {
	const hash = sha256(contents);
	const bits = mode & 0o111;
	return bits ? sha256(`${bits}:${hash}`) : hash;
}

export function snapshotFiles(
	projectRoot: string,
	include: (path: string) => boolean,
	skipHidden = false,
	includeLinks = false,
	fileHash: (path: string, mode: number) => string = hashFile,
): Record<string, string> {
	const results: [string, string][] = [];
	const record = (relative: string, absolute: string) => {
		const entry = lstatSync(absolute, { throwIfNoEntry: false });
		if (entry?.isFile())
			results.push([relative, fileHash(absolute, entry.mode)]);
		else if (includeLinks && entry?.isSymbolicLink())
			results.push([relative, `link:${readlinkSync(absolute)}`]);
	};
	const join2 = (prefix: string, name: string) =>
		prefix ? `${prefix}/${name}` : name;
	const walked = new Set<string>();
	const walk = (absoluteDir: string, relativePrefix: string) => {
		walked.add(relativePrefix);
		// In a Git checkout, files Git ignores (dist/, .venv/, build output)
		// are not the project's: list what Git tracks or would add.
		const listed =
			relativePrefix === "" || existsSync(join(absoluteDir, ".git"))
				? gitOutput(absoluteDir, [
						"ls-files",
						"--cached",
						"--others",
						"--exclude-standard",
						"-z",
					])
				: undefined;
		if (listed) {
			for (const file of listed.toString("utf8").split("\0")) {
				if (!file) continue;
				// An embedded repository is listed as its folder.
				if (file.endsWith("/")) {
					walk(
						join(absoluteDir, file),
						join2(relativePrefix, file.slice(0, -1)),
					);
					continue;
				}
				const relativePath = join2(relativePrefix, file);
				const segments = relativePath.split("/");
				if (
					segments.some(
						(name) =>
							skippedDirs.has(name) || (skipHidden && name.startsWith(".")),
					) ||
					isInstallAsset(relativePath) ||
					!include(relativePath)
				)
					continue;
				record(relativePath, join(absoluteDir, file));
			}
			// A workspace root that is its own repo ignores its child repos;
			// the repos project.yaml declares are still the project's.
			if (relativePrefix === "")
				for (const dir of declaredRepos(absoluteDir))
					if (!walked.has(dir) && existsSync(join(absoluteDir, dir)))
						walk(join(absoluteDir, dir), dir);
			return;
		}
		const entries = readdirSync(absoluteDir, { withFileTypes: true });
		for (const entry of entries) {
			if (skipHidden && entry.name.startsWith(".")) continue;
			const relativePath = relativePrefix
				? `${relativePrefix}/${entry.name}`
				: entry.name;
			if (isInstallAsset(relativePath)) continue;
			if (entry.isDirectory()) {
				if (skippedDirs.has(entry.name)) continue;
				walk(join(absoluteDir, entry.name), relativePath);
				continue;
			}
			if (!include(relativePath)) continue;
			record(relativePath, join(absoluteDir, entry.name));
		}
	};
	walk(projectRoot, "");
	results.sort(([a], [b]) => a.localeCompare(b));
	return Object.fromEntries(results);
}

// The tree of a repo without any commit.
export const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// Files that differ from HEAD (tracked changes and untracked files) with their
// hash, or "deleted". For a session snapshot, compare against its starting
// commit (null for an unborn branch) and include each file's mode and type.
export function changedFiles(
	projectRoot: string,
	revision?: string | null,
	additionalPaths: readonly string[] = [],
): Record<string, string> | undefined {
	const config = readProjectConfig(projectRoot);
	if (!config.repos)
		return repoChangedFiles(projectRoot, "", revision, additionalPaths);
	// A workspace: every repo's changes, named from the workspace root.
	const files: Record<string, string> = {};
	for (const repo of projectRepos(projectRoot, config)) {
		const changed = repoChangedFiles(repo.dir, repo.prefix);
		if (!changed) return undefined;
		Object.assign(files, changed);
	}
	return files;
}

function isProductFile(
	path: string,
	files: readonly string[],
	{ tests, ignore }: ProjectConfig["paths"],
): boolean {
	return (
		!path.startsWith("trume/") &&
		!path.split("/").some((part) => skippedDirs.has(part)) &&
		!matchesAnyGlob(path, tests) &&
		!matchesAnyGlob(path, ignore) &&
		(files.length === 0 || plannedFile(path, files))
	);
}

export function taskChanges(
	root: string,
	files: readonly string[],
	paths: ProjectConfig["paths"],
): Record<string, string> {
	return (
		changedFiles(root) ??
		snapshotFiles(root, (path) => isProductFile(path, files, paths), true)
	);
}

function repoChangedFiles(
	projectRoot: string,
	prefix: string,
	revision?: string | null,
	additionalPaths: readonly string[] = [],
): Record<string, string> | undefined {
	const paths = ["--", ".", ":(exclude).trume", ...installPathspecs];
	const diff =
		revision === null
			? undefined
			: gitOutput(projectRoot, [
					"diff",
					revision ?? "HEAD",
					"--name-only",
					"--relative",
					"--no-renames",
					"-z",
					...paths,
				]);
	const tracked =
		diff ??
		(revision == null
			? gitOutput(projectRoot, ["ls-files", "-z", ...paths])
			: undefined);
	const untracked = gitOutput(projectRoot, [
		"ls-files",
		"--others",
		"--exclude-standard",
		"-z",
		...paths,
	]);
	if (!tracked || !untracked) return undefined;
	const names = new Set([
		...tracked.toString("utf8").split("\0"),
		...untracked.toString("utf8").split("\0"),
		...additionalPaths,
	]);
	const staged = new Map<string, string>();
	if (revision !== undefined) {
		const args =
			revision === null
				? ["ls-files", "--stage", "-z"]
				: [
						"diff",
						"--cached",
						"--raw",
						"--relative",
						"--no-renames",
						"--no-abbrev",
						"-z",
						revision,
					];
		const index = gitOutput(projectRoot, [...args, ...paths]);
		if (!index) return undefined;
		const entries = index.toString("utf8").split("\0");
		for (let i = 0; i < entries.length - 1; i++) {
			const entry = entries[i] ?? "";
			const tab = entry.indexOf("\t");
			const [change, name] =
				revision === null
					? [entry.slice(0, tab), entry.slice(tab + 1)]
					: [entry, entries[++i]];
			if (name) {
				staged.set(name, `${staged.get(name) ?? ""}\n${change}`);
				names.add(name);
			}
		}
	}
	const files = new Map<string, string>();
	for (const name of names) {
		if (!name) continue;
		const path = join(projectRoot, name);
		if (revision === undefined) {
			// A changed submodule is listed as its directory: record its commit.
			const entry = lstatSync(path, { throwIfNoEntry: false });
			files.set(
				`${prefix}${name}`,
				!entry
					? "deleted"
					: entry.isSymbolicLink()
						? `link:${readlinkSync(path)}`
						: entry.isDirectory()
							? `submodule:${gitOutput(path, ["rev-parse", "HEAD"])?.toString("utf8").trim() ?? "unknown"}`
							: hashFile(path),
			);
			continue;
		}
		const info = lstatSync(path, { throwIfNoEntry: false });
		let working: string;
		if (!info) working = "deleted";
		else if (info.isSymbolicLink()) working = `link:${readlinkSync(path)}`;
		else if (info.isFile()) working = `${info.mode}:${hashFile(path)}`;
		else return undefined;
		files.set(name, JSON.stringify([working, staged.get(name)]));
	}
	return Object.fromEntries(files);
}

// Files the task changed since it started that its plan Files, its tests,
// trume/ and paths.ignore do not cover. Entries may be paths, globs or dirs/.
export function filesOutsideScope(
	projectRoot: string,
	task: TaskState,
	paths: { tests: readonly string[]; ignore: readonly string[] },
): string[] {
	const { files, baseChanges } = task;
	if (!files?.length || !baseChanges) return [];
	const now = changedFiles(projectRoot);
	if (!now) return [];
	const allowed = [...paths.tests, ...paths.ignore];
	// A change committed during the task leaves the checkout clean again:
	// count what moved since the commit the task started from too.
	const committed = committedSince(projectRoot, task.baseCommits);
	return [
		...new Set([
			...Object.keys(now),
			...Object.keys(baseChanges),
			...committed,
		]),
	]
		.filter(
			(path) => committed.includes(path) || now[path] !== baseChanges[path],
		)
		.filter(
			(path) =>
				!path.startsWith("trume/") &&
				!Object.hasOwn(task.lockedTests, path) &&
				!plannedFile(path, files) &&
				!matchesAnyGlob(path, allowed),
		)
		.sort();
}

// Capture commits and pending edits before handing off the checkout, including
// changes outside Files. On resume only assigned paths and the task's tests
// can be attributed to it among commits made while it waited (or on upgrade).
export function withParkedReview(
	root: string,
	task: TaskState,
	resuming = false,
): TaskState {
	const parked = task.parkedReview;
	const commits = resuming && parked ? parked.commits : task.baseCommits;
	if (!commits) return task;
	const earlier = [...(parked?.earlier ?? [])];
	if (!resuming && parked)
		earlier.push({ commits: parked.commits, files: parked.files });
	const files = new Set(resuming ? parked?.files : undefined);
	if (!resuming && task.baseChanges) {
		for (const [path, hash] of Object.entries(changedFiles(root) ?? {}))
			if (hash !== task.baseChanges[path]) files.add(path);
	}
	for (const path of committedSince(root, task.baseCommits)) {
		if (
			!resuming ||
			!task.files?.length ||
			plannedFile(path, task.files) ||
			Object.hasOwn(task.testReqs ?? {}, path)
		)
			files.add(path);
	}
	return { ...task, parkedReview: { commits, files: [...files], earlier } };
}

// Files committed since the task's starting commits, named from the project
// root (workspace repos with their prefix).
function committedSince(
	projectRoot: string,
	baseCommits: TaskState["baseCommits"],
): string[] {
	if (!baseCommits) return [];
	const config = readProjectConfig(projectRoot);
	return projectRepos(projectRoot, config).flatMap((repo) => {
		const base = baseCommits[repo.key];
		if (!base) return [];
		const diff = gitOutput(repo.dir, [
			"diff",
			"--name-only",
			"--relative",
			"--no-renames",
			"-z",
			base,
			"HEAD",
			"--",
			".",
			":(exclude).trume",
		]);
		return (diff?.toString("utf8").split("\0") ?? [])
			.filter(Boolean)
			.map((name) => `${repo.prefix}${name}`);
	});
}

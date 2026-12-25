import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Thin wrappers over the git CLI. This module imports no other trume module, so
// any module can use it without forming an import cycle.

// The index of a monorepo and a merge of thousands of files print megabytes.
const maxBuffer = 64 * 1024 * 1024;

export function gitOutput(
	cwd: string,
	args: string[],
	input?: string,
): Buffer | undefined {
	const result = spawnSync("git", args, {
		cwd,
		input,
		// The first git status of a large checkout reads every file from disk.
		timeout: 60_000,
		maxBuffer,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	if (result.error || result.status !== 0) return undefined;
	return result.stdout ?? undefined;
}

export function git(cwd: string, args: string[]): { ok: boolean; out: string } {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		// A large checkout or a pre-commit hook that runs the tests takes minutes.
		timeout: 600_000,
		maxBuffer,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	const ok = !result.error && result.status === 0;
	return {
		ok,
		// A command that succeeds can still warn on stderr, such as about line
		// endings; callers read the output as a commit, a branch or file names.
		out:
			result.error?.message ??
			`${result.stdout ?? ""}${ok ? "" : (result.stderr ?? "")}`.trim(),
	};
}

// Submodules and nested repositories of `checkout` with work that is neither
// on a remote nor in `parent`. Git records only a commit id for them, so a
// merge does not carry that work and a clean status does not show it.
export function unsavedRepos(checkout: string, parent: string): string[] {
	const index = gitOutput(checkout, ["ls-files", "--stage", "-z"]);
	return (index?.toString("utf8").split("\0") ?? [])
		.filter((entry) => entry.startsWith("160000 "))
		.map((entry) => entry.slice(entry.indexOf("\t") + 1))
		.filter((path) => {
			const dir = join(checkout, path);
			if (!existsSync(dir) || !readdirSync(dir).length) return false;
			// Plain files under a recorded commit id: Git ignores them.
			if (!existsSync(join(dir, ".git"))) return true;
			const commits = gitOutput(dir, [
				"rev-list",
				"HEAD",
				"--branches",
				"--not",
				"--remotes",
			])?.toString();
			if (commits === "") return false;
			const known =
				commits &&
				gitOutput(join(parent, path), ["cat-file", "--batch-check"], commits);
			return !known || / missing$/m.test(known.toString());
		});
}

export function parseRemoteUrl(remote: string): URL | undefined {
	try {
		return new URL(remote);
	} catch {
		return undefined;
	}
}

export function currentBranch(dir: string): string | undefined {
	const branch = gitOutput(dir, ["symbolic-ref", "--short", "HEAD"])
		?.toString("utf8")
		.trim();
	return branch || undefined;
}

// The main branch to record at init, which may run on a feature branch.
export function mainBranchName(dir: string): string | undefined {
	const show = (ref: string) =>
		git(dir, ["rev-parse", "--verify", "-q", ref]).ok;
	const remote = git(dir, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
	return remote.ok
		? remote.out.replace("refs/remotes/origin/", "")
		: (["main", "master"].find((name) => show(`refs/heads/${name}`)) ??
				currentBranch(dir));
}

// The repository's main branch; a task worktree never merges into it. Projects
// record their main branch in project.yaml at init, which adds to main, master
// and origin/HEAD.
export function isDefaultBranch(
	root: string,
	branch: string,
	configured?: string,
): boolean {
	const remote = git(root, [
		"symbolic-ref",
		"--short",
		"refs/remotes/origin/HEAD",
	]);
	const remoteDefault = remote.ok ? remote.out.replace(/^origin\//, "") : "";
	return (
		[configured, "main", "master", remoteDefault]
			.filter(Boolean)
			// Git writes heads/main when a tag is also named main.
			.includes(branch.replace(/^heads\//, ""))
	);
}

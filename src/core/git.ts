import { spawnSync } from "node:child_process";

// Thin wrappers over the git CLI. This module imports no other trume module, so
// any module can use it without forming an import cycle.

export function gitOutput(
	cwd: string,
	args: string[],
	input?: string,
): Buffer | undefined {
	const result = spawnSync("git", args, {
		cwd,
		input,
		timeout: 5_000,
		maxBuffer: 16 * 1024 * 1024,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	if (result.error || result.status !== 0) return undefined;
	return result.stdout ?? undefined;
}

export function git(cwd: string, args: string[]): { ok: boolean; out: string } {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		timeout: 60_000,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	return {
		ok: !result.error && result.status === 0,
		out:
			result.error?.message ??
			`${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
	};
}

// The repository's main branch; a task worktree never merges into it. Without
// origin/HEAD (no remote, or one added after init) the configured initial
// branch name is the only other record of a custom main branch such as trunk.
export function isDefaultBranch(root: string, branch: string): boolean {
	const remote = git(root, [
		"symbolic-ref",
		"--short",
		"refs/remotes/origin/HEAD",
	]);
	const remoteDefault = remote.ok ? remote.out.replace(/^origin\//, "") : "";
	const initial = git(root, ["config", "--get", "init.defaultBranch"]);
	const initialName = initial.ok ? initial.out : "";
	return ["main", "master", remoteDefault, initialName].includes(branch);
}

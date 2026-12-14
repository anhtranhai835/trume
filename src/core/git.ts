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
	return [configured, "main", "master", remoteDefault]
		.filter(Boolean)
		.includes(branch);
}

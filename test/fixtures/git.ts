import { execFileSync } from "node:child_process";

// Runs git with a test identity and returns its trimmed output.
export function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
		{ cwd, encoding: "utf8", stdio: "pipe" },
	).trim();
}

// EVALUATE trusts a green run only when the code has a git fingerprint.
export function commitAll(root: string): void {
	git(root, "init", "-q");
	git(root, "add", "-A");
	git(root, "commit", "-q", "--allow-empty", "-m", "seed");
}

export function headCommit(dir: string): string {
	return git(dir, "rev-parse", "HEAD");
}

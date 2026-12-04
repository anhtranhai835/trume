import { execFileSync } from "node:child_process";

// EVALUATE trusts a green run only when the code has a git fingerprint.
export function commitAll(root: string): void {
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
			{ cwd: root, stdio: "pipe" },
		);
	git("init", "-q");
	git("add", "-A");
	git("commit", "-q", "--allow-empty", "-m", "seed");
}

export function headCommit(dir: string): string {
	return execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: dir,
		encoding: "utf8",
	}).trim();
}

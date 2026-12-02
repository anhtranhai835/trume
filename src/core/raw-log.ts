import {
	appendFileSync,
	existsSync,
	mkdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SignalContext } from "./skill-signals.ts";
import { readState, stateFilePath } from "./state.ts";
import type { HookCli } from "./types.ts";

export function findProjectRoot(cwd: string): string | undefined {
	let dir = resolve(cwd);
	while (true) {
		if (
			statSync(join(dir, "trume", "project.yaml"), {
				throwIfNoEntry: false,
			})?.isFile()
		)
			return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

export function ensureRuntimeDir(rootDir: string): string {
	const logDir = join(rootDir, ".trume");
	mkdirSync(logDir, { recursive: true });
	// Machine data must never be committed, even before `trume init` adds it to
	// the project .gitignore.
	const ignore = join(logDir, ".gitignore");
	try {
		writeFileSync(ignore, "*\n", { encoding: "utf8", flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return logDir;
}

export function appendLog(rootDir: string, file: string, entry: object): void {
	const logDir = ensureRuntimeDir(rootDir);
	appendFileSync(join(logDir, file), `${JSON.stringify(entry)}\n`, "utf8");
}

// Opt-in: Claude Code and Codex already keep full transcripts, so payloads
// (file contents, tool output, prompts) are copied only when
// .trume/raw.jsonl already exists, as the labs create it to capture fixtures.
export function appendRawLog(
	rootDir: string,
	source: HookCli,
	payload: unknown,
): void {
	if (!existsSync(join(rootDir, ".trume", "raw.jsonl"))) return;
	const entry = { ts: new Date().toISOString(), source, payload };
	appendLog(rootDir, "raw.jsonl", entry);
}

export function appendHookError(
	rootDir: string,
	entry: { cli: HookCli; event: string; message: string; stack: string | null },
): void {
	appendLog(rootDir, "errors.jsonl", {
		ts: new Date().toISOString(),
		...entry,
	});
}

export function appendGuardAudit(
	rootDir: string,
	entry: SignalContext & {
		cli: HookCli;
		event: "tool-pre";
		tool: string;
		// Final decision after the gate level; `level` says why a block or a
		// question was let through (shadow) or softened (soft).
		decision: "allow" | "ask" | "block";
		level: "shadow" | "soft" | "hard";
		category: string;
		reason: string;
		command?: string;
		targets: string[];
	},
): void {
	appendAuditRow(rootDir, entry);
}

function appendAuditRow(root: string, entry: { skill?: string }): void {
	const owner = entry.skill
		? readState(stateFilePath(root)).parent?.root
		: undefined;
	const row = { ts: new Date().toISOString(), ...entry };
	appendLog(root, "audit.jsonl", row);
	if (owner && owner !== root) {
		try {
			appendLog(owner, "audit.jsonl", row);
		} catch {
			// The worktree's audit was written. A mirror failure must not
			// interrupt a review or verification state update.
		}
	}
}

export function appendTaskAudit(
	rootDir: string,
	entry:
		| (SignalContext & {
				action:
					| "reopen-test"
					| "scope-warning"
					| "worktree-start"
					| "repo-branch"
					| "worktree-merge"
					| "model-mismatch"
					| "review-pass"
					| "review-fail"
					| "verify-retry"
					| "escalation"
					| "advice"
					| "override-open"
					| "override-close"
					| "override-expired"
					| "resume"
					| "feature-start"
					| "feature-close"
					| "feature-pause"
					| "approve"
					| "characterize";
				taskId: string;
				reason: string;
				targets: string[];
		  })
		| {
				action: "overlay-no-change" | "overlay-apply";
				skill: string;
				reason: string;
		  },
): void {
	appendAuditRow(rootDir, entry);
}

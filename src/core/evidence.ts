// Evidence the agent leaves just by running the project's checks: every Bash
// run of a configured command (test, typecheck, lint, build) is logged with
// its result and output tail, without the agent calling anything.
import { stripVTControlCharacters } from "node:util";
import type { HookEvent } from "./event.ts";
import type { ProjectConfig } from "./project.ts";
import { appendLog } from "./raw-log.ts";

const checks = ["test", "typecheck", "lint", "build"] as const;
const outputLines = 40;

function shellCommand(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const command = (input as Record<string, unknown>).command;
	return typeof command === "string" ? command : undefined;
}

function outputText(output: unknown): string {
	if (typeof output === "string") return output;
	if (typeof output === "object" && output !== null) {
		const { stdout, stderr } = output as Record<string, unknown>;
		return [stdout, stderr]
			.filter((part) => typeof part === "string")
			.join("\n");
	}
	return "";
}

export function recordEvidence(
	event: HookEvent,
	projectRoot: string,
	config: ProjectConfig,
): boolean {
	if (event.kind !== "tool-post" || event.tool.kind !== "shell") return false;
	const command = shellCommand(event.tool.input);
	if (!command) return false;
	// A check counts where a command segment runs it as whole words (also
	// behind a wrapper such as `rtk bun test`), not inside a quoted string
	// (`echo "bun test"`). ponytail: splits on separators without reading
	// quotes; enough for a log, Stop runs the tests itself.
	const segments = command.split(/&&|\|\||[;|\n]/);
	const found = checks.filter((name) => {
		const configured = config.commands[name];
		if (configured === undefined) return false;
		const words = new RegExp(
			`(?:^|\\s)${configured.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`,
		);
		return segments.some((part) => words.test(part.trim()));
	});
	if (!found.length) return false;

	// Claude tells success from failure by event; Codex has no exit code.
	const { result } = event;
	const output = result.ok === false ? result.error : outputText(result.output);
	// One exit code covers the whole line. A passing `a && b` proves every
	// step passed, a failing one proves a check failed only when it ran alone
	// (`npm ci && npm test` may have failed in npm ci); anything else
	// (`;`, `|`, `||`, several checks failing together) is unknown.
	const andOnly = !/\|\||[;|\n]/.test(command.replaceAll("&&", ""));
	const verdict =
		result.ok === "unknown"
			? "unknown"
			: result.ok
				? andOnly
					? "pass"
					: "unknown"
				: andOnly && found.length === 1 && segments.length === 1
					? "fail"
					: "unknown";
	const tail = stripVTControlCharacters(output)
		.trimEnd()
		.split(/\r?\n/)
		.slice(-outputLines)
		.join("\n");
	for (const check of found) {
		appendLog(projectRoot, "evidence.jsonl", {
			ts: new Date().toISOString(),
			cli: event.cli,
			session: event.sessionId,
			check,
			command,
			result: verdict,
			output: tail,
		});
	}
	return true;
}

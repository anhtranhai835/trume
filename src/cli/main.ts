import { testCommandUsage } from "../core/foundation.ts";
import { findProjectRoot } from "../core/raw-log.ts";
import {
	ambiguousCommandPrompt,
	takeCommandPrompt,
} from "../core/user-turn.ts";
import { isHelp, runAddCli, runInitCli } from "../install/init-cli.ts";
import { trumeVersion } from "../install/install-assets.ts";
import { runUpgradeCli } from "../install/upgrade.ts";
import { renderBanner, useColor } from "./banner.ts";
import { runCommand } from "./user-commands.ts";

export async function runMain(
	args: readonly string[],
	hookInput?: string,
): Promise<void> {
	const [command, ...commandArgs] = args;
	if (
		command === undefined ||
		command === "--help" ||
		command === "-h" ||
		command === "help"
	) {
		const tty = process.stdout.isTTY;
		if (tty) console.log(`${renderBanner(useColor(tty))}\n`);
		console.log(
			[
				"Usage: trume <command>",
				"",
				"  init [--mode <mode>] [--lang <language>] [--install link|vendor|plugin] [--cli both|<host>[,<host>...]] [--execution single|multi] [--yes] [--force]",
				"  upgrade [--install link|vendor] [--cli both|<host>[,<host>...]] [--dry-run]",
				"  add taste [--cli both|<host>[,<host>...]]   Install the taste-skill website design plugin",
				"  feature, fix, next, done, approve, revise   Run workflow commands",
				"  improve, reject                Prepare or reject overlay drafts",
				"  task, docs                    Manage tasks and documents",
				"  inputs changed|digest         Inspect or authorize input digest refresh",
				`  ${testCommandUsage.slice("trume ".length)}`,
				"  status, doctor, resume        Inspect or resume a project",
				"  override, feedback, overlay   Manage gates, feedback, and overlays",
				"  help, -h, --help, --version   Show help or the version",
			].join("\n"),
		);
	} else if (command === "--version") {
		console.log(trumeVersion);
	} else if (command === "init" || command === "add") {
		const existing = isHelp(commandArgs)
			? undefined
			: findProjectRoot(process.cwd());
		let prompt: ReturnType<typeof takeCommandPrompt>;
		if (existing) {
			try {
				prompt = takeCommandPrompt(existing, [command, ...commandArgs]);
			} catch (error) {
				if (
					error instanceof Error &&
					(error as NodeJS.ErrnoException).code === ambiguousCommandPrompt
				) {
					console.error(`trume: ${error.message}`);
					process.exitCode = 2;
					return;
				}
				// Terminal setup can proceed without workflow audit attribution.
			}
		}
		const runSetup = command === "init" ? runInitCli : runAddCli;
		process.exitCode = await runSetup(commandArgs, undefined, prompt);
	} else if (command === "upgrade") {
		process.exitCode = runUpgradeCli(commandArgs);
	} else {
		await runCommand(command, commandArgs, hookInput);
	}
}

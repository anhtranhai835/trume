import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { renderBanner, useColor } from "../cli/banner.ts";
import {
	createPrompts,
	PromptCancelled,
	type PromptInput,
	type PromptOutput,
} from "../cli/select-prompt.ts";
import {
	cliSelection,
	defaultClis,
	type InstallMode,
	installModes,
	readProjectConfig,
} from "../core/project.ts";
import { findProjectRoot } from "../core/raw-log.ts";
import type { UserPrompt } from "../core/state.ts";
import { promptNotice } from "../core/user-turn.ts";
import type { HookCli } from "../hooks/types.ts";
import {
	detectInit,
	type InitOptions,
	type InitPlan,
	initModes,
	initProject,
} from "./init.ts";

const hostOptions = [
	{ label: "Claude Code + Codex", hosts: ["claude", "codex"] },
	{ label: "Claude Code", hosts: ["claude"] },
	{ label: "Codex", hosts: ["codex"] },
	{ label: "Cursor", hosts: ["cursor"] },
	{ label: "Antigravity CLI (agy)", hosts: ["agy"] },
] as const;
const hostNames = {
	claude: "Claude Code",
	codex: "Codex",
	cursor: "Cursor",
	agy: "Antigravity CLI",
} satisfies Record<HookCli, string>;
const installSteps = {
	claude: [
		["plugin", "marketplace", "add", "anhtranhai835/trume#release"],
		["plugin", "install", "trume@trume"],
	],
	codex: [
		["plugin", "marketplace", "add", "anhtranhai835/trume", "--ref", "release"],
		["plugin", "add", "trume@trume"],
	],
};
const vendorPaths = {
	claude: [".claude", "CLAUDE.md"],
	codex: [".codex", ".agents", "AGENTS.md"],
	cursor: [".cursor", ".agents", "AGENTS.md"],
	agy: [".agents", "AGENTS.md"],
} satisfies Record<HookCli, string[]>;
const modeHints = [
	"no documents yet",
	"requirement documents exist",
	"an existing codebase",
	"move an existing system in stages",
];
const executions = ["single", "multi"] as const;
const executionChoices = [
	{ label: "One agent", hint: "one agent works through every step itself" },
	{
		label: "Orchestrator",
		hint: "the main agent delegates to trume role agents and runs independent tasks in parallel, each in its own workspace",
	},
];
const languages = ["English", "Vietnamese", "Other…"];
const projectModes = ["link", "vendor"] as const;
const installChoices = [
	{
		label: "link",
		hint: "references the global trume install; each developer installs trume",
	},
	{
		label: "vendor",
		hint: "copies trume into the project; teammates need only Node",
	},
];

export function printFilePlan(
	plan: InitPlan,
	print: (line: string) => void,
): void {
	print("\nProject files");
	for (const { path, remote } of plan.clone ?? [])
		print(`  Clone  ${path} ← ${remote}`);
	for (const path of plan.write) print(`  Write  ${path}`);
	for (const path of plan.keep) print(`  Keep   ${path}`);
	for (const path of plan.remove) print(`  Remove ${path}`);
}

// One line for interactive init: files per top folder, not every path.
export function summarizeFilePlan(plan: InitPlan): string {
	const groups = new Map<string, number>();
	for (const path of plan.write) {
		const top = path.includes("/") ? `${path.split("/")[0]}/` : path;
		groups.set(top, (groups.get(top) ?? 0) + 1);
	}
	const parts = [...groups].map(([top, count]) =>
		top.endsWith("/") ? `${top} ${count}` : top,
	);
	const removes = plan.remove.length
		? `, remove ${plan.remove.length} old files`
		: "";
	const clones = plan.clone?.length
		? ` It clones ${plan.clone.map(({ path, remote }) => `${path} from ${remote}`).join(", ")}.`
		: "";
	const summary =
		plan.write.length || removes
			? `\ntrume will write ${plan.write.length} files${parts.length ? ` (${parts.join(", ")})` : ""}${removes}.${clones}`
			: clones
				? `\n${clones.trim()}`
				: "\nEverything is already set up.";
	return plan.workspace ? `${summary} ${plan.workspace}` : summary;
}

type CommandResult =
	| { ok: true; stdout: string }
	| { ok: false; reason: string };
type PluginRuntime = {
	find: (name: HookCli, root: string) => string | undefined;
	codexInstalled: () => boolean;
	run: (
		command: string,
		args: string[],
		root: string,
	) => Promise<CommandResult>;
};

const windows = () => process.platform === "win32";

function findCommand(name: HookCli, root: string): string | undefined {
	const extensions = windows()
		? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
				.split(";")
				.filter((ext) => /^\.(com|exe|bat|cmd)$/i.test(ext))
		: [""];
	for (const entry of process.env.PATH?.split(delimiter) ?? []) {
		if (!entry) continue;
		for (const ext of extensions) {
			const path = resolve(
				root,
				entry.replace(/^"(.*)"$/, "$1"),
				`${name}${ext}`,
			);
			try {
				accessSync(path, constants.X_OK);
				if (statSync(path).isFile()) return path;
			} catch {
				// Continue searching PATH.
			}
		}
	}
}

function runCommand(
	command: string,
	args: string[],
	cwd: string,
): Promise<CommandResult> {
	return new Promise((resolveResult) => {
		const shim = windows() && /\.(cmd|bat)$/i.test(command);
		// cmd.exe is required for Windows npm shims. Only fixed plugin arguments
		// enter the command string. Pass the quoted executable path via the environment.
		const file = shim ? (process.env.ComSpec ?? "cmd.exe") : command;
		const argv = shim
			? [
					"/d",
					"/v:off",
					"/s",
					"/c",
					`""%TRUME_PLUGIN_EXECUTABLE%" ${args.join(" ")}"`,
				]
			: args;
		const env = shim
			? { ...process.env, TRUME_PLUGIN_EXECUTABLE: command }
			: process.env;
		const child = execFile(
			file,
			argv,
			{ cwd, env, windowsHide: true, windowsVerbatimArguments: shim },
			(error, stdout) => {
				if (error) {
					const reason =
						typeof error.code === "number"
							? `exit code ${error.code}`
							: (error.code ?? error.signal ?? "could not run the command");
					resolveResult({ ok: false, reason });
				} else resolveResult({ ok: true, stdout });
			},
		);
		child.stdin?.end();
	});
}

const localPlugins: PluginRuntime = {
	find: findCommand,
	codexInstalled: () =>
		existsSync(join(homedir(), ".codex/plugins/cache/trume/trume")),
	run: runCommand,
};

async function setupPlugins(
	root: string,
	install: InstallMode,
	hosts: readonly HookCli[],
	commands: Record<HookCli, string | undefined>,
	plugins: PluginRuntime,
	confirm: ReturnType<typeof createPrompts>["confirm"],
	print: (line: string) => void,
): Promise<boolean> {
	let ok = true;
	try {
		for (const host of hosts) {
			// Only Claude Code and Codex install trume as a plugin.
			if (host !== "claude" && host !== "codex") continue;
			const command = commands[host];
			const name = hostNames[host];
			const run = (args: string[]): Promise<CommandResult> =>
				command
					? plugins.run(command, args, root)
					: Promise.resolve({
							ok: false,
							reason: `${name} is missing from PATH`,
						});
			const installed =
				host === "codex"
					? plugins.codexInstalled()
					: await run(["plugin", "list"]).then(
							(result) => result.ok && result.stdout.includes("trume@trume"),
						);
			if (install !== "plugin" && !installed) continue;
			if (install !== "plugin") {
				print(
					`This project already provides trume hooks and skills for ${name}.`,
				);
				if (!(await confirm(`Uninstall the trume plugin for ${name}?`, true)))
					continue;
				if (host === "codex") {
					print(
						"The Codex plugin remains installed. An agent with CLI access can remove it with codex plugin remove trume@trume.",
					);
					continue;
				}
			} else if (installed) {
				print(`✓ The trume plugin for ${name} is installed.`);
				continue;
			} else if (
				!(await confirm(`Install the trume plugin for ${name} now?`, true))
			) {
				continue;
			}
			const steps =
				install === "plugin"
					? installSteps[host]
					: [["plugin", "uninstall", "trume@trume"]];
			if (!(await runSteps(host, steps, run, print))) ok = false;
		}
	} catch (error) {
		if (!(error instanceof PromptCancelled)) throw error;
		print("Plugin setup skipped.");
	}
	return ok;
}

// Prints each command and its outcome; returns false when any step failed.
async function runSteps(
	host: HookCli,
	steps: readonly (readonly string[])[],
	run: (args: string[]) => Promise<CommandResult>,
	print: (line: string) => void,
): Promise<boolean> {
	let ok = true;
	for (const args of steps) {
		const display = `${host} ${args.join(" ")}`;
		print(`> ${display}`);
		const result = await run([...args]);
		if (result.ok) {
			print(`✓ ${display} succeeded.`);
			continue;
		}
		ok = false;
		print(
			`✗ ${display} failed (${result.reason}). Retry from a session with CLI access:`,
		);
		print(`  ${display}`);
	}
	return ok;
}

// Third-party plugins trume can install next to itself (`trume add <name>`).
const companions = {
	taste: {
		about:
			"taste-skill: website design skill with a real-browser finish gate (MIT, https://github.com/Leonxlnx/taste-skill)",
		steps: {
			claude: [
				["plugin", "marketplace", "add", "Leonxlnx/taste-skill"],
				["plugin", "install", "taste-skill@taste-skill"],
			],
			codex: [
				["plugin", "marketplace", "add", "Leonxlnx/taste-skill"],
				["plugin", "add", "taste-skill@taste-skill"],
			],
		},
	},
} as const;

export async function runAddCli(
	args: readonly string[],
	{
		root = process.cwd(),
		stdout = process.stdout,
		stderr = process.stderr,
		plugins = localPlugins,
	}: Partial<Omit<InitTerminal, "stdin">> = {},
	prompt?: UserPrompt,
): Promise<number> {
	const name = args[0] as keyof typeof companions | undefined;
	const companion = name && Object.hasOwn(companions, name) && companions[name];
	const usage = `Usage: trume add <${Object.keys(companions).join("|")}> [--cli both|<host>[,<host>...]]\n`;
	if (isHelp(args)) {
		stdout.write(usage);
		return 0;
	}
	const problem = argProblem(args.slice(1), ["--cli"], []);
	if (!companion || problem) {
		stderr.write(`${problem ? `${problem}\n` : ""}${usage}`);
		return 2;
	}
	// --cli codex and --cli=codex, like trume init.
	const cliIndex = args.indexOf("--cli");
	const cli =
		args.find((arg) => arg.startsWith("--cli="))?.slice("--cli=".length) ??
		(cliIndex >= 0 ? (args[cliIndex + 1] ?? "") : undefined);
	let hosts: readonly HookCli[] | undefined =
		cli === undefined ? undefined : cliSelection(cli);
	if (cli !== undefined && !hosts) {
		stderr.write(
			"--cli must be both or a comma-separated list of claude, codex, cursor and agy.\n",
		);
		return 2;
	}
	const project = findProjectRoot(root);
	if (!hosts && project) {
		try {
			hosts = readProjectConfig(project).clis;
		} catch {}
	}
	// Companion plugins exist for Claude Code and Codex only.
	const supported = (hosts ?? defaultClis).filter(
		(host) => host === "claude" || host === "codex",
	);
	if (!supported.length) {
		stderr.write(
			"Companion plugins need Claude Code or Codex, and this project uses neither. Nothing was installed.\n",
		);
		return 1;
	}
	const print = (line: string) => stdout.write(`${line}\n`);
	print(`Installing ${companion.about}`);
	print(
		"Each CLI clones the plugin repository (about 100 MB); this can take several minutes.",
	);
	let ok = true;
	for (const host of supported) {
		const command = plugins.find(host, root);
		const run = (runArgs: string[]): Promise<CommandResult> =>
			command
				? plugins.run(command, runArgs, root)
				: Promise.resolve({
						ok: false,
						reason: `${hostNames[host]} is missing from PATH`,
					});
		if (!(await runSteps(host, companion.steps[host], run, print))) ok = false;
	}
	if (ok) print("Restart Claude Code or Codex to load the new plugin.");
	if (ok && project && prompt)
		print(
			promptNotice(
				project,
				"add",
				`trume: installed ${companion.about}`,
				prompt,
			),
		);
	return ok ? 0 : 1;
}

export const isHelp = (args: readonly string[]) =>
	args.some((arg) => arg === "--help" || arg === "-h");

// The first problem with the flags: an unknown one, a value flag with no
// value (or another flag as its value) or a repeated flag. A typo or
// --dry-run never runs a command that writes files.
function argProblem(
	args: readonly string[],
	valueFlags: readonly string[],
	switches: readonly string[],
): string | undefined {
	const seen = new Set<string>();
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		const flag = arg.split("=", 1)[0] ?? arg;
		if (switches.includes(arg) || valueFlags.includes(flag)) {
			if (seen.has(flag)) return `${flag} is given twice.`;
			seen.add(flag);
		}
		if (switches.includes(arg)) continue;
		if (!valueFlags.includes(flag)) return `Unknown option ${arg}.`;
		const value = arg === flag ? args[++index] : arg.slice(flag.length + 1);
		if (!value?.trim() || value.startsWith("-"))
			return `${flag} needs a value.`;
	}
}

const initUsage =
	"Usage: trume init [--mode <mode>] [--lang <language>] [--install link|vendor|plugin] [--cli both|<host>[,<host>...]] [--execution single|multi] [--yes] [--force]\n";

type InitTerminal = {
	root: string;
	stdin: PromptInput;
	stdout: PromptOutput;
	stderr: PromptOutput;
	plugins?: PluginRuntime;
};

export async function runInitCli(
	args: readonly string[],
	{ root: cwd, stdin, stdout, stderr, plugins = localPlugins }: InitTerminal = {
		root: process.cwd(),
		stdin: process.stdin,
		stdout: process.stdout,
		stderr: process.stderr,
	},
	prompt?: UserPrompt,
): Promise<number> {
	const value = (name: string) => {
		const assignment = args.find((arg) => arg.startsWith(`${name}=`));
		if (assignment !== undefined) return assignment.slice(name.length + 1);
		const index = args.indexOf(name);
		return index >= 0 ? (args[index + 1] ?? "") : undefined;
	};
	if (isHelp(args)) {
		stdout.write(initUsage);
		return 0;
	}
	const problem = argProblem(
		args,
		["--mode", "--lang", "--install", "--execution", "--cli"],
		["--yes", "--force"],
	);
	if (problem !== undefined) {
		stderr.write(`${problem}\n${initUsage}`);
		return 2;
	}
	let mode = value("--mode") as InitOptions["mode"] | undefined;
	if (mode !== undefined && !initModes.includes(mode)) {
		stderr.write(`--mode must be ${initModes.join(" or ")}.\n`);
		return 2;
	}
	let language = value("--lang");
	let install = value("--install") as InstallMode | undefined;
	if (install !== undefined && !installModes.includes(install)) {
		stderr.write(`--install must be ${installModes.join(" or ")}.\n`);
		return 2;
	}
	let execution = value("--execution") as InitOptions["execution"];
	if (execution !== undefined && !executions.includes(execution)) {
		stderr.write("--execution must be single or multi.\n");
		return 2;
	}
	const cli = value("--cli");
	let selected = cli === undefined ? undefined : cliSelection(cli);
	if (cli !== undefined && !selected) {
		stderr.write(
			"--cli must be both or a comma-separated list of claude, codex, cursor and agy.\n",
		);
		return 2;
	}
	let savedClis: readonly HookCli[] = defaultClis;
	const hosts = () => selected ?? savedClis;
	const color = useColor(stdout.isTTY);
	const print = (line: string) => stdout.write(`${line}\n`);
	const warn = (line: string) => (color ? `\x1b[33m${line}\x1b[0m` : line);
	let finishPlugins: (() => Promise<boolean>) | undefined;
	const options = (): InitOptions => ({
		mode: mode ?? "idea",
		language: language ?? "English",
		force: args.includes("--force"),
		install: install ?? "link",
		reuseConfig: true,
		clis: selected,
		execution: execution ?? "single",
	});
	try {
		const existingRoot = findProjectRoot(cwd);
		const root = existingRoot ?? cwd;
		if (existingRoot) {
			// A re-run keeps every setting the user did not pass again.
			const config = readProjectConfig(root);
			mode ??= initModes.find((saved) => saved === config.mode);
			language ??= config.language;
			install ??= config.install;
			execution ??= config.execution;
			savedClis = config.clis;
		}
		if (!args.includes("--yes") && stdin.isTTY && stdout.isTTY) {
			const { select, input, confirm } = createPrompts(stdin, stdout, color);
			print(renderBanner(color));
			const { location, tests, gitWarning } = detectInit(root);
			print(`\nFolder: ${root}`);
			print(location);
			if (gitWarning) print(warn(gitWarning));
			print(
				tests.length
					? `Test command${tests.length === 1 ? "" : "s"}: ${tests.join(", ")}`
					: "No test command found.",
			);
			if (!existingRoot && mode === undefined) {
				const choices = initModes.map((label, index) => ({
					label,
					hint: modeHints[index],
				}));
				mode =
					initModes[await select("Where does the project start?", choices, 0)];
			}
			if (!existingRoot && language === undefined) {
				const choice = await select(
					"Which language do you and the AI chat in?",
					languages.map((label) => ({ label })),
					0,
				);
				language =
					choice === 2
						? await input("Which language?", "English")
						: languages[choice];
			}
			if (install === undefined) {
				install =
					projectModes[
						await select(
							"How should trume be installed in this project?",
							installChoices,
							0,
						)
					];
			}
			const commands = {
				claude: plugins.find("claude", root),
				codex: plugins.find("codex", root),
				cursor: undefined,
				agy: undefined,
			};
			const found = hostOptions.findIndex(
				(option) => option.hosts.join(",") === savedClis.join(","),
			);
			const initial = Math.max(found, 0);
			// A saved list the menu does not offer becomes its first choice.
			const choices: readonly { label: string; hosts: readonly HookCli[] }[] =
				found >= 0
					? hostOptions
					: [
							{
								label: savedClis.map((host) => hostNames[host]).join(" + "),
								hosts: savedClis,
							},
							...hostOptions,
						];
			if (!selected) {
				const choice = await select(
					"Which CLIs should trume set up?",
					choices,
					initial,
				);
				if (!existingRoot || choice !== initial)
					selected = [...(choices[choice]?.hosts ?? savedClis)];
			}
			if (!existingRoot && execution === undefined) {
				execution =
					executions[
						await select("How should the work run?", executionChoices, 0)
					];
			}
			const plan = initProject(root, { ...options(), dryRun: true });
			print(summarizeFilePlan(plan));
			if (!(await confirm("Set up trume here?", true))) return 0;
			finishPlugins = () =>
				setupPlugins(
					root,
					install ?? "link",
					hosts(),
					commands,
					plugins,
					confirm,
					print,
				);
		}
		const done = initProject(root, options());
		print(done.join("\n"));
		// A repo that could not be cloned fails init; a re-run retries it.
		const missingRepo = done.some(
			(line) =>
				line.startsWith("✗ could not clone") || line.startsWith("✗ repo "),
		);
		const pluginsOk = (await finishPlugins?.()) ?? true;
		if (hosts().includes("codex"))
			print("In Codex, run /hooks once and trust the trume hooks.");
		if (!install || install === "link")
			print(
				"Teammates: npm install -g @anhtranhai835/trume, then trume init in their clone.",
			);
		if (install === "vendor")
			print(
				`Commit trume/vendor and ${hosts()
					.flatMap((host) => vendorPaths[host])
					.filter((path, index, all) => all.indexOf(path) === index)
					.join(", ")} so teammates need only Node 22.`,
			);
		if (prompt)
			print(promptNotice(root, "init", "trume: initialized project", prompt));
		// Repeated at the end: with --yes it is the only place it shows.
		const { gitWarning } = detectInit(root);
		if (gitWarning) print(warn(gitWarning));
		const next = `Open ${hosts()
			.map((host) => hostNames[host])
			.join(
				" or ",
			)} here and say what you want to build, for example "Start a feature: outpatient reception".`;
		print(color ? `\x1b[1m${next}\x1b[0m` : next);
		return missingRepo || !pluginsOk ? 1 : 0;
	} catch (error) {
		if (error instanceof PromptCancelled) {
			print("Init cancelled.");
			return 130;
		}
		stderr.write(
			`trume init: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return 1;
	}
}

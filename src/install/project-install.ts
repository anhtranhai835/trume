import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import claudeHooks from "../../plugin/hooks/hooks-claude.json" with {
	type: "json",
};
import codexHooks from "../../plugin/hooks/hooks-codex.json" with {
	type: "json",
};
import {
	isProjectSkillPath,
	skillIgnore,
	skillIgnores,
	vendorDir,
} from "../core/install-paths.ts";
import type { InstallMode, ProjectConfig } from "../core/project.ts";
import { writeAtomic } from "../core/state.ts";
import { renderWorkflow, skillTable, workflowFile } from "../core/workflow.ts";
import type { HookCli } from "../hooks/types.ts";
import {
	installDigest,
	linkSkillInventory,
	localProjectFile,
	planAssets,
	readInstallInventory,
	removeInstallFiles,
	vendorEntry,
	vendorManifest,
} from "./install-assets.ts";

const taskInventory = ".trume/task-install.json";
const nativeFiles = {
	claude: { settings: ".claude/settings.json", guide: "CLAUDE.md" },
	codex: {
		settings: ".codex/hooks.json",
		guide: "AGENTS.md",
	},
};
export const installSettingsPaths = (clis: readonly HookCli[]) => [
	...clis.flatMap((cli) => Object.values(nativeFiles[cli])),
	".gitignore",
];

function taskInstallFiles(root: string) {
	return readInstallInventory(
		root,
		taskInventory,
		(path) =>
			installSettingsPaths(["claude", "codex"]).includes(path) ||
			path === linkSkillInventory ||
			path === claudePermissionInventory ||
			isProjectSkillPath(path),
	);
}

function trackTaskInstall(
	root: string,
	written: ReadonlyMap<string, string | Buffer>,
	previous: Record<string, string>,
) {
	for (const [path, bytes] of written) {
		if (!path.startsWith("trume/")) previous[path] = installDigest(bytes);
	}
	writeProjectFile(
		root,
		taskInventory,
		`${JSON.stringify(previous, null, 2)}\n`,
	);
}

export function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export function writeProjectFile(
	root: string,
	path: string,
	content: string | Buffer,
): void {
	const file = localProjectFile(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeAtomic(file, content);
}

type CommandHook = { type: string; command?: string };
type HookGroup = { matcher?: string; hooks: CommandHook[] };
type HookSettings = { hooks?: Record<string, HookGroup[]> };
function readSettings<T>(
	root: string,
	path: string,
	operation: string,
	keepInvalid = false,
): [T, string | undefined] {
	const text = readText(localProjectFile(root, path));
	if (text === undefined) return [{} as T, text];
	try {
		const value = JSON.parse(text);
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error("expected a JSON object");
		return [value, text];
	} catch {
		if (keepInvalid) return [{} as T, undefined];
		throw new Error(
			`${path} is not valid JSON; fix it, then run trume ${operation} again`,
		);
	}
}

function projectCommand(
	cli: HookCli,
	install: Exclude<InstallMode, "plugin">,
): string {
	const command = `trume hook ${cli} --from project`;
	if (install === "link") return command;
	if (cli === "claude")
		return `node "$CLAUDE_PROJECT_DIR/${vendorEntry}" hook claude --from project`;
	return `node -e "const p=require('node:path'),f=require('node:fs');let d=process.cwd();for(;;){const s=p.join(d,'${vendorEntry}');if(f.existsSync(s)){const r=require('node:child_process').spawnSync(process.execPath,[s,...'${command}'.split(' ').slice(1)],{stdio:'inherit'});process.exit(r.status??1)}const u=p.dirname(d);if(u===d)process.exit(0);d=u}"`;
}

function projectHooks(
	settings: HookSettings,
	cli: HookCli,
	install?: Exclude<InstallMode, "plugin">,
) {
	const existing = settings.hooks ?? {};
	const bundled = install
		? cli === "claude"
			? claudeHooks.hooks
			: codexHooks.hooks
		: {};
	const command = install ? projectCommand(cli, install) : undefined;
	const ownedCommands = new Set([
		projectCommand(cli, "link"),
		projectCommand(cli, "vendor"),
	]);
	return Object.fromEntries(
		[...new Set([...Object.keys(existing), ...Object.keys(bundled)])].flatMap(
			(event) => {
				const user = (existing[event] ?? []).flatMap((group) => {
					const hooks = group.hooks.filter(
						(hook) => !ownedCommands.has(hook.command?.trim() ?? ""),
					);
					if (hooks.length === group.hooks.length) return [group];
					return hooks.length ? [{ ...group, hooks }] : [];
				});
				const project = Object.hasOwn(bundled, event)
					? ((bundled as Record<string, HookGroup[]>)[event]?.map((group) => ({
							...group,
							hooks: group.hooks.map((hook) => ({ ...hook, command })),
						})) ?? [])
					: [];
				return user.length || project.length
					? [[event, [...user, ...project]]]
					: [];
			},
		),
	);
}

// The user's hooks plus trume's project hooks; a plugin install keeps only
// the user's, since the plugin registers trume's.
function withProjectHooks<T extends HookSettings>(
	settings: T,
	cli: HookCli,
	install: InstallMode,
): T {
	const hooks = projectHooks(
		settings,
		cli,
		install === "plugin" ? undefined : install,
	);
	const next = { ...settings };
	if (Object.keys(hooks).length) next.hooks = hooks;
	else delete next.hooks;
	return next;
}

function cliGuide(install: InstallMode): string {
	return install === "vendor"
		? `Run trume CLI commands from the project root with \`node ${vendorEntry}\`.`
		: install === "plugin"
			? "If trume is missing from PATH, run the active plugin's bundled dist/trume.js with Node."
			: "";
}

function trumeBlock(language: string, install: InstallMode): string {
	return [
		"<!-- BEGIN trume -->",
		"## trume",
		"",
		"Use the trume session context to continue the open step. Read `trume/WORKFLOW.md` when you need the workflow rules.",
		"Run trume commands yourself. Ask for user decisions in plain words.",
		...(cliGuide(install) ? [cliGuide(install)] : []),
		"",
		...skillTable(install),
		"For these steps use the trume skill listed; it is written for this project's files and checks.",
		"",
		"- State assumptions and ask when unclear.",
		"- Write the minimum code that meets the REQs, with nothing speculative.",
		"- Make surgical changes and touch only what the task needs.",
		"- Define the check first (a red test), then loop until it passes.",
		`Always reply to the user in ${language}, even when they write in another language. Write every md file in English.`,
		"<!-- END trume -->",
	].join("\n");
}

const markedBlock = /<!-- BEGIN trume -->[\s\S]*?<!-- END trume -->/;

function withBlock(current: string | undefined, block: string): string {
	if (current === undefined) return `${block}\n`;
	if (markedBlock.test(current))
		return current.replace(markedBlock, () => block);
	return `${current.trimEnd()}\n\n${block}\n`;
}

function gitignore(
	current: string | undefined,
	install: InstallMode,
	clis: readonly HookCli[],
	dropped: readonly HookCli[],
): string | undefined {
	let next = current;
	// Only link keeps git-ignored skill copies.
	const retire = install !== "link" ? skillIgnores : dropped.map(skillIgnore);
	if (retire.length && next)
		next = next
			.split(/(?<=\n)/)
			.filter((line) => !retire.includes(line.trimEnd()))
			.join("");
	const lines = next?.split(/\r?\n/) ?? [];
	const add = [
		...(lines.some((line) => /^\/?\.trume\/?$/.test(line)) ? [] : [".trume/"]),
		...(install === "link"
			? clis.map(skillIgnore).filter((line) => !lines.includes(line))
			: []),
	];
	if (!add.length) return next;
	return `${next ? `${next.trimEnd()}\n` : ""}${add.join("\n")}\n`;
}

// The install mode the files on disk come from. project.yaml can be edited by
// hand before an upgrade, so its value is only the fallback.
export function installedMode(root: string, saved: InstallMode): InstallMode {
	if (
		existsSync(join(root, vendorDir, "package.json")) ||
		existsSync(join(root, vendorManifest))
	)
		return "vendor";
	const linked = skillIgnores.some((pattern) => {
		const dir = join(root, pattern.split("/trume-*")[0] ?? "");
		try {
			return readdirSync(dir).some(
				(name) =>
					name.startsWith("trume-") &&
					existsSync(join(dir, name, ".trume-version")),
			);
		} catch {
			return false;
		}
	});
	return linked ? "link" : saved;
}

export function planProjectInstall(
	root: string,
	config: ProjectConfig,
	previous: InstallMode,
	language: string,
	operation: "init" | "upgrade",
	dropped: readonly HookCli[] = [],
) {
	const { install, clis } = config;
	const write = new Map<string, string | Buffer>();
	const remove = new Map<string, string>();
	const keep: string[] = [];
	const add = (
		path: string,
		current: string | undefined,
		next: string | undefined,
	) => {
		if (next !== undefined && next !== current) write.set(path, next);
		else keep.push(path);
	};
	for (const cli of clis) {
		const path = nativeFiles[cli].settings;
		const [settings, current] = readSettings<HookSettings>(
			root,
			path,
			operation,
		);
		// A plugin install brings its own hooks: do not create the project file.
		if (install !== "plugin" || current !== undefined)
			add(
				path,
				current,
				`${JSON.stringify(withProjectHooks(settings, cli, install), null, 2)}\n`,
			);
	}
	const block = trumeBlock(language, install);
	for (const cli of clis) {
		const file = nativeFiles[cli].guide;
		const current = readText(localProjectFile(root, file));
		add(file, current, withBlock(current, block));
	}
	for (const cli of dropped) {
		const { settings, guide } = nativeFiles[cli];
		const [value, current] = readSettings<HookSettings>(
			root,
			settings,
			operation,
			true,
		);
		if (current !== undefined) {
			const hooks = projectHooks(value, cli);
			const next = { ...value };
			if (JSON.stringify(hooks) !== JSON.stringify(value.hooks ?? {})) {
				if (Object.keys(hooks).length) next.hooks = hooks;
				else delete next.hooks;
			}
			if (JSON.stringify(next) !== JSON.stringify(value)) {
				if (Object.keys(next).length)
					write.set(settings, `${JSON.stringify(next, null, 2)}\n`);
				else remove.set(settings, installDigest(current));
			}
		}
		const text = readText(localProjectFile(root, guide));
		if (text !== undefined && markedBlock.test(text)) {
			const rest = text.replace(markedBlock, "");
			if (rest.trim()) write.set(guide, rest);
			else remove.set(guide, installDigest(text));
		}
	}
	add(
		workflowFile,
		readText(join(root, workflowFile)),
		renderWorkflow(config, cliGuide(install)),
	);
	const ignore = readText(join(root, ".gitignore"));
	add(".gitignore", ignore, gitignore(ignore, install, clis, dropped));

	const assets = planAssets(root, install, previous, operation, clis, dropped);
	// Finish writing the runtime before publishing any new hook commands.
	return {
		write: new Map<string, string | Buffer>([...assets.write, ...write]),
		keep: [...keep, ...assets.keep],
		remove: new Map([...assets.remove, ...remove]),
	};
}

export function refreshLinkSkills(
	root: string,
	clis: readonly HookCli[],
): string | undefined {
	const { write, remove } = planAssets(root, "link", "link", "refresh", clis);
	if (!write.size && !remove.size) return undefined;
	for (const [path, content] of write) writeProjectFile(root, path, content);
	const removed = removeInstallFiles(root, remove);
	const inventory = taskInstallFiles(root);
	if (inventory) {
		for (const path of removed) delete inventory[path];
		trackTaskInstall(root, write, inventory);
	}
	return "trume: refreshed project skills.";
}

export function setupTaskWorkspaceInstall(
	root: string,
	config: ProjectConfig,
): void {
	if (config.install === "plugin") return;
	// The source copy excludes installed artifacts. Set up a fresh runtime at
	// the task workspace root so the project hooks still run in the new session.
	const plan = planProjectInstall(
		root,
		config,
		"plugin",
		config.language ?? "English",
		"init",
	);
	trackTaskInstall(root, plan.write, {});
	for (const [path, content] of plan.write)
		writeProjectFile(root, path, content);
}

export function removeTaskWorkspaceInstall(root: string): void {
	const inventory = taskInstallFiles(root);
	if (inventory) removeInstallFiles(root, new Map(Object.entries(inventory)));
}

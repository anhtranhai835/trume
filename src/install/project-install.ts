import { isUtf8 } from "node:buffer";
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
import { type HookCli, hookClis } from "../hooks/types.ts";
import {
	installDigest,
	linkSkillInventory,
	localProjectFile,
	planAssets,
	readAsset,
	readInstallInventory,
	removeInstallFiles,
	vendorEntry,
	vendorManifest,
} from "./install-assets.ts";

const taskInventory = ".trume/task-install.json";
const nativeFiles = {
	claude: { settings: ".claude/settings.json", guide: "CLAUDE.md" },
	codex: { settings: ".codex/hooks.json", guide: "AGENTS.md" },
	cursor: { settings: ".cursor/hooks.json", guide: "AGENTS.md" },
	agy: { settings: ".agents/hooks.json", guide: "AGENTS.md" },
} satisfies Record<HookCli, { settings: string; guide: string }>;
export const installSettingsPaths = (clis: readonly HookCli[]) => [
	...new Set(clis.flatMap((cli) => Object.values(nativeFiles[cli]))),
	".gitignore",
];

// Cursor project hooks: https://cursor.com/docs/hooks
// Cursor drops a stop hook's follow-up after five in one conversation, which is
// less than two tasks need. trume limits its own repeats.
const cursorEvents: Record<string, { timeout?: number; loop_limit?: null }> = {
	sessionStart: {},
	beforeSubmitPrompt: {},
	preToolUse: {},
	subagentStart: {},
	subagentStop: {},
	stop: { timeout: 600, loop_limit: null },
	sessionEnd: {},
};
// agy workspace hooks: https://antigravity.google/docs/hooks
const agyGroup = "trume";
const agyToolMatcher =
	"run_command|write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content|view_file|read_file|grep_search";
function agyHooks(command: string) {
	const hook = (timeout?: number) => [
		{ type: "command", command, ...(timeout && { timeout }) },
	];
	return {
		SessionStart: hook(),
		PreInvocation: hook(),
		PreToolUse: [{ matcher: agyToolMatcher, hooks: hook() }],
		PostToolUse: [{ matcher: "ask_question|invoke_subagent", hooks: hook() }],
		Stop: hook(600),
	};
}

export function taskInstallFiles(root: string) {
	return readInstallInventory(
		root,
		taskInventory,
		(path) =>
			installSettingsPaths(hookClis).includes(path) ||
			path === linkSkillInventory ||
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

// Text of a file the user owns, read to be written back. Decoding other
// encodings as UTF-8 would destroy their characters.
export function readUserText(
	root: string,
	path: string,
	operation: string,
	file = join(root, path),
): string | undefined {
	const text = readText(file);
	if (text !== undefined && !isUtf8(readFileSync(file)))
		throw new Error(
			`${path} is not UTF-8 text. Save it again with UTF-8 encoding in your editor, then run trume ${operation} again`,
		);
	return text;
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
	const bytes = readAsset(root, path, keepInvalid);
	if (bytes === undefined) return [{} as T, undefined];
	const text = bytes.toString("utf8");
	try {
		if (!isUtf8(bytes)) throw new Error("expected UTF-8 text");
		const value = JSON.parse(text.replace(/^\uFEFF/, ""));
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error("expected a JSON object");
		return [value, text];
	} catch {
		if (keepInvalid) return [{} as T, undefined];
		throw new Error(
			`${path} is not valid JSON in UTF-8; fix it, then run trume ${operation} again`,
		);
	}
}

function projectCommand(
	cli: HookCli,
	install: Exclude<InstallMode, "plugin">,
): string {
	const command = `trume hook ${cli} --from project`;
	if (install === "link") return command;
	// Claude Code runs hooks in PowerShell when Git Bash is missing, where
	// $CLAUDE_PROJECT_DIR is not the environment variable.
	if (cli === "claude")
		return `node -e "process.exitCode=require('node:child_process').spawnSync(process.execPath,[require('node:path').join(process.env.CLAUDE_PROJECT_DIR,'${vendorEntry}'),...'${command}'.split(' ').slice(1)],{stdio:'inherit'}).status??1"`;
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
		// Up to 1.0.2.
		`node "$CLAUDE_PROJECT_DIR/${vendorEntry}" hook claude --from project`,
	]);
	return Object.fromEntries(
		[...new Set([...Object.keys(existing), ...Object.keys(bundled)])].flatMap(
			(event) => {
				const groups = existing[event] ?? [];
				if (
					!Array.isArray(groups) ||
					groups.some((group) => !Array.isArray(group?.hooks))
				)
					throw new Error(
						`${nativeFiles[cli].settings} has a ${event} entry without a hooks list. Fix or remove it, then run trume again`,
					);
				const user = groups.flatMap((group) => {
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

type CursorSettings = {
	version?: number;
	hooks?: Record<string, { command?: string; timeout?: number }[]>;
};

function cursorProjectHooks(
	settings: CursorSettings,
	install?: Exclude<InstallMode, "plugin">,
): CursorSettings {
	const owned = new Set([
		projectCommand("cursor", "link"),
		projectCommand("cursor", "vendor"),
	]);
	const command = install && projectCommand("cursor", install);
	const existing = settings.hooks ?? {};
	const hooks = Object.fromEntries(
		[
			...new Set([
				...Object.keys(existing),
				...(command ? Object.keys(cursorEvents) : []),
			]),
		].flatMap((event) => {
			const entries = [
				...(existing[event] ?? []).filter(
					(hook) => !owned.has(hook.command?.trim() ?? ""),
				),
				...(command && Object.hasOwn(cursorEvents, event)
					? [{ command, ...cursorEvents[event] }]
					: []),
			];
			return entries.length ? [[event, entries]] : [];
		}),
	);
	const next = { ...settings };
	if (Object.keys(hooks).length) next.hooks = hooks;
	else delete next.hooks;
	if (next.hooks) next.version ??= 1;
	else delete next.version;
	return next;
}

// The user's hooks plus trume's project hooks; a plugin install keeps only
// the user's, since the plugin registers trume's.
function withProjectHooks<T extends HookSettings>(
	settings: T,
	cli: HookCli,
	install: InstallMode,
): T {
	const mode = install === "plugin" ? undefined : install;
	if (cli === "cursor")
		return cursorProjectHooks(settings as CursorSettings, mode) as T;
	if (cli === "agy") {
		// trume owns its named hook group in .agents/hooks.json.
		const next: Record<string, unknown> = { ...settings };
		if (mode) next[agyGroup] = agyHooks(projectCommand("agy", mode));
		else delete next[agyGroup];
		return next as T;
	}
	const hooks = projectHooks(settings, cli, mode);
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

// A marker is a whole line: prose that names one is the user's text.
const markerLine = /(?<=^\uFEFF?)<!-- (BEGIN|END) trume -->(?=[ \t]*$)/gm;
const markedBlock =
	/(?<=^\uFEFF?)<!-- BEGIN trume -->[ \t]*$[\s\S]*?^<!-- END trume -->(?=[ \t]*$)/m;

// An unpaired marker does not say where trume's text ends, so replacing up to
// the next one could take the user's text with it.
function hasBlock(path: string, text: string, operation: string): boolean {
	const markers = [...text.matchAll(markerLine)].map(([, name]) => name);
	if (!/^(?:BEGIN END ?)*$/.test(markers.join(" ")))
		throw new Error(
			`${path} has a <!-- BEGIN trume --> or <!-- END trume --> line without its pair. Restore the missing line or delete the marker, then run trume ${operation} again`,
		);
	return markers.length > 0;
}

const allBlocks = new RegExp(markedBlock.source, "gm");

function withoutBlocks(text: string): string {
	let rest = text;
	for (const [block] of text.matchAll(allBlocks)) {
		const at = rest.indexOf(block);
		const before = rest.slice(0, at);
		const after = rest.slice(at + block.length);
		const eol = before.endsWith("\r\n\r\n") ? "\r\n" : "\n";
		// Installing put a blank line before the block and ended its last line.
		rest = after.trim()
			? before + after.replace(/^[ \t]*\r?\n/, "")
			: before.trim() && `${before.trimEnd()}${eol}`;
	}
	return rest;
}

function withBlock(
	path: string,
	current: string | undefined,
	block: string,
	operation: string,
): string {
	if (current === undefined) return `${block}\n`;
	if (hasBlock(path, current, operation)) {
		let kept = false;
		return current.replace(allBlocks, () => {
			const next = kept ? "" : block;
			kept = true;
			return next;
		});
	}
	const eol = current.includes("\r\n") ? "\r\n" : "\n";
	return `${current.trimEnd()}${eol}${eol}${block}${eol}`;
}

function gitignore(
	current: string | undefined,
	install: InstallMode,
	clis: readonly HookCli[],
	dropped: readonly HookCli[],
): string | undefined {
	let next = current;
	// Only link keeps git-ignored skill copies.
	const kept = new Set(clis.map(skillIgnore));
	const retire =
		install !== "link"
			? skillIgnores
			: dropped.map(skillIgnore).filter((line) => !kept.has(line));
	if (retire.length && next)
		next = next
			.split(/(?<=\n)/)
			.filter((line) => !retire.includes(line.trimEnd()))
			.join("");
	const lines = next?.split(/\r?\n/) ?? [];
	const add = [
		...(lines.some((line) => /^\/?\.trume\/?$/.test(line)) ? [] : [".trume/"]),
		...(install === "link"
			? [...kept].filter((line) => !lines.includes(line))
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
	if (
		install === "plugin" &&
		clis.some((cli) => cli === "cursor" || cli === "agy")
	)
		throw new Error(
			"the trume plugin supports Claude Code and Codex only. Use --install link or vendor for Cursor and agy.",
		);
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
	const guides = new Set(clis.map((cli) => nativeFiles[cli].guide));
	for (const file of guides) {
		const current = readUserText(
			root,
			file,
			operation,
			localProjectFile(root, file),
		);
		add(file, current, withBlock(file, current, block, operation));
	}
	for (const cli of dropped) {
		const { settings, guide } = nativeFiles[cli];
		const [value, current] = readSettings<HookSettings>(
			root,
			settings,
			operation,
			true,
		);
		// Files without a trume hook are the user's, even when they are empty.
		if (current?.includes(`hook ${cli} --from project`)) {
			const next = withProjectHooks(value, cli, "plugin");
			if (JSON.stringify(next) !== JSON.stringify(value)) {
				if (Object.keys(next).length)
					write.set(settings, `${JSON.stringify(next, null, 2)}\n`);
				else remove.set(settings, installDigest(current));
			}
		}
		// Codex, Cursor and agy share AGENTS.md.
		if (guides.has(guide)) continue;
		const text = readAsset(root, guide, true)?.toString("utf8");
		if (text !== undefined && hasBlock(guide, text, operation)) {
			readUserText(root, guide, operation);
			const rest = withoutBlocks(text);
			if (rest.trim()) write.set(guide, rest);
			else remove.set(guide, installDigest(text));
		}
	}
	add(
		workflowFile,
		readText(join(root, workflowFile)),
		renderWorkflow(config, cliGuide(install)),
	);
	const ignore = readUserText(root, ".gitignore", operation);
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

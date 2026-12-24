import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { baselineFile, renderInheritBaseline } from "../core/baseline.ts";
import {
	forgetRebaselinedProofs,
	inventoryFile,
	renderInheritInventory,
} from "../core/characterize.ts";
import { ensureFeedbackFile, feedbackFile } from "../core/feedback.ts";
import { gitOutput, mainBranchName, parseRemoteUrl } from "../core/git.ts";
import { sha256 } from "../core/hash.ts";
import { appliedVersionFile, vendorDir } from "../core/install-paths.ts";
import { migrationTemplates } from "../core/migration-baseline.ts";
import {
	defaultClis,
	type InstallMode,
	parseProjectConfig,
} from "../core/project.ts";
import { withProjectClis, withProjectSetting } from "../core/project-yaml.ts";
import { ensureRuntimeDir } from "../core/raw-log.ts";
import { projectRepos, repoPath } from "../core/repos.ts";
import { isClosingTask, readState, stateFilePath } from "../core/state.ts";
import { hasWorktreeReservations } from "../core/task-locks.ts";
import { projectTemplate } from "../core/template-assets.ts";
import { type HookCli, hookClis } from "../hooks/types.ts";
import projectConfigTemplate from "../templates/project.yaml" with {
	type: "text",
};
import {
	agentChanges,
	clashMessage,
	installMissingAgents,
	legacyAgentFiles,
	missingSkillMessage,
	planDroppedAgents,
} from "./agents.ts";
import { recordAppliedVersion } from "./changelog.ts";
import { removeInstallFiles, trumeVersion } from "./install-assets.ts";
import {
	installedMode,
	planProjectInstall,
	readText,
	readUserText,
	writeProjectFile,
} from "./project-install.ts";
import { stageScaffold } from "./stage-scaffold.ts";

export const initModes = ["idea", "docs", "inherit", "migration"] as const;
export type InitOptions = {
	mode: (typeof initModes)[number];
	language: string;
	force: boolean;
	install?: InstallMode;
	clis?: readonly HookCli[];
	execution?: "single" | "multi";
	reuseConfig?: boolean;
};
export type InitPlan = {
	write: string[];
	keep: string[];
	remove: string[];
	clone?: { path: string; remote: string }[];
	workspace?: string;
};

const configPath = "trume/project.yaml";
const manifestPath = ".trume/init.json";

function packageJson(root: string): {
	name?: string;
	scripts?: Record<string, string>;
} {
	try {
		const value = JSON.parse(readText(join(root, "package.json")) ?? "{}");
		if (!value || typeof value !== "object") return {};
		return {
			...(typeof value.name === "string" && value.name.trim()
				? { name: value.name.trim() }
				: {}),
			...(value.scripts && typeof value.scripts === "object"
				? { scripts: value.scripts }
				: {}),
		};
	} catch {
		return {};
	}
}

// The package.json scripts that match a trume command, run with the package
// manager its lockfile names.
function detectCommands(root: string): string[] {
	const scripts = packageJson(root).scripts ?? {};
	// Older Bun releases write the binary bun.lockb.
	const runner = ["bun.lock", "bun.lockb"].some((file) =>
		existsSync(join(root, file)),
	)
		? "bun run"
		: existsSync(join(root, "pnpm-lock.yaml"))
			? "pnpm run"
			: existsSync(join(root, "yarn.lock"))
				? "yarn"
				: "npm run";
	const lines =
		// npm init writes a test script that only reports a missing test.
		typeof scripts.test === "string" &&
		scripts.test.trim() &&
		!scripts.test.includes("no test specified")
			? [`  test: ${runner} test`]
			: [];
	// A map needs one key; the default timeout keeps an empty one valid.
	return lines.length ? lines : ["  timeout: 300"];
}

// A plain YAML string stays bare; numbers (2026), booleans, scoped npm names
// (@acme/api) and other symbols are quoted so they read back as strings.
function yamlString(value: string): string {
	return /^[\p{L}_][\p{L}\p{N}\p{M} ._/-]*$/u.test(value) &&
		!/^(true|false|null|yes|no|on|off)$/i.test(value)
		? value
		: JSON.stringify(value);
}

// A folder that is not a git repo but holds child repos is a workspace: list
// each child folder with a .git (not hidden, not node_modules) and its
// scripts, also one level down in a folder that only groups repos (code/api).
function reposBlock(root: string): string {
	if (existsSync(join(root, ".git"))) return "";
	const folders = (dir: string) =>
		readdirSync(join(root, dir), { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() &&
					!entry.name.startsWith(".") &&
					entry.name !== "node_modules",
			)
			.map((entry) => (dir ? `${dir}/${entry.name}` : entry.name));
	const isRepo = (path: string) => existsSync(join(root, path, ".git"));
	const nestedRepos = (path: string) => {
		try {
			return folders(path).filter(isRepo);
		} catch {
			// A folder init may not list, such as a database volume.
			return [];
		}
	};
	const paths = folders("")
		.flatMap((path) => (isRepo(path) ? [path] : nestedRepos(path)))
		.sort();
	if (!paths.length) return "";
	const lines = [
		"",
		"# Workspace: child git repos. Each runs its own checks in its folder; a feature",
		"# gets the branch feat/<feature> in each repo it changes.",
		"repos:",
	];
	// A repo's key holds no spaces or other special characters; its path can.
	const keyOf = (path: string) =>
		path.replaceAll("/", "-").replace(/[^A-Za-z0-9_.-]+/g, "-");
	const shorts = paths.map((path) => keyOf(basename(path)));
	const reserved = new Set(shorts);
	for (const path of paths) {
		// The folder name is the key; a nested repo whose name clashes keeps
		// its whole path (code/frontend -> code-frontend).
		const short = keyOf(basename(path));
		let name = short;
		if (
			(path.includes("/") || short !== path) &&
			shorts.indexOf(short) !== shorts.lastIndexOf(short)
		) {
			const prefix = keyOf(path);
			name = prefix;
			for (let suffix = 2; reserved.has(name); suffix++) {
				name = `${prefix}-${suffix}`;
			}
			reserved.add(name);
		}
		lines.push(`  ${name}:`, `    path: ${yamlString(path)}`);
		const remote = originUrl(join(root, path));
		if (remote) lines.push(`    remote: ${yamlString(remote)}`);
		const branch = mainBranchName(join(root, path));
		if (branch) lines.push(`    mainBranch: ${yamlString(branch)}`);
		// Only the test runs per repo (Stop and Evaluate).
		const commands = detectCommands(join(root, path)).filter((line) =>
			line.trimStart().startsWith("test:"),
		);
		if (commands.length)
			lines.push("    commands:", ...commands.map((line) => `    ${line}`));
	}
	return `${lines.join("\n")}\n`;
}

// project.yaml is committed and shared, so a user name, token or password
// in the origin URL (https://user:token@host/...?token=...) is left out.
export function originUrl(dir: string): string | undefined {
	// Git looks up through parent folders: a folder that is not itself a
	// repo's top level would report the enclosing repo's origin.
	const prefix = gitOutput(dir, ["rev-parse", "--show-prefix"]);
	if (!prefix || prefix.toString().trim()) return undefined;
	const url = gitOutput(dir, ["remote", "get-url", "origin"])
		?.toString()
		.trim();
	if (!url || url.startsWith("-")) return undefined;
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
	const parsed = parseRemoteUrl(url);
	if (!parsed) return undefined;
	if (/^https?:$/.test(parsed.protocol)) {
		parsed.username = "";
		parsed.password = "";
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString();
	}
	return parsed.password ? undefined : url;
}

// Clones a workspace repo a teammate does not have yet. "--" ends the options
// and the ext transport is off, so a remote in project.yaml cannot run a
// command.
function cloneRepo(
	remote: string,
	target: string,
	cwd: string,
): string | undefined {
	const result = spawnSync(
		"git",
		["-c", "protocol.ext.allow=never", "clone", "--", remote, target],
		// A relative remote starts at the project root, wherever init runs.
		{ cwd, encoding: "utf8", windowsHide: true, timeout: 600_000 },
	);
	if (!result.error && result.status === 0) return undefined;
	return (
		result.error?.message ??
		result.stderr.trim().split(/\r?\n/).at(-1) ??
		`git exited with ${result.status}`
	);
}

// The workspace root can be its own Git repo that holds trume/; it ignores
// the child repos, which keep their own history.
export function ignoreRepoLines(
	current: string,
	paths: string[],
): string | undefined {
	const listed = new Set(current.split(/\r?\n/).map((line) => line.trim()));
	const missing = paths
		// Glob characters in a folder name (api[1]) must match literally.
		.map((path) => path.replace(/\/+$/, "").replace(/[\\*?[\]]/g, "\\$&"))
		.map((path) => `/${path}/`)
		.filter((line) => !listed.has(line));
	if (!missing.length) return undefined;
	const eol = current.includes("\r\n") ? "\r\n" : "\n";
	return `${current}${current && !current.endsWith("\n") ? eol : ""}${missing.join(eol)}${eol}`;
}

export function detectInit(root: string) {
	const saved = readText(join(root, configPath));
	const config = saved === undefined ? undefined : parseProjectConfig(saved);
	const workspaceConfig = config?.repos
		? config
		: parseProjectConfig(reposBlock(root));
	const repos = projectRepos(root, workspaceConfig);
	const workspace = Boolean(workspaceConfig.repos);
	const git =
		existsSync(join(root, ".git")) ||
		gitOutput(root, ["rev-parse", "--is-inside-work-tree"])
			?.toString()
			.trim() === "true";
	const location = workspace
		? `Workspace with ${repos.every(({ dir }) => existsSync(join(dir, ".git"))) ? "Git" : "configured"} repos in ${repos.map(({ prefix }) => prefix.slice(0, -1) || ".").join(", ")}.`
		: git
			? "Git repository."
			: "Folder without a Git repository.";
	const tests = workspace
		? repos.flatMap(({ prefix, commands }) =>
				commands.test ? [`${prefix.slice(0, -1)} (${commands.test})`] : [],
			)
		: detectCommands(root)
				.filter((line) => line.startsWith("  test: "))
				.map((line) => line.slice("  test: ".length));
	return {
		location,
		tests,
		// Init itself works without Git; closing a feature, shipping and
		// parallel tasks do not, so say so before the work starts.
		gitWarning:
			workspace || git
				? undefined
				: "Warning: this folder is not a Git repository. trume needs Git to close features (Evaluate), ship PRs and run parallel tasks. Run git init, then git add -A and git commit before you start a feature.",
	};
}

function vendoredVersion(root: string): string | undefined {
	const text = readText(join(root, vendorDir, "package.json")) ?? "";
	return /"version"\s*:\s*"([^"]*)"/.exec(text)?.[1];
}

export function initProject(
	root: string,
	options: InitOptions & { dryRun: true },
): InitPlan;
export function initProject(
	root: string,
	options: InitOptions & { dryRun?: false },
): string[];
export function initProject(
	root: string,
	options: InitOptions & { dryRun?: boolean },
): InitPlan | string[] {
	const language = options.language.replace(/\s+/g, " ").trim() || "English";
	const currentConfig = readUserText(root, configPath, "init");
	const reuseConfig = options.reuseConfig && currentConfig !== undefined;
	const previous =
		currentConfig === undefined ? undefined : parseProjectConfig(currentConfig);
	if (options.mode === "migration" && previous?.mode !== "migration") {
		const active = readState(stateFilePath(root)).feature;
		if (active?.route === "feature" && active.phase !== "closed")
			throw new Error(
				`Finish the open feature ${active.id} before switching to Migration mode.`,
			);
	}

	const manifestText = readText(join(root, manifestPath));
	const manifest: Record<string, string> = (() => {
		try {
			return JSON.parse(manifestText ?? "{}");
		} catch {
			return {};
		}
	})();
	const lines: string[] = [];
	const plan: InitPlan = { write: [], keep: [], remove: [] };
	const actions: (() => void)[] = [];
	const schedule = (path: string, content: string | Buffer) => {
		plan.write.push(path);
		actions.push(() => writeProjectFile(root, path, content));
	};
	const readTemplate: typeof projectTemplate = (dir, id) =>
		projectTemplate(
			dir,
			id,
			options.dryRun
				? (path) => {
						plan.write.push(relative(root, path).split(sep).join("/"));
					}
				: undefined,
		);
	const name = packageJson(root).name ?? basename(root);
	const today = new Date().toISOString().slice(0, 10);
	for (const [path, content] of stageScaffold) {
		if (lstatSync(join(root, path), { throwIfNoEntry: false }))
			plan.keep.push(path);
		else {
			schedule(path, content);
			lines.push(`✓ created ${path}`);
		}
	}

	// Changing the mode with --force replaces the baseline, not other documents.
	const modeChanged = reuseConfig && previous?.mode !== options.mode;
	// Write a generated file unless the user changed the copy trume wrote.
	const generate = (
		path: string,
		template: string | (() => string),
		// Another mode's template: replace it unless the user edited it.
		otherMode?: string,
	) => {
		const current = readText(join(root, path));
		const force = options.force && (!modeChanged || path === baselineFile);
		// A re-run keeps the files; --force regenerates them over edits.
		if (reuseConfig && current !== undefined && !force && !otherMode) {
			plan.keep.push(path);
			return current;
		}
		const content = typeof template === "string" ? template : template();
		if (current === content) {
			manifest[path] = sha256(content);
			plan.keep.push(path);
			return content;
		}
		if (current !== undefined && !force && manifest[path] !== sha256(current)) {
			lines.push(
				otherMode
					? `– kept ${path}: it is an edited ${otherMode} baseline. To get the ${config.mode} template, move this file to another name, run trume init again and copy its content over.`
					: `– kept ${path} (edited; --force overwrites it)`,
			);
			plan.keep.push(path);
			return current;
		}
		schedule(path, content);
		manifest[path] = sha256(content);
		lines.push(`✓ ${current === undefined ? "created" : "updated"} ${path}`);
		return content;
	};

	let selectedConfig = currentConfig;
	if (reuseConfig && previous && currentConfig !== undefined) {
		let text = options.clis
			? withProjectClis(currentConfig, options.clis)
			: currentConfig;
		const settings: [string, string | undefined, string | undefined][] = [
			["mode", options.mode, previous.mode],
			["language", language, previous.language ?? "English"],
			["install", options.install, previous.install],
			["execution", options.execution, previous.execution],
		];
		for (const [key, value, saved] of settings)
			if (value !== undefined && value !== saved)
				text = withProjectSetting(text, [key], value);
		// Record where each repo comes from, so a teammate's init can clone it.
		for (const [key, repo] of Object.entries(previous.repos ?? {})) {
			const remote = !repo.remote && originUrl(join(root, repo.path));
			if (remote)
				text = withProjectSetting(text, ["repos", key, "remote"], remote);
		}
		selectedConfig = text;
	}
	const config = parseProjectConfig(
		reuseConfig
			? (selectedConfig ?? currentConfig)
			: generate(configPath, () => {
					const repos = reposBlock(root);
					const branch = repos ? undefined : mainBranchName(root);
					const sourcePaths =
						options.mode === "inherit" ? '["**"]' : '["src/**"]';
					return projectConfigTemplate
						.replace("{name}", () => yamlString(name))
						.replace("{mainBranch}", () =>
							branch ? `mainBranch: ${yamlString(branch)}\n` : "",
						)
						.replace("{mode}", options.mode)
						.replace("{language}", () =>
							/^[\p{L}][\p{L}\p{M} ()-]*$/u.test(language) &&
							!/^(true|false|null)$/i.test(language)
								? language
								: JSON.stringify(language),
						)
						.replace("{install}", options.install ?? "link")
						.replace("{clis}", (options.clis ?? defaultClis).join(", "))
						.replace("{execution}", options.execution ?? "single")
						.replace("{commands}", () => detectCommands(root).join("\n"))
						.replace("{repos}", () => repos)
						.replace("{sourcePaths}", sourcePaths);
				}),
	);
	if (previous && previous.execution !== config.execution) {
		const { task, feature, parent } = readState(stateFilePath(root));
		if (
			parent ||
			hasWorktreeReservations(root) ||
			(task && task.phase !== "done") ||
			isClosingTask(task, feature) ||
			feature?.tasks?.some((entry) => entry.blockedTask)
		)
			throw new Error(
				"Finish the active tasks and reserved worktrees before changing execution mode.",
			);
	}
	if (reuseConfig) {
		if (selectedConfig !== undefined && selectedConfig !== currentConfig) {
			if (manifest[configPath] === sha256(currentConfig))
				manifest[configPath] = sha256(selectedConfig);
			lines.push(`✓ updated ${configPath}`);
		} else plan.keep.push(configPath);
	}
	const names = Object.keys(config.repos ?? {});
	if (names.length)
		plan.workspace = `Workspace: ${names.length} ${names.length === 1 ? "repo" : "repos"} (${names.join(", ")}).`;
	// A teammate who cloned the workspace root gets the missing repos. A failed
	// clone does not stop init; running init again retries the missing ones.
	const repoPaths: string[] = [];
	for (const [key, repo] of Object.entries(config.repos ?? {})) {
		const path = repoPath(repo.path);
		if (path !== ".") repoPaths.push(path);
		if (existsSync(join(root, path, ".git"))) continue;
		const { remote } = repo;
		if (!remote) {
			lines.push(
				`✗ repo ${key} is missing at ${path} and has no remote to clone it from`,
			);
			continue;
		}
		plan.clone = [...(plan.clone ?? []), { path, remote }];
		actions.push(() => {
			const problem = cloneRepo(remote, join(root, path), root);
			lines.push(
				problem
					? `✗ could not clone ${key} from ${remote}: ${problem}`
					: `✓ cloned ${key} into ${path}`,
			);
		});
	}

	const dropped = previous
		? hookClis.filter((cli) => !config.clis.includes(cli))
		: [];
	const previousInstall = previous
		? installedMode(root, previous.install)
		: "plugin";
	const installation = planProjectInstall(
		root,
		config,
		previousInstall,
		reuseConfig ? (config.language ?? "English") : language,
		"init",
		dropped,
	);
	// Inherit and Migration share baselineFile with different templates.
	const switchedFrom =
		reuseConfig &&
		(previous?.mode === "inherit" || previous?.mode === "migration") &&
		previous.mode !== config.mode
			? previous.mode
			: undefined;
	if (config.mode === "inherit") {
		const runtimeIgnore = ".trume/.gitignore";
		const ignoreExists = lstatSync(join(root, runtimeIgnore), {
			throwIfNoEntry: false,
		});
		(ignoreExists ? plan.keep : plan.write).push(runtimeIgnore);
		actions.push(() => {
			ensureRuntimeDir(root);
		});
		// The inventory records which files were inherited. A re-run after a
		// pull takes clean files at HEAD as the new baseline; edited files keep
		// their recorded version.
		if (
			// Deferred only while init still has a repo to clone.
			!projectRepos(root, config).some(
				(repo) =>
					!existsSync(join(repo.dir, ".git")) &&
					config.repos?.[repo.key]?.remote !== undefined,
			)
		) {
			// Rendered now: an untracked checkout fails before anything is written.
			const inventory = renderInheritInventory(root, config);
			actions.push(() => forgetRebaselinedProofs(root, inventory));
			schedule(inventoryFile, inventory);
		} else {
			// Rendered on apply, after missing workspace repos are cloned.
			plan.write.push(inventoryFile);
			actions.push(() => {
				const missing = projectRepos(root, config).find(
					(repo) => !existsSync(join(repo.dir, ".git")),
				);
				if (missing) {
					lines.push(
						`– skipped ${inventoryFile}: repo ${missing.key} is missing; run trume init again once it is cloned`,
					);
					return;
				}
				const inventory = renderInheritInventory(root, config);
				forgetRebaselinedProofs(root, inventory);
				writeProjectFile(root, inventoryFile, inventory);
			});
		}
		generate(
			baselineFile,
			() => renderInheritBaseline(root, name, today, readTemplate),
			switchedFrom,
		);
	} else if (config.mode === "migration") {
		for (const [path, template] of migrationTemplates(
			root,
			name,
			today,
			readTemplate,
		))
			generate(
				path,
				template,
				path === baselineFile ? switchedFrom : undefined,
			);
	}
	const feedbackExists = lstatSync(join(root, feedbackFile), {
		throwIfNoEntry: false,
	});
	(feedbackExists ? plan.keep : plan.write).push(feedbackFile);
	actions.push(() => ensureFeedbackFile(root));
	generate("trume/README.md", () =>
		readTemplate(root, "workspace-readme").replace("{YYYY-MM-DD}", today),
	);
	generate("trume/architecture.md", () =>
		readTemplate(root, "architecture")
			.replace("{YYYY-MM-DD}", today)
			.replace("{project name}", () => name),
	);
	// The install may rewrite .gitignore too: add the repo lines to its text.
	const installIgnore = installation.write.get(".gitignore");
	const ignore = repoPaths.length
		? ignoreRepoLines(
				installIgnore?.toString() ?? readText(join(root, ".gitignore")) ?? "",
				repoPaths,
			)
		: undefined;
	if (ignore !== undefined) installation.write.set(".gitignore", ignore);
	for (const [path, content] of installation.write) {
		schedule(path, content);
		lines.push(`✓ wrote ${path}`);
	}
	plan.keep.push(
		...installation.keep.filter((path) => !installation.write.has(path)),
	);
	const kept = planDroppedAgents(root, dropped, installation.remove);
	plan.keep.push(...kept);
	for (const path of kept) lines.push(`! kept ${path} (customized agent)`);
	plan.remove.push(...installation.remove.keys());
	if (installation.remove.size)
		actions.push(() => {
			for (const path of removeInstallFiles(root, installation.remove))
				lines.push(`✓ removed ${path}`);
		});
	const agents = agentChanges(root, config);
	const legacy = legacyAgentFiles(root, config);
	plan.keep.push(...agents.existing, ...agents.clashes);
	if (agents.files.length || agents.updates.length || legacy.length) {
		plan.remove.push(...legacy);
		const written = [...agents.files, ...agents.updates].map(([path]) => path);
		plan.write.push(...written);
		actions.push(() => installMissingAgents(root, agents, legacy));
		if (written.length) lines.push(`✓ agents: ${written.join(", ")}`);
		for (const path of legacy) lines.push(`✓ removed ${path}`);
	}
	if (agents.clashes.length)
		lines.push(`✗ agents: ${clashMessage(agents.clashes)}`);
	if (agents.missingSkill.length)
		lines.push(`! agents: ${missingSkillMessage(agents.missingSkill)}`);
	if (
		reuseConfig &&
		selectedConfig !== undefined &&
		selectedConfig !== currentConfig
	)
		schedule(configPath, selectedConfig);
	if (!lines.length && !plan.remove.length && !plan.clone)
		lines.push("✓ already up to date");
	const nextManifest = `${JSON.stringify(manifest, null, 2)}\n`;
	if (
		nextManifest !== manifestText &&
		(manifestText !== undefined || Object.keys(manifest).length)
	)
		schedule(manifestPath, nextManifest);
	// A cloned vendored runtime stays at the version it was committed with, so
	// this run has not brought the project to the current version.
	const keptRuntime =
		installation.keep.includes(`${vendorDir}/package.json`) &&
		vendoredVersion(root) !== trumeVersion;
	const recordVersion =
		!keptRuntime &&
		readText(join(root, appliedVersionFile))?.trim() !== trumeVersion;
	if (recordVersion) plan.write.push(appliedVersionFile);
	if (options.dryRun) return plan;
	for (const apply of actions) apply();
	if (recordVersion) recordAppliedVersion(root);
	if (plan.workspace) lines.push(plan.workspace);
	return lines;
}

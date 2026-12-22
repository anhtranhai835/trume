import { lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { appliedVersionFile, vendorDir } from "../core/install-paths.ts";
import { cliSelection, parseProjectConfig } from "../core/project.ts";
import { withProjectClis } from "../core/project-yaml.ts";
import { findProjectRoot } from "../core/raw-log.ts";
import { type HookCli, hookClis } from "../hooks/types.ts";
import { migrateLegacyOverlays } from "../overlays/overlay-store.ts";
import {
	agentChanges,
	clashMessage,
	installMissingAgents,
	legacyAgentFiles,
	missingSkillMessage,
	planDroppedAgents,
} from "./agents.ts";
import { installedVersion, whatsNew } from "./changelog.ts";
import { printFilePlan } from "./init-cli.ts";
import {
	removeInstallFiles,
	trumeVersion,
	vendorManifest,
} from "./install-assets.ts";
import {
	installedMode,
	planProjectInstall,
	readText,
	readUserText,
	writeProjectFile,
} from "./project-install.ts";
import { stageScaffold } from "./stage-scaffold.ts";

const usage =
	"Usage: trume upgrade [--install link|vendor] [--cli both|<host>[,<host>...]] [--dry-run]";
const configPath = "trume/project.yaml";
// Written last: the vendored package.json marks a vendored install, so it must
// not exist before its manifest does, and project.yaml follows the files it names.
const commitLast = [
	vendorManifest,
	`${vendorDir}/package.json`,
	configPath,
	appliedVersionFile,
];

function withInstall(config: string, install: "link" | "vendor"): string {
	const line = /^(\uFEFF?)install:[^\r\n]*/m;
	if (line.test(config)) {
		return config.replace(
			line,
			(current, bom: string) =>
				`${bom}install: ${install}${current.match(/[ \t]+#[^\r\n]*$/)?.[0] ?? ""}`,
		);
	}
	const eol = config.includes("\r\n") ? "\r\n" : "\n";
	return `${config}${config && !config.endsWith("\n") ? eol : ""}install: ${install}${eol}`;
}

export function runUpgradeCli(
	args: readonly string[],
	cwd = process.cwd(),
): number {
	let selected: "link" | "vendor" | undefined;
	let clis: HookCli[] | undefined;
	let dryRun = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg === "--cli" || arg?.startsWith("--cli=")) {
			const hosts = cliSelection(
				arg === "--cli" ? (args[++index] ?? "") : arg.slice(6),
			);
			if (!hosts || clis) {
				console.error(usage);
				return 2;
			}
			clis = hosts;
			continue;
		}
		const value =
			arg === "--install"
				? args[++index]
				: arg?.startsWith("--install=")
					? arg.slice(10)
					: undefined;
		if (value === "plugin") {
			console.error(
				"Switching to the plugin needs the CLI plugin install: run `trume init --install plugin`.",
			);
			return 2;
		}
		if ((value !== "link" && value !== "vendor") || selected) {
			console.error(usage);
			return 2;
		}
		selected = value;
	}
	try {
		const root = findProjectRoot(cwd);
		const current = root && readUserText(root, configPath, "upgrade");
		if (!root || current === undefined) {
			console.error("No trume project here. Run trume init first.");
			return 2;
		}
		const config = parseProjectConfig(current);
		const previousVersion = installedVersion(root, config.clis);
		const previousInstall = installedMode(root, config.install);
		const install = selected ?? config.install;
		const next = { ...config, install, clis: clis ?? config.clis };
		const dropped = hookClis.filter((cli) => !next.clis.includes(cli));
		const plan = planProjectInstall(
			root,
			next,
			previousInstall,
			config.language ?? "English",
			"upgrade",
			dropped,
		);
		for (const [path, content] of stageScaffold) {
			if (lstatSync(join(root, path), { throwIfNoEntry: false }))
				plan.keep.push(path);
			else plan.write.set(path, content);
		}
		let updated =
			selected && selected !== config.install
				? withInstall(current, selected)
				: current;
		if (clis) updated = withProjectClis(updated, clis);
		if (updated !== current) {
			parseProjectConfig(updated);
			plan.write.set(configPath, updated);
		}
		const applied = readText(join(root, appliedVersionFile));
		if (applied?.trim() !== trumeVersion)
			plan.write.set(appliedVersionFile, `${trumeVersion}\n`);

		const agents = agentChanges(root, next);
		const legacy = legacyAgentFiles(root, next);
		const kept = planDroppedAgents(root, dropped, plan.remove);
		const moves = migrateLegacyOverlays(root, dryRun);
		const displayPath = (path: string) =>
			relative(root, path).split(sep).join("/");
		if (dryRun) {
			printFilePlan(
				{
					write: [
						...plan.write.keys(),
						...agents.files.map(([path]) => path),
						...agents.updates.map(([path]) => path),
						...moves.map(({ path }) => displayPath(path)),
					],
					keep: [...plan.keep, ...agents.existing, ...agents.clashes, ...kept],
					remove: [
						...plan.remove.keys(),
						...legacy,
						...moves.map(({ legacy }) => displayPath(legacy)),
					],
				},
				(line) => console.log(line),
			);
			return 0;
		}
		for (const path of kept) console.log(`! kept ${path} (customized agent)`);
		for (const { legacy, path } of moves)
			console.log(`✓ moved ${displayPath(legacy)} to ${displayPath(path)}`);
		const write = (path: string, content: string | Buffer) => {
			writeProjectFile(root, path, content);
			console.log(`✓ wrote ${path}`);
		};
		for (const [path, content] of plan.write) {
			if (!commitLast.includes(path)) write(path, content);
		}
		if (agents.files.length || agents.updates.length || legacy.length) {
			installMissingAgents(root, agents, legacy);
			for (const [path] of [...agents.files, ...agents.updates])
				console.log(`✓ wrote ${path}`);
			for (const path of legacy) console.log(`✓ removed ${path}`);
		}
		for (const path of removeInstallFiles(root, plan.remove))
			console.log(`✓ removed ${path}`);
		for (const path of commitLast) {
			const content = plan.write.get(path);
			if (content !== undefined) write(path, content);
		}
		if (agents.clashes.length)
			console.log(`✗ agents: ${clashMessage(agents.clashes)}`);
		if (agents.missingSkill.length)
			console.log(`! agents: ${missingSkillMessage(agents.missingSkill)}`);
		if (
			!plan.write.size &&
			!plan.remove.size &&
			!agents.files.length &&
			!agents.updates.length &&
			!legacy.length &&
			!moves.length &&
			!agents.clashes.length &&
			!agents.missingSkill.length
		)
			console.log("✓ already up to date");
		const news = whatsNew(previousVersion);
		if (news) console.log(`\n${news}`);
		return 0;
	} catch (error) {
		console.error(
			`trume upgrade: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 1;
	}
}

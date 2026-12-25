import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sectionBodies } from "./plan.ts";
import {
	type ProjectConfig,
	packagePathKey,
	parseProjectConfig,
	realPackageFolder,
	relativePackagePath,
} from "./project.ts";
import { withProjectSetting } from "./project-yaml.ts";
import { appendLog, ensureRuntimeDir } from "./raw-log.ts";
import {
	stateFilePath,
	type UserPrompt,
	updateState,
	writeAtomic,
} from "./state.ts";
import { testLabel } from "./test-runner.ts";
import { needsUserAnswer } from "./user-turn.ts";

const architectureFile = "trume/architecture.md";
// The sections src/templates/architecture.md marks REQUIRED.
const architectureSections = ["Stack", "Structure", "Cross-Cutting Decisions"];
const configFile = "trume/project.yaml";
export const testCommandUsage =
	'trume config test [--repo <name> | --package <path>] "<command>"';

type TestCommandTarget = { kind: "repo" | "package"; name: string };

export function parseTestCommandArgs(
	args: readonly string[],
): { command: string; target?: TestCommandTarget } | undefined {
	if (args[0] !== "test" || args.at(-1)?.trimStart().startsWith("-"))
		return undefined;
	const [, flag, name, command] = args;
	if (flag === "--repo" || flag === "--package") {
		if (args.length !== 4 || !name || command === undefined) return undefined;
		return {
			command,
			target: { kind: flag === "--repo" ? "repo" : "package", name },
		};
	}
	return args.length === 2 && flag !== undefined
		? { command: flag }
		: undefined;
}

function packageName(config: ProjectConfig, path: string): string | undefined {
	return Object.entries(config.packages ?? {}).find(
		([, pkg]) => packagePathKey(pkg.path) === packagePathKey(path),
	)?.[0];
}

function resolvePackageTarget(
	root: string,
	config: ProjectConfig,
	path: string,
) {
	const relativePath = relativePackagePath(path);
	if (!relativePath)
		throw new Error(
			"Package path must be a relative folder inside the project.",
		);
	const folder = realPackageFolder(root, relativePath);
	const name = packageName(config, folder);
	return {
		folder,
		name,
		test: name ? config.packages?.[name]?.commands.test : undefined,
	};
}

export function configuredTestCommand(
	root: string,
	config: ProjectConfig,
	target?: TestCommandTarget,
): string | undefined {
	// A root command replaces the whole suite, including per-repo commands.
	if (!target) return testLabel(root, config);
	if (target.kind === "repo") {
		return Object.hasOwn(config.repos ?? {}, target.name)
			? config.repos?.[target.name]?.commands.test
			: undefined;
	}
	try {
		return resolvePackageTarget(root, config, target.name).test;
	} catch {
		// Let the CLI report invalid package targets.
		return undefined;
	}
}

export function foundationProblems(
	root: string,
	config: ProjectConfig,
): string[] {
	let architecture: string;
	try {
		architecture = readFileSync(join(root, architectureFile), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		architecture = "";
	}
	const text = architecture.replace(/<!--[\s\S]*?-->/g, "");
	const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? "";
	const problems: string[] = [];
	const placeholders = new Set(
		text.match(
			/\{(?:…|reason|constraint that applies to every feature|planned folder tree|unit \+ integration per module|e\.g\. TypeScript \+ Bun)\}/g,
		),
	);
	if (!text.trim()) problems.push(`${architectureFile} is missing or empty`);
	else if (placeholders.size)
		problems.push(
			`${architectureFile} still has template placeholders: ${[...placeholders].join(", ")}`,
		);
	else if (/^status:\s*draft\s*(?:#.*)?$/m.test(header))
		problems.push(
			`${architectureFile} still has status: draft; set status: done once it is filled in`,
		);
	else {
		const sections = sectionBodies(text);
		const empty = architectureSections.filter((name) => !sections.get(name));
		if (empty.length)
			problems.push(
				`${architectureFile} needs these sections filled in: ${empty.join(", ")}`,
			);
	}
	const missing = workspaceTestProblem(config);
	if (missing) problems.push(missing);
	else if (!config.commands.test && !Object.keys(config.repos ?? {}).length)
		problems.push(
			`${configFile} has no commands.test. Run trume config test "<command>"${config.packages ? " for the full suite" : ""}.`,
		);
	return problems;
}

export function workspaceTestProblem(config: ProjectConfig) {
	if (config.commands.test) return undefined;
	const missing = Object.entries(config.repos ?? {}).filter(
		([, repo]) => !repo.commands.test,
	);
	if (missing.length)
		return `${configFile} has no test for ${missing.map(([name]) => name).join(", ")}. Set each with ${missing.map(([name]) => `trume config test --repo ${name} "<command>"`).join(" and ")}.`;
}

export function setTestCommand(
	root: string,
	command: string,
	prompt?: UserPrompt,
	target?: TestCommandTarget,
): string {
	const test = command.trim();
	if (!test || /[\r\n\0]/.test(test))
		throw new Error(`Usage: ${testCommandUsage}`);
	ensureRuntimeDir(root);
	return updateState(stateFilePath(root), (state) => {
		const path = join(root, configFile);
		const previous = readFileSync(path, "utf8");
		const config = parseProjectConfig(previous, root);
		let oldTest =
			target?.kind === "package"
				? undefined
				: configuredTestCommand(root, config, target);
		let keys = ["commands", "test"];
		let auditTarget = {};
		let updated = previous;
		if (target?.kind === "repo") {
			const { name } = target;
			if (!Object.hasOwn(config.repos ?? {}, name))
				throw new Error(
					`Unknown repo ${JSON.stringify(name)}. Known repos: ${Object.keys(config.repos ?? {}).join(", ") || "none"}.`,
				);
			keys = ["repos", name, ...keys];
			auditTarget = { repo: name };
		} else if (target?.kind === "package") {
			if (config.repos)
				throw new Error(`${configFile}: packages and repos cannot both be set`);
			const {
				folder,
				name: existing,
				test: previousTest,
			} = resolvePackageTarget(root, config, target.name);
			oldTest = previousTest;
			const base = folder.replaceAll("/", "-");
			let name = existing ?? base;
			// apps/web and apps-web share a base name; number the later one.
			for (
				let n = 2;
				!existing && Object.hasOwn(config.packages ?? {}, name);
				n++
			)
				name = `${base}-${n}`;
			if (!existing)
				updated = withProjectSetting(
					previous,
					["packages", name, "path"],
					folder,
				);
			keys = ["packages", name, ...keys];
			auditTarget = { package: name, path: folder };
		}
		if (
			oldTest &&
			(!prompt ||
				!Object.hasOwn(state.userPrompts ?? {}, prompt.sessionId) ||
				state.userPrompts?.[prompt.sessionId]?.at !== prompt.at)
		)
			throw new Error(needsUserAnswer);
		updated = withProjectSetting(updated, keys, test);
		parseProjectConfig(updated, root);
		writeAtomic(path, updated);
		delete state.lastPassFingerprint;
		delete state.repoPasses;
		appendLog(root, "audit.jsonl", {
			ts: new Date().toISOString(),
			action: "config-test",
			...auditTarget,
			previous: oldTest,
			test,
			prompt,
		});
		return `trume: set ${keys.join(".")} to ${JSON.stringify(test)}`;
	});
}

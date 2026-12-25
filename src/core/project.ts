import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { z } from "zod";
import { type HookCli, hookClis } from "../hooks/types.ts";
import { parseProjectYaml } from "./project-yaml.ts";

export const configPath = "trume/project.yaml";

export const installModes = ["link", "vendor", "plugin"] as const;

export type InstallMode = (typeof installModes)[number];

export const defaultClis = ["claude", "codex"] as const;

// "both" (Claude Code and Codex) or a comma-separated list of hosts.
export function cliSelection(value: string): HookCli[] | undefined {
	if (value === "both") return [...defaultClis];
	const hosts = value.split(",").map((host) => host.trim());
	return hosts.every((host) =>
		(hookClis as readonly string[]).includes(host),
	) && new Set(hosts).size === hosts.length
		? (hosts as HookCli[])
		: undefined;
}

export const defaultTestGlobs = [
	"**/*.test.*",
	"**/test/**",
	"**/tests/**",
	"**/*.spec.*",
	"**/__tests__/**",
	"**/*_test.*",
	"**/test_*.py",
	"**/*.Tests/**",
] as const;

export const defaultIgnoreGlobs = ["trume/**", ".trume/**", "**/*.md"] as const;

const gateLevels = ["shadow", "soft", "hard"] as const;

export type GateLevel = (typeof gateLevels)[number];

const gateLevel = z.enum(gateLevels);

const defaultGateLevels = {
	verify: "hard",
	tdd: "hard",
} as const;

const nonBlankString = z.string().refine((value) => value.trim().length > 0);

const testCommand = z.preprocess(
	(value) =>
		value === null || (typeof value === "string" && !value.trim())
			? undefined
			: value,
	nonBlankString.optional(),
);

const characterizeCommand = nonBlankString
	.refine((command) => /(?:^|\s)\{test\}(?:\s|$)/.test(command))
	.optional();

// A workspace: child git repos, each with its own checks. Paths stay inside
// the workspace so every file has one workspace-relative name.
const repoSchema = z.object({
	path: nonBlankString.refine(
		(path) =>
			!/^(?:[A-Za-z]:)?[\\/]/.test(path) && !path.split(/[\\/]/).includes(".."),
		{ message: "inside the workspace" },
	),
	// Where a teammate's init clones the repo from. A value that starts with
	// "-" would reach git as an option, so it is rejected.
	remote: nonBlankString
		.refine((remote) => !remote.startsWith("-"), {
			message: "a Git remote URL",
		})
		.optional(),
	mainBranch: nonBlankString.optional(),
	commands: z
		.object({
			test: testCommand,
			characterize: characterizeCommand,
		})
		.default({}),
});

const packageSchema = z.object({
	path: nonBlankString,
	commands: z.object({ test: testCommand }).default({}),
});

const packagesSchema = z
	.preprocess(
		(value) =>
			value && typeof value === "object" && !Array.isArray(value)
				? Object.entries(value)
				: null,
		z.array(z.tuple([nonBlankString, packageSchema])),
	)
	.transform((entries) => Object.fromEntries(entries));

export function relativePackagePath(path: string): string | undefined {
	const portable = path.replaceAll("\\", "/");
	const normalized = posix.normalize(portable).replace(/\/$/, "");
	if (
		!normalized ||
		normalized === "." ||
		portable.startsWith("/") ||
		portable.includes(":") ||
		/[\r\n\0]/.test(portable) ||
		portable.split("/").includes("..")
	)
		return undefined;
	return normalized;
}

export function packagePathKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

// The package folder as Git reports it: symlinks inside the project resolved.
export function realPackageFolder(root: string, path: string): string {
	const realRoot = realpathSync(root);
	let existing = join(realRoot, path);
	while (!lstatSync(existing, { throwIfNoEntry: false }))
		existing = dirname(existing);
	const fromRoot = relative(realRoot, realpathSync(existing));
	if (
		isAbsolute(fromRoot) ||
		fromRoot === ".." ||
		fromRoot.startsWith(`..${sep}`)
	)
		throw new Error(
			`${configPath}: package path ${path} must be inside the project`,
		);
	if (!statSync(existing).isDirectory())
		throw new Error(`${configPath}: package path ${path} must be a folder`);
	const tail = relative(existing, join(realRoot, path));
	const folder = join(fromRoot, tail).split(sep).join("/");
	if (folder === ".")
		throw new Error(
			`${configPath}: package path ${path} must be inside the project`,
		);
	return folder;
}

function validatePackageFolders(
	root: string,
	packages: ProjectConfig["packages"],
): void {
	if (!packages) return;
	for (const pkg of Object.values(packages))
		pkg.path = realPackageFolder(root, pkg.path);
	validatePackageOverlap(Object.values(packages).map(({ path }) => path));
}

function validatePackageOverlap(paths: string[]): void {
	const seen = new Map<string, string>();
	for (const path of paths) {
		const key = packagePathKey(path);
		for (const [other, label] of seen) {
			if (
				key === other ||
				key.startsWith(`${other}/`) ||
				other.startsWith(`${key}/`)
			)
				throw new Error(
					`${configPath}: package paths ${label} and ${path} overlap`,
				);
		}
		seen.set(key, path);
	}
}

const projectSchema = z.looseObject({
	// The modes trume init writes; a typo would silently pick no mode rules.
	mode: z.enum(["idea", "docs", "inherit", "migration"]).optional(),
	mainBranch: nonBlankString.optional(),
	// Earlier trume versions generated "reference" for the machine plugin.
	install: z
		.enum([...installModes, "reference"])
		.default("plugin")
		.transform((mode) => (mode === "reference" ? "plugin" : mode)),
	clis: z
		.array(z.enum(hookClis))
		.min(1)
		.refine((clis) => clis.length === new Set(clis).size)
		.default([...defaultClis]),
	language: nonBlankString.optional(),
	readOnly: z.array(nonBlankString).default([]),
	repos: z.record(z.string().regex(/^[A-Za-z0-9_.-]+$/), repoSchema).optional(),
	packages: packagesSchema.optional(),
	approvals: z
		.looseObject({ migrationCutover: z.boolean().default(true) })
		.default({ migrationCutover: true }),
	commands: z
		.looseObject({
			test: testCommand,
			typecheck: nonBlankString.optional(),
			lint: nonBlankString.optional(),
			characterize: characterizeCommand,
			build: nonBlankString.optional(),
			timeout: z.number().int().positive().default(300),
		})
		.default({ timeout: 300 }),
	paths: z
		.looseObject({
			tests: z
				.array(nonBlankString)
				.min(1)
				.default([...defaultTestGlobs]),
			ignore: z.array(nonBlankString).default([...defaultIgnoreGlobs]),
			source: z.array(nonBlankString).min(1).optional(),
		})
		.default({
			tests: [...defaultTestGlobs],
			ignore: [...defaultIgnoreGlobs],
		}),
	// single: tasks run one after another; multi: tasks may run in parallel.
	execution: z.enum(["single", "multi"]).default("single"),
	maxParallel: z.number().int().positive().default(3),
	ui: z
		.looseObject({
			mockups: z
				.enum(["ask", "ascii", "browser", "artifact"])
				.default("browser"),
		})
		.default({ mockups: "browser" }),
	// Legacy projects used advisor for the debugger reminder.
	debugger: z.boolean().optional(),
	advisor: z.boolean().optional(),
	skillSignals: z
		.object({
			minSignals: z.number().int().positive().default(3),
			minSessions: z.number().int().positive().default(2),
		})
		.default({ minSignals: 3, minSessions: 2 }),
	// Enforcement level per gate; lock and system are always hard unless the
	// user opens them with an override.
	gates: z
		.object({
			verify: gateLevel.default("hard"),
			tdd: gateLevel.default("hard"),
		})
		.default(defaultGateLevels),
});

export type RepoConfig = z.infer<typeof repoSchema>;

export type ProjectConfig = {
	mode?: string;
	mainBranch?: string;
	install: InstallMode;
	clis: HookCli[];
	language?: string;
	readOnly?: string[];
	repos?: Record<string, RepoConfig>;
	packages?: Record<string, z.infer<typeof packageSchema>>;
	migrationCutover?: boolean;
	commands: {
		test?: string;
		typecheck?: string;
		lint?: string;
		characterize?: string;
		build?: string;
		timeout: number;
	};
	paths: { tests: string[]; ignore: string[]; source?: string[] };
	execution: "single" | "multi";
	maxParallel: number;
	ui: { mockups: "ask" | "ascii" | "browser" | "artifact" };
	debugger: boolean;
	skillSignals: { minSignals: number; minSessions: number };
	gates: Record<keyof typeof defaultGateLevels, GateLevel>;
};

export function readProjectConfig(projectRoot: string): ProjectConfig {
	return parseProjectConfig(
		readFileSync(join(projectRoot, configPath), "utf8"),
		projectRoot,
	);
}

export function parseProjectConfig(
	input: string,
	projectRoot?: string,
): ProjectConfig {
	const yaml = parseProjectYaml(input);
	if (yaml.packages !== undefined && yaml.repos !== undefined)
		throw new Error(`${configPath}: packages and repos cannot both be set`);
	const result = projectSchema.safeParse(yaml);
	if (!result.success) {
		const issue = result.error.issues[0];
		const field = issue?.path.join(".");
		if (issue?.path[0] === "readOnly") {
			throw new Error(
				`${configPath}: readOnly must be a list of non-empty repository paths`,
			);
		}
		if (
			issue?.path.at(-2) === "commands" &&
			issue.path.at(-1) === "characterize"
		) {
			throw new Error(
				`${configPath}: ${field} must include a standalone {test} argument`,
			);
		}
		if (issue?.path[0] === "repos") {
			throw new Error(
				`${configPath}: repos must map a name (letters, digits, . _ -) to { path, remote, commands }, with each path a folder inside the workspace (${field})`,
			);
		}
		if (issue?.path[0] === "packages")
			throw new Error(
				`${configPath}: packages must map names to { path, commands } with an optional test command (${field})`,
			);
		if (field === "ui.mockups") {
			throw new Error(
				`${configPath}: ui.mockups must be ask, ascii, browser or artifact`,
			);
		}
		if (field?.startsWith("skillSignals.")) {
			throw new Error(`${configPath}: ${field} must be a positive integer`);
		}
		if (field === "install")
			throw new Error(`${configPath}: install must be link, vendor or plugin`);
		if (field === "mode")
			throw new Error(
				`${configPath}: mode must be idea, docs, inherit or migration`,
			);
		if (issue?.path[0] === "clis") {
			throw new Error(
				`${configPath}: clis must be a non-empty list of distinct values from claude, codex, cursor or agy`,
			);
		}
		const description =
			field === "commands.test" ||
			field === "commands.typecheck" ||
			field === "commands.lint" ||
			field === "commands.build" ||
			field === "mainBranch" ||
			field === "language"
				? "must be a non-empty string"
				: field === "advisor" ||
						field === "debugger" ||
						field === "approvals.migrationCutover"
					? "must be a boolean"
					: field === "execution"
						? "must be single or multi"
						: field?.startsWith("gates.")
							? "must be shadow, soft or hard"
							: field === "commands.timeout" || field === "maxParallel"
								? "must be a positive integer"
								: field?.startsWith("paths.")
									? "must be a list of non-empty strings"
									: "must be a YAML map";
		const label = field?.startsWith("paths.")
			? issue?.path.slice(0, 2).join(".")
			: field;
		throw new Error(`${configPath}: ${label} ${description}`);
	}
	const { repos, packages } = result.data;
	if (packages) {
		for (const [name, pkg] of Object.entries(packages)) {
			const path = relativePackagePath(pkg.path);
			if (!path)
				throw new Error(
					`${configPath}: packages.${name}.path must be a relative folder inside the project`,
				);
			pkg.path = path;
		}
		validatePackageOverlap(Object.values(packages).map(({ path }) => path));
		if (projectRoot !== undefined)
			validatePackageFolders(projectRoot, packages);
	}
	const { test, typecheck, lint, build, characterize, timeout } =
		result.data.commands;
	const { tests, ignore, source } = result.data.paths;
	return {
		...(result.data.mode !== undefined && { mode: result.data.mode }),
		...(result.data.mainBranch !== undefined && {
			mainBranch: result.data.mainBranch,
		}),
		install: result.data.install,
		clis: result.data.clis,
		...(result.data.language !== undefined && {
			language: result.data.language,
		}),
		readOnly: result.data.readOnly,
		...(repos && { repos }),
		...(packages && { packages }),
		migrationCutover: result.data.approvals.migrationCutover,
		commands: {
			...(test !== undefined && { test }),
			...(typecheck !== undefined && { typecheck }),
			...(lint !== undefined && { lint }),
			...(build !== undefined && { build }),
			...(characterize !== undefined && { characterize }),
			timeout,
		},
		paths: { tests, ignore, ...(source !== undefined && { source }) },
		execution: result.data.execution,
		maxParallel: result.data.maxParallel,
		ui: { mockups: result.data.ui.mockups },
		debugger: result.data.debugger ?? result.data.advisor ?? true,
		skillSignals: result.data.skillSignals,
		gates: result.data.gates,
	};
}

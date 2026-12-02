import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { z } from "zod";
import type { HookCli } from "./types.ts";

const configPath = "trume/project.yaml";
export const installModes = ["link", "vendor", "plugin"] as const;
export type InstallMode = (typeof installModes)[number];
export const defaultClis = ["claude", "codex"] as const;

export function cliSelection(value: string): HookCli[] | undefined {
	if (value === "both") return [...defaultClis];
	if (value === "claude" || value === "codex") return [value];
	return undefined;
}
export const defaultTestGlobs = [
	"**/*.test.*",
	"**/test/**",
	"**/tests/**",
] as const;
export const defaultIgnoreGlobs = ["trume/**", ".trume/**", "**/*.md"] as const;

export type CliModelTiers = {
	strong: string;
	small: string;
	debugger?: string;
};

export type ModelsConfig = {
	claude: CliModelTiers;
	codex: CliModelTiers;
};

export const defaultModels: ModelsConfig = {
	claude: { strong: "sonnet", small: "haiku" },
	codex: {
		strong: "gpt-6.2-sol",
		small: "gpt-6-luna",
	},
};

export const gateLevels = ["shadow", "soft", "hard"] as const;
export type GateLevel = (typeof gateLevels)[number];
const gateLevel = z.enum(gateLevels);
const defaultGateLevels = {
	verify: "hard",
	tdd: "hard",
	guard: "hard",
	context: "soft",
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
// z.object (not looseObject) drops unknown keys, so the parsed value already
// has the ModelsConfig shape.
const cliModelsSchema = (defaults: CliModelTiers) =>
	z
		.object({
			strong: nonBlankString.default(defaults.strong),
			small: nonBlankString.default(defaults.small),
			debugger: nonBlankString.optional(),
			advisor: nonBlankString.optional(),
		})
		.transform(
			({ strong, small, debugger: debuggerModel, advisor }): CliModelTiers => {
				const model = debuggerModel ?? advisor;
				return {
					strong,
					small,
					...(model !== undefined && { debugger: model }),
				};
			},
		)
		.default(defaults);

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

function validatePackageFolders(
	root: string,
	packages: ProjectConfig["packages"],
): void {
	if (!packages || !Object.keys(packages).length) return;
	const realRoot = realpathSync(root);
	const folders = Object.values(packages).map(({ path }) => {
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
	});
	validatePackageOverlap(folders);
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
	// Earlier trume versions generated "reference" for the machine plugin.
	install: z
		.enum([...installModes, "reference"])
		.default("plugin")
		.transform((mode) => (mode === "reference" ? "plugin" : mode)),
	clis: z
		.array(z.enum(defaultClis))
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
	models: z
		.object({
			claude: cliModelsSchema(defaultModels.claude),
			codex: cliModelsSchema(defaultModels.codex),
		})
		.default(defaultModels),
	// single: tasks run one after another; multi: tasks may run in parallel.
	execution: z.enum(["single", "multi"]).default("single"),
	maxParallel: z.number().int().positive().default(3),
	simplify: z.boolean().default(true),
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
			guard: gateLevel.default("hard"),
			context: gateLevel.default("soft"),
		})
		.default(defaultGateLevels),
	// Session tokens past which the agent hands off once the current task or
	// step is finished. `warn` and `stepHandoff` are read from older projects
	// but no longer trigger anything.
	context: z
		.object({
			warn: z.number().int().positive().default(100_000),
			handoff: z.number().int().positive().default(150_000),
			stepHandoff: z.number().int().positive().default(60_000),
		})
		.default({ warn: 100_000, handoff: 150_000, stepHandoff: 60_000 }),
});

export type RepoConfig = z.infer<typeof repoSchema>;

export type ProjectConfig = {
	mode?: string;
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
	models: ModelsConfig;
	execution: "single" | "multi";
	maxParallel: number;
	simplify: boolean;
	ui: { mockups: "ask" | "ascii" | "browser" | "artifact" };
	debugger: boolean;
	skillSignals: { minSignals: number; minSessions: number };
	context: { warn: number; handoff: number; stepHandoff: number };
	gates: Record<keyof typeof defaultGateLevels, GateLevel>;
};

type YamlLine = { number: number; indent: number; text: string };

function yamlError(line: number, message: string): never {
	throw new Error(`${configPath} line ${line}: ${message}`);
}

function splitUnquoted(text: string, separator: "#" | ","): string[] {
	const parts: string[] = [];
	let start = 0;
	let quote = "";
	for (let index = 0; index < text.length; index++) {
		const char = text.charAt(index);
		const previous = text.charAt(index - 1);
		if (quote) {
			if (
				(quote === '"' && char === "\\") ||
				(quote === "'" && char === "'" && text[index + 1] === "'")
			) {
				index++;
			} else if (char === quote) {
				quote = "";
			}
		} else if (
			(char === '"' || char === "'") &&
			(!previous || /[\s[,=:]/.test(previous))
		) {
			quote = char;
		} else if (char === separator) {
			if (separator === "#") {
				if (!previous || /\s/.test(previous)) return [text.slice(0, index)];
			} else {
				parts.push(text.slice(start, index));
				start = index + 1;
			}
		}
	}
	return [...parts, text.slice(start)];
}

const yamlEntry = /^([\w.-]+|"(?:[^"\\]|\\.)*"):(?:[ \t]+(.*)|$)/;
const yamlKey = (key: string) =>
	key.startsWith('"') ? (JSON.parse(key) as string) : key;

// Edit one scalar in a block map without reserializing the surrounding config.
export function withProjectSetting(
	text: string,
	keys: string[],
	value: string,
): string {
	const newline = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);
	let start = 0;
	let end = lines.length;
	for (const [depth, key] of keys.entries()) {
		const indent = "  ".repeat(depth);
		const label = /^[\w.-]+$/.test(key) ? key : JSON.stringify(key);
		let index = start;
		for (; index < end; index++) {
			const line = (lines[index] ?? "").replace(/^\uFEFF/, "");
			const match = line.startsWith(indent)
				? yamlEntry.exec(line.slice(indent.length))
				: null;
			if (match?.[1] && yamlKey(match[1]) === key) break;
		}
		const leaf = depth === keys.length - 1;
		const entry = `${indent}${label}:${leaf ? ` ${JSON.stringify(value)}` : ""}`;
		if (index === end) {
			if (index === lines.length && lines.at(-1) === "") index--;
			lines.splice(index, 0, entry);
			end++;
		} else {
			const line = lines[index] ?? "";
			const [content = ""] = splitUnquoted(line, "#");
			lines[index] =
				`${line.startsWith("\uFEFF") ? "\uFEFF" : ""}${entry}${line.slice(content.trimEnd().length)}`;
		}
		start = index + 1;
		for (let next = start; next < end; next++) {
			const line = lines[next] ?? "";
			if (
				line.trim() &&
				!line.trimStart().startsWith("#") &&
				!line.startsWith(`${indent}  `)
			) {
				end = next;
				break;
			}
		}
	}
	return lines.join(newline);
}

export function withProjectClis(
	text: string,
	clis: readonly HookCli[],
): string {
	const newline = text.includes("\r\n") ? "\r\n" : "\n";
	const setting = `clis: [${clis.join(", ")}]`;
	const lines = text.split(/\r?\n/);
	const index = lines.findIndex((line) =>
		/^\uFEFF?clis:(?:[ \t]|$)/.test(line),
	);
	const line = lines[index];
	if (line === undefined) {
		return `${text}${text && !text.endsWith("\n") ? newline : ""}${setting}${newline}`;
	}
	const [value = ""] = splitUnquoted(line, "#");
	lines[index] =
		`${line.startsWith("\uFEFF") ? "\uFEFF" : ""}${setting}${line.slice(value.trimEnd().length)}`;
	if (value.trimEnd().endsWith(":")) {
		for (let i = index + 1; i < lines.length; ) {
			const next = lines[i] ?? "";
			if (/^ {2}- /.test(next)) lines.splice(i, 1);
			else if (/^\s*(?:#|$)/.test(next)) i++;
			else break;
		}
	}
	return lines.join(newline);
}

function scalar(text: string, line: number): string | number | boolean | null {
	if (text.startsWith("'")) {
		if (/^'(?:[^']|'')*'$/.test(text)) {
			return text.slice(1, -1).replaceAll("''", "'");
		}
		return yamlError(line, "invalid single-quoted string");
	}
	if (text.startsWith('"')) {
		try {
			return JSON.parse(text) as string;
		} catch {
			return yamlError(line, "invalid double-quoted string");
		}
	}
	if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
		return Number(text);
	}
	if (/^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
	if (!text || /^(null|~)$/i.test(text)) return null;
	if (/^[[\]{}|>&*!%@`]|:(?:\s|$)/.test(text)) {
		return yamlError(line, "unsupported YAML value");
	}
	return text;
}

function listItem(text: string, line: number): string {
	const value = scalar(text.trim(), line);
	if (typeof value !== "string")
		return yamlError(line, "list items must be strings");
	return value;
}

function parseValue(text: string, line: number): unknown {
	if (text === "{}") return {};
	if (!text.startsWith("[")) return scalar(text, line);
	if (!text.endsWith("]")) return yamlError(line, "list is missing ]");
	const items = splitUnquoted(text.slice(1, -1), ",");
	if (!items.at(-1)?.trim()) items.pop();
	return items.map((item) => {
		const value = item.trim();
		if (!/^['"]/.test(value) && /[[\]{}]/.test(value)) {
			return yamlError(line, "list item has an unquoted bracket");
		}
		return listItem(value, line);
	});
}

function parseProjectYaml(input: string): Record<string, unknown> {
	const lines: YamlLine[] = [];
	for (const [index, raw] of input
		.replace(/^\uFEFF/, "")
		.split(/\r?\n/)
		.entries()) {
		const [value = ""] = splitUnquoted(raw, "#");
		const content = value.trimEnd();
		const text = content.trimStart();
		if (!text) continue;
		const indent = content.length - text.length;
		if (/[^ ]/.test(content.slice(0, indent)) || indent % 2 !== 0) {
			yamlError(index + 1, "indent in steps of 2 spaces");
		}
		lines.push({ number: index + 1, indent, text });
	}

	let index = 0;
	function map(indent: number, packageNames = false): Record<string, unknown> {
		const entries = new Map<string, unknown>();
		const seen = new Set<string>();
		while (index < lines.length) {
			const line = lines[index];
			if (!line || line.indent < indent) break;
			if (line.indent !== indent) yamlError(line.number, "invalid indent");
			const [, label, value = ""] = yamlEntry.exec(line.text) ?? [];
			if (!label || (!packageNames && label.startsWith('"')))
				return yamlError(line.number, "expected key: value");
			const key = yamlKey(label);
			if (seen.has(key)) yamlError(line.number, `duplicate key ${key}`);
			seen.add(key);
			index++;
			const next = lines[index];
			if (value || !next || next.indent <= indent) {
				// `commands:` left with no lines under it means the same as no
				// `commands:` at all, so its defaults apply.
				if (value) entries.set(key, parseValue(value, line.number));
				continue;
			}
			if (next.indent !== indent + 2) yamlError(next.number, "invalid indent");
			if (!next.text.startsWith("- ")) {
				entries.set(key, map(indent + 2, indent === 0 && key === "packages"));
				continue;
			}
			// Block sequences: lists written one `- value` per line.
			const items: string[] = [];
			while (index < lines.length) {
				const item = lines[index];
				if (!item || item.indent <= indent) break;
				if (item.indent !== indent + 2 || !item.text.startsWith("- ")) {
					yamlError(item.number, "expected a list item: - value");
				}
				items.push(listItem(item.text.slice(2), item.number));
				index++;
			}
			entries.set(key, items);
		}
		return Object.fromEntries(entries);
	}

	return map(0);
}

const normalizeGlobPath = (value: string) =>
	value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");

function globToRegExp(pattern: string): RegExp {
	const normalized = normalizeGlobPath(pattern);
	let source = "^";
	for (let i = 0; i < normalized.length; ) {
		if (normalized.startsWith("**/", i)) {
			source += "(?:.+/)?";
			i += 3;
		} else if (normalized.startsWith("/**/", i)) {
			source += "(?:/|/.+/)";
			i += 4;
		} else if (normalized.startsWith("/**", i) && i + 3 === normalized.length) {
			source += "/.*";
			i += 3;
		} else if (normalized.startsWith("**", i)) {
			source += ".*";
			i += 2;
		} else if (normalized[i] === "*") {
			source += "[^/]*";
			i++;
		} else if (normalized[i] === "?") {
			source += "[^/]";
			i++;
		} else {
			source += normalized.charAt(i).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			i++;
		}
	}
	source += "$";
	return new RegExp(source, process.platform === "win32" ? "i" : "");
}

export function matchesGlob(relativePath: string, pattern: string): boolean {
	return globToRegExp(pattern).test(normalizeGlobPath(relativePath));
}

export function matchesAnyGlob(
	relativePath: string,
	patterns: readonly string[],
): boolean {
	return patterns.some((pattern) => matchesGlob(relativePath, pattern));
}

// A plan task's Files entry is a file, a folder (`src/auth/`) or a glob.
export function plannedFile(path: string, files: readonly string[]): boolean {
	return (
		matchesAnyGlob(path, files) ||
		files.some((entry) => entry.endsWith("/") && path.startsWith(entry))
	);
}

const openEntry = (entry: string) =>
	/[*?[{]/.test(entry) || entry.endsWith("/");
const fixedPrefix = (entry: string) => entry.split(/[*?[{]/)[0] ?? "";

// Two Files entries may name the same file. Two folders or globs overlap when
// one's fixed prefix contains the other's, which may over-report but never
// misses a shared file.
export function plannedFilesOverlap(a: string, b: string): boolean {
	if (a === b) return true;
	if (!openEntry(a) || !openEntry(b))
		return plannedFile(a, [b]) || plannedFile(b, [a]);
	const [pa, pb] = [fixedPrefix(a), fixedPrefix(b)];
	return pa.startsWith(pb) || pb.startsWith(pa);
}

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
		if (issue?.path[0] === "clis") {
			throw new Error(
				`${configPath}: clis must be a non-empty list of distinct values from claude or codex`,
			);
		}
		const description =
			field === "commands.test" ||
			field === "commands.typecheck" ||
			field === "commands.lint" ||
			field === "commands.build" ||
			field?.startsWith("models.claude.") ||
			field?.startsWith("models.codex.")
				? "must be a non-empty string"
				: field === "advisor" ||
						field === "debugger" ||
						field === "simplify" ||
						field === "approvals.migrationCutover"
					? "must be a boolean"
					: field === "execution"
						? "must be single or multi"
						: field?.startsWith("gates.")
							? "must be shadow, soft or hard"
							: field?.startsWith("context.")
								? "must be a positive integer (handoff not below warn)"
								: field === "commands.timeout" || field === "maxParallel"
									? "must be a positive integer"
									: field?.startsWith("paths.tests") ||
											field?.startsWith("paths.ignore")
										? "must be a list of non-empty strings"
										: "must be a YAML map";
		const label = field?.startsWith("paths.tests")
			? "paths.tests"
			: field?.startsWith("paths.ignore")
				? "paths.ignore"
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
		models: result.data.models,
		execution: result.data.execution,
		maxParallel: result.data.maxParallel,
		simplify: result.data.simplify,
		ui: { mockups: result.data.ui.mockups },
		debugger: result.data.debugger ?? result.data.advisor ?? true,
		skillSignals: result.data.skillSignals,
		context: result.data.context,
		gates: result.data.gates,
	};
}

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../src/core/init.ts";
import {
	defaultIgnoreGlobs,
	defaultModels,
	defaultTestGlobs,
	matchesAnyGlob,
	matchesGlob,
	readProjectConfig,
} from "../src/core/project.ts";

let root: string;
let config: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-config-"));
	mkdirSync(join(root, "trume"));
	config = join(root, "trume", "project.yaml");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("reads the project file trume init writes from the template", () => {
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			scripts: { test: "t", build: "b", lint: "l", typecheck: "c" },
		}),
	);
	writeFileSync(join(root, "bun.lock"), "");
	initProject(root, { mode: "idea", language: "English", force: false });
	expect(readProjectConfig(root)).toEqual({
		mode: "idea",
		install: "link",
		language: "English",
		readOnly: [],
		migrationCutover: true,
		commands: {
			test: "bun run test",
			timeout: 300,
		},
		paths: {
			tests: [...defaultTestGlobs],
			ignore: [...defaultIgnoreGlobs],
			source: ["src/**"],
		},
		models: defaultModels,
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		simplify: true,
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		context: { warn: 100000, handoff: 150000, stepHandoff: 60000 },
		gates: { verify: "hard", tdd: "hard", guard: "hard", context: "soft" },
	});
});

test("supports the four mockup presentation modes and rejects unknown modes", () => {
	for (const mode of ["ask", "ascii", "browser", "artifact"] as const) {
		writeFileSync(config, `ui:\n  mockups: ${mode}\n`);
		expect(readProjectConfig(root).ui.mockups).toBe(mode);
	}
	writeFileSync(config, "ui:\n  mockups: pdf\n");
	expect(() => readProjectConfig(root)).toThrow("ui.mockups");
});

test("defaults timeout, paths, and leaves verification disabled without a test command", () => {
	writeFileSync(config, "execution: single\n");
	expect(readProjectConfig(root)).toEqual({
		install: "plugin",
		readOnly: [],
		migrationCutover: true,
		commands: { timeout: 300 },
		paths: {
			tests: [...defaultTestGlobs],
			ignore: [...defaultIgnoreGlobs],
		},
		models: defaultModels,
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		simplify: true,
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		context: { warn: 100000, handoff: 150000, stepHandoff: 60000 },
		gates: { verify: "hard", tdd: "hard", guard: "hard", context: "soft" },
	});
	writeFileSync(
		config,
		'commands:\n  build: bun run build\n  timeout: 10\npaths:\n  tests: ["spec/**/*.spec.ts"]\n  ignore: ["docs/**"]\n',
	);
	expect(readProjectConfig(root)).toEqual({
		commands: { build: "bun run build", timeout: 10 },
		install: "plugin",
		readOnly: [],
		migrationCutover: true,
		paths: {
			tests: ["spec/**/*.spec.ts"],
			ignore: ["docs/**"],
		},
		models: defaultModels,
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		simplify: true,
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		context: { warn: 100000, handoff: 150000, stepHandoff: 60000 },
		gates: { verify: "hard", tdd: "hard", guard: "hard", context: "soft" },
	});
});

test("accepts legacy reference installs and rejects unknown install modes", () => {
	writeFileSync(config, "install: reference\n");
	expect(readProjectConfig(root).install).toBe("plugin");
	writeFileSync(config, "install: shared\n");
	expect(() => readProjectConfig(root)).toThrow(
		"install must be link, vendor or plugin",
	);
});

test("parses quotes, comments, nested maps, and inline string lists", () => {
	writeFileSync(
		config,
		[
			"commands:",
			"  test: 'echo ''a # b'' and \"c\"' # comment",
			"  timeout: 12 # seconds",
			"  optional:",
			"    paths: [src, \"one, two\", 'literal # text'] # comment",
			"    enabled: false",
		].join("\n"),
	);
	expect(readProjectConfig(root)).toEqual({
		commands: { test: "echo 'a # b' and \"c\"", timeout: 12 },
		install: "plugin",
		readOnly: [],
		migrationCutover: true,
		paths: {
			tests: [...defaultTestGlobs],
			ignore: [...defaultIgnoreGlobs],
		},
		models: defaultModels,
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		simplify: true,
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		context: { warn: 100000, handoff: 150000, stepHandoff: 60000 },
		gates: { verify: "hard", tdd: "hard", guard: "hard", context: "soft" },
	});
	writeFileSync(
		config,
		'commands:\n  test: "echo \\"a # b\\"" # trailing comment\n',
	);
	expect(readProjectConfig(root).commands.test).toBe('echo "a # b"');
});

test.each([
	["commands:\n   test: bun test\n", 2],
	["commands:\n  test bun test\n", 2],
	["name: 'unterminated\n", 1],
	['paths: ["one", two\n', 1],
	["name: one\nname: two\n", 2],
] as const)("reports the line of invalid YAML %p", (yaml, line) => {
	writeFileSync(config, yaml);
	expect(() => readProjectConfig(root)).toThrow(
		`trume/project.yaml line ${line}:`,
	);
});

test.each(['"300"', "0", "-1", "1.5", "true"])(
	"rejects timeout %s",
	(timeout) => {
		writeFileSync(config, `commands:\n  timeout: ${timeout}\n`);
		expect(() => readProjectConfig(root)).toThrow(
			"commands.timeout must be a positive integer",
		);
	},
);

test.each(['""', '"  "', "null"])(
	"treats test command %s as unset",
	(command) => {
		writeFileSync(config, `commands:\n  test: ${command}\n`);
		expect(readProjectConfig(root).commands.test).toBeUndefined();
	},
);

test.each(["false"])("rejects test command %s", (command) => {
	writeFileSync(config, `commands:\n  test: ${command}\n`);
	expect(() => readProjectConfig(root)).toThrow(
		"commands.test must be a non-empty string",
	);
});

test("rejects commands with the wrong type", () => {
	writeFileSync(config, "commands: [bun]\n");
	expect(() => readProjectConfig(root)).toThrow("commands must be a YAML map");
});

test("allows disabling advisor reminders", () => {
	writeFileSync(config, "advisor: false\n");
	expect(readProjectConfig(root).debugger).toBe(false);
});

test("reads legacy repository paths and the migration cutover approval setting", () => {
	writeFileSync(
		config,
		'readOnly:\n  - "../old API"\n  - /old-ui\napprovals:\n  migrationCutover: false\n',
	);
	expect(readProjectConfig(root)).toMatchObject({
		readOnly: ["../old API", "/old-ui"],
		migrationCutover: false,
	});
	for (const [input, field] of [
		['readOnly: [""]', "readOnly"],
		["readOnly: ../old", "readOnly"],
		['approvals:\n  migrationCutover: "false"', "approvals.migrationCutover"],
	] as const) {
		writeFileSync(config, input);
		expect(() => readProjectConfig(root)).toThrow(field);
	}
});

test("reads execution: multi and rejects other values", () => {
	writeFileSync(config, "execution: multi\n");
	expect(readProjectConfig(root).execution).toBe("multi");
	writeFileSync(config, "execution: parallel\n");
	expect(() => readProjectConfig(root)).toThrow(
		"trume/project.yaml: execution must be single or multi",
	);
});

test("accepts parallel execution for workspaces in every mode", () => {
	const workspace = "execution: multi\nrepos:\n  api:\n    path: api\n";
	for (const mode of ["idea", "docs", "inherit", "migration"]) {
		writeFileSync(config, `mode: ${mode}\n${workspace}`);
		expect(readProjectConfig(root)).toMatchObject({
			mode,
			execution: "multi",
			repos: { api: { path: "api" } },
		});
	}
});

test("repo characterization commands require a standalone {test} argument", () => {
	const workspace = "repos:\n  api:\n    path: api\n    commands:\n";
	writeFileSync(config, `${workspace}      characterize: node --test {test}\n`);
	expect(readProjectConfig(root).repos?.api?.commands.characterize).toBe(
		"node --test {test}",
	);
	writeFileSync(
		config,
		`${workspace}      characterize: node --test path/{test}\n`,
	);
	expect(() => readProjectConfig(root)).toThrow(
		"repos.api.commands.characterize must include a standalone {test} argument",
	);
});

test("reports an invalid advisor setting", () => {
	writeFileSync(config, 'advisor: "x"\n');
	expect(() => readProjectConfig(root)).toThrow(
		"trume/project.yaml: advisor must be a boolean",
	);
});

test("rejects invalid paths.tests entries", () => {
	writeFileSync(config, "paths:\n  tests: []\n");
	expect(() => readProjectConfig(root)).toThrow(
		"paths.tests must be a list of non-empty strings",
	);
	writeFileSync(config, 'paths:\n  tests: ["  "]\n');
	expect(() => readProjectConfig(root)).toThrow(
		"paths.tests must be a list of non-empty strings",
	);
});

test("matches POSIX and Windows paths against glob patterns", () => {
	expect(matchesGlob("foo.test.ts", "**/*.test.*")).toBe(true);
	expect(matchesGlob("src/core/foo.test.ts", "**/*.test.*")).toBe(true);
	expect(matchesGlob("src\\core\\foo.test.ts", "**/*.test.*")).toBe(true);
	expect(matchesGlob("src/core/foo.ts", "**/*.test.*")).toBe(false);

	expect(matchesGlob("test/guard.ts", "**/test/**")).toBe(true);
	expect(matchesGlob("packages/a/test/unit/x.ts", "**/test/**")).toBe(true);
	expect(matchesGlob("src/testing/x.ts", "**/test/**")).toBe(false);

	expect(matchesGlob("trume/project.yaml", "trume/**")).toBe(true);
	expect(matchesGlob("README.md", "**/*.md")).toBe(true);
	expect(matchesGlob("src/a1.ts", "src/a?.ts")).toBe(true);
	expect(matchesGlob("src/a12.ts", "src/a?.ts")).toBe(false);

	expect(matchesAnyGlob("test\\verify.test.ts", defaultTestGlobs)).toBe(true);
	expect(matchesAnyGlob("src\\core\\guard.ts", defaultTestGlobs)).toBe(false);
});

test("reads full and partial models overrides for claude and codex", () => {
	writeFileSync(
		config,
		[
			"models:",
			"  claude:",
			"    strong: opus",
			"    small: haiku",
			"    advisor: opus",
			"  codex:",
			"    strong: gpt-6.2-sol",
			"    small: gpt-5.6-luna",
		].join("\n"),
	);
	expect(readProjectConfig(root).models).toEqual({
		claude: { strong: "opus", small: "haiku", debugger: "opus" },
		codex: {
			strong: "gpt-6.2-sol",
			small: "gpt-5.6-luna",
		},
	});

	writeFileSync(config, "models:\n  codex:\n    small: gpt-6-luna\n");
	expect(readProjectConfig(root).models).toEqual({
		claude: defaultModels.claude,
		codex: { ...defaultModels.codex, small: "gpt-6-luna" },
	});
});

test.each([
	["models: bad\n", "trume/project.yaml: models"],
	["models:\n  claude: bad\n", "trume/project.yaml: models.claude"],
	["models:\n  codex: []\n", "trume/project.yaml: models.codex"],
	[
		'models:\n  claude:\n    strong: ""\n',
		"trume/project.yaml: models.claude.strong",
	],
	[
		'models:\n  codex:\n    small: "  "\n',
		"trume/project.yaml: models.codex.small",
	],
] as const)("rejects invalid models entry %p", (yaml, message) => {
	writeFileSync(config, yaml);
	expect(() => readProjectConfig(root)).toThrow(message);
});

test("a map key left empty falls back to its defaults and mode must be known", () => {
	writeFileSync(config, "commands:\ngates:\nui:\nmode: idea\n");
	expect(readProjectConfig(root)).toMatchObject({
		commands: { timeout: 300 },
		gates: { verify: "hard" },
		ui: { mockups: "browser" },
	});
	writeFileSync(config, "mode: Inherit\n");
	expect(() => readProjectConfig(root)).toThrow("mode");
});

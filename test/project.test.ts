import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesAnyGlob, matchesGlob } from "../src/core/globs.ts";
import {
	defaultIgnoreGlobs,
	defaultTestGlobs,
	parseProjectConfig,
	readProjectConfig,
} from "../src/core/project.ts";
import { parseProjectYaml, withProjectClis } from "../src/core/project-yaml.ts";
import { initProject } from "../src/install/init.ts";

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
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		gates: { verify: "hard", tdd: "hard" },
	});
});

test("updates the CLI list while preserving comments and line endings", () => {
	expect(withProjectClis("mode: idea", ["claude"])).toBe(
		"mode: idea\nclis: [claude]\n",
	);
	const original =
		"\uFEFFclis: # selected\r\n  - claude\r\n  # keep this\r\n\r\nmode: idea\r\n";
	expect(withProjectClis(original, ["codex"])).toBe(
		"\uFEFFclis: [codex] # selected\r\n  # keep this\r\n\r\nmode: idea\r\n",
	);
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
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		gates: { verify: "hard", tdd: "hard" },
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
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		gates: { verify: "hard", tdd: "hard" },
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
		execution: "single",
		maxParallel: 3,
		ui: { mockups: "browser" },
		clis: ["claude", "codex"],
		debugger: true,
		skillSignals: { minSignals: 3, minSessions: 2 },
		gates: { verify: "hard", tdd: "hard" },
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

test("rejects commands and project settings with the wrong type", () => {
	for (const [input, diagnostic] of [
		["mode: 'idea", "invalid single-quoted string"],
		['mode: "idea', "invalid double-quoted string"],
		["clis: [true]", "must be strings"],
		["clis: [claude", "missing ]"],
		["clis: {claude}", "unsupported YAML value"],
		["clis: [claude{}]", "unquoted bracket"],
		["clis:\n  - claude\n  codex: true", "expected a list item"],
	] as const) {
		expect(() => parseProjectYaml(input)).toThrow(diagnostic);
	}
	for (const [input, diagnostic] of [
		["repos: bogus", "repos must map"],
		["packages: bogus", "packages must map"],
		["packages:\n  web:\n    path: ../outside", "relative folder"],
		["skillSignals:\n  minSessions: 0", "positive integer"],
		["clis: [claude, claude]", "distinct values"],
		["mode: nope", "mode must be idea, docs, inherit or migration"],
		['language: ""', "language must be a non-empty string"],
		['paths:\n  source: [""]', "paths.source must be a list"],
	] as const) {
		expect(() => parseProjectConfig(input)).toThrow(diagnostic);
	}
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

	expect(
		matchesGlob("src/components/Button.tsx", "src/components/*.{ts,tsx}"),
	).toBe(true);
	expect(
		matchesGlob("src/components/Button.css", "src/components/*.{ts,tsx}"),
	).toBe(false);
	expect(matchesGlob("src/b/index.ts", "src/{a,{b,c}}/index.ts")).toBe(true);
	expect(matchesGlob("src/d/index.ts", "src/{a,{b,c}}/index.ts")).toBe(false);
	expect(matchesGlob("src/{id}/page.tsx", "src/{id}/page.tsx")).toBe(true);
	expect(matchesGlob("src/id/page.tsx", "src/{id}/page.tsx")).toBe(false);
	expect(matchesGlob("src/file2.ts", "src/file[1-3].ts")).toBe(true);
	expect(matchesGlob("src/file4.ts", "src/file[1-3].ts")).toBe(false);
	expect(matchesGlob("src/filea.ts", "src/file[!0-9].ts")).toBe(true);
	expect(matchesGlob("src/file1.ts", "src/file[!0-9].ts")).toBe(false);
	expect(matchesGlob("src/file/.ts", "src/file[!0-9].ts")).toBe(false);
	expect(matchesGlob("src/app/[id]/page.tsx", "src/app/[id]/page.tsx")).toBe(
		true,
	);
	expect(
		matchesGlob("src/app/[user-id]/page.tsx", "src/app/[user-id]/page.tsx"),
	).toBe(true);
	expect(
		matchesGlob("src/app/login/page.tsx", "src/app/[user-id]/page.tsx"),
	).toBe(false);
	expect(matchesGlob("src/x.ts", "src/{unclosed.ts")).toBe(false);
	expect(matchesGlob("src/x.ts", "src/[unclosed.ts")).toBe(false);

	expect(matchesAnyGlob("test\\verify.test.ts", defaultTestGlobs)).toBe(true);
	expect(matchesAnyGlob("src\\core\\guard.ts", defaultTestGlobs)).toBe(false);
});

test("ignores legacy model settings in project YAML", () => {
	expect(parseProjectConfig("models: legacy\n")).not.toHaveProperty("models");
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
test("route globs match literal brackets as well as character classes", () => {
	const pattern = "src/app/[id]/*.{spec,test}.ts";
	expect(matchesGlob("src/app/[id]/page.spec.ts", pattern)).toBe(true);
	expect(matchesGlob("src/app/i/page.test.ts", pattern)).toBe(true);
	expect(matchesGlob("src/app/id/page.spec.ts", pattern)).toBe(false);
});

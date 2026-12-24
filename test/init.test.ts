import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import {
	chmodSync,
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { appendFeedback } from "../src/core/feedback.ts";
import { emptyInputIndex } from "../src/core/inputs.ts";
import {
	inputIndex,
	type Stage,
	stageDirectory,
	stages,
} from "../src/core/layout.ts";
import { parseProjectConfig, readProjectConfig } from "../src/core/project.ts";
import { doctor } from "../src/core/project-commands.ts";
import { recordUserPrompt } from "../src/core/user-turn.ts";
import { documentOrder, renderWorkflow } from "../src/core/workflow.ts";
import {
	detectInit,
	ignoreRepoLines,
	initModes,
	initProject,
	originUrl,
} from "../src/install/init.ts";
import {
	runAddCli,
	runInitCli,
	summarizeFilePlan,
} from "../src/install/init-cli.ts";
import {
	installDigest,
	planAssets,
	readInstallInventory,
	vendorManifest,
} from "../src/install/install-assets.ts";
import {
	refreshLinkSkills,
	removeTaskWorkspaceInstall,
	setupTaskWorkspaceInstall,
} from "../src/install/project-install.ts";
import { runUpgradeCli } from "../src/install/upgrade.ts";
import * as overlayAssets from "../src/overlays/overlay-assets.ts";
import { git } from "./fixtures/git.ts";

const { ChildProcess, spawnSync } = childProcess;

test.each(initModes)(
	"renders the runtime document order and execution rules in %s mode",
	(mode) => {
		for (const execution of ["single", "multi"] as const) {
			const config = parseProjectConfig(
				`mode: ${mode}\nexecution: ${execution}\nmaxParallel: 4\ninstall: link\n`,
			);
			const manual = renderWorkflow(config, "");
			const steps = [
				...manual.matchAll(
					/^\| (RESEARCH|BRAINSTORM|GRILL|SPEC|DESIGN|PLAN) \|/gm,
				),
			].map((match) => match[1]?.toLowerCase());
			expect(steps.filter((step) => step !== "design")).toEqual([
				...documentOrder,
			]);
			expect(steps).toEqual([
				"research",
				"brainstorm",
				"grill",
				"spec",
				"design",
				"plan",
			]);
			expect(manual).toContain(`## ${mode} mode`);
			expect(manual.split("\n").length).toBeLessThan(120);
			expect(manual).toContain(
				execution === "multi"
					? "at most 4 active"
					: "Carry Grill answers straight into Spec",
			);
			expect(manual).toContain("trume/01-research/Fxxx-slug.md");
			expect(manual).toContain("trume/01a-brainstorm/Fxxx-slug.md");
			expect(manual).toContain("trume/07-evaluation/Fxxx-slug.md");
			if (execution === "multi") {
				for (const [step, role] of [
					["RESEARCH", "researcher"],
					["BRAINSTORM", "researcher"],
					["DESIGN", "designer"],
					["PLAN", "planner"],
					["IMPLEMENT · TEST", "tester"],
					["IMPLEMENT · CODE", "implementer"],
					["IMPLEMENT · REFACTOR", "code-simplifier"],
					["IMPLEMENT · REVIEW", "reviewer"],
					["DEBUG", "debugger"],
				]) {
					expect(manual).toContain(`| ${step} | \`${role}\` |`);
				}
			} else {
				expect(manual).toContain(
					"| IMPLEMENT · REFACTOR | `code-simplifier` |",
				);
				expect(manual).toContain("| DEBUG | `debugger` |");
			}
		}
	},
);

let root: string;
const read = (path: string) => readFileSync(join(root, path), "utf8");
const write = (path: string, content: string) => {
	mkdirSync(join(root, path, ".."), { recursive: true });
	writeFileSync(join(root, path), content);
};
const options = { mode: "idea", language: "Vietnamese", force: false } as const;
const files = (dir: string, prefix = ""): string[] =>
	readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.name !== ".git")
		.flatMap((entry) =>
			entry.isDirectory()
				? files(join(dir, entry.name), `${prefix}${entry.name}/`)
				: [`${prefix}${entry.name}`],
		);

class FakeInput extends PassThrough {
	isTTY = true;
	isRaw = false;
	setRawMode(raw: boolean) {
		this.isRaw = raw;
		return this;
	}
}

function terminal(answers: [question: string, keys: string][] = []) {
	const stdin = new FakeInput();
	let output = "";
	let errors = "";
	const stdout = Object.assign(
		new Writable({
			write(chunk, _encoding, callback) {
				const line = stripVTControlCharacters(String(chunk));
				output += line;
				const next = answers[0];
				if (next && line.includes(next[0])) {
					answers.shift();
					queueMicrotask(() => stdin.write(next[1]));
				}
				callback();
			},
		}),
		{ isTTY: true },
	);
	const stderr = new Writable({
		write(chunk, _encoding, callback) {
			errors += String(chunk);
			callback();
		},
	});
	return {
		root,
		stdin,
		stdout,
		stderr,
		output: () => output,
		errors: () => errors,
	};
}

const nextStep =
	'Open Claude Code or Codex here and say what you want to build, for example "Start a feature: outpatient reception".';
const installedCodex = {
	find: (name: string) => (name === "codex" ? "codex" : undefined),
	codexInstalled: () => true,
	run: async () => {
		throw new Error("Unexpected plugin command");
	},
};

// .codex/agents/tester.toml as release 0.5.0-beta.5 wrote it.
const beta5Tester = `# trume-generated: created by trume; configure the model in this agent file.
name = "tester"
description = "Writes requirement tests and verifies that they fail for the missing behavior."
model_reasoning_effort = "medium"
developer_instructions = """
Take the IMPLEMENT TEST step for one assigned task. Use \`trume-tdd\`.

## Inputs and scope
Read the task in \`trume/05-plans/\`, its REQs in \`trume/03-specs/\` and the selected design if relevant.
Write only test files. Use the existing test runner and name the REQ IDs in the new tests.
State assumptions, make surgical changes and define observable checks for the requested behavior.
Check behavior through the interfaces named in the spec.

## Done
Resolve setup and syntax errors before reporting a valid red.
Run the suite and confirm the tests fail because the behavior is missing. Return the command, result and changed test paths so Stop can lock them.
"""
`;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-init-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("trume init", () => {
	test("creates a valid project with the detected commands and the language", () => {
		write(
			"package.json",
			JSON.stringify({
				name: "shop",
				scripts: { test: "vitest run", lint: "eslint .", dev: "vite" },
			}),
		);
		initProject(root, options);
		const config = readProjectConfig(root);
		expect(config.commands.test).toBe("npm run test");
		expect(config.commands.lint).toBeUndefined();
		const bun = mkdtempSync(join(tmpdir(), "trume-init-bun-"));
		try {
			writeFileSync(
				join(bun, "package.json"),
				JSON.stringify({ scripts: { test: "bun test" } }),
			);
			writeFileSync(join(bun, "bun.lockb"), "");
			initProject(bun, options);
			expect(readProjectConfig(bun).commands.test).toBe("bun run test");
		} finally {
			rmSync(bun, { recursive: true, force: true });
		}
		expect(config.commands.build).toBeUndefined();
		const yaml = read("trume/project.yaml");
		expect(yaml).toContain("name: shop");
		expect(yaml).toContain("mode: idea");
		expect(yaml).toContain("language: Vietnamese");
		expect(yaml).not.toContain("requiredPlugins");
		for (const path of [
			"trume/README.md",
			"trume/architecture.md",
			".claude/agents/reviewer.md",
		]) {
			expect(existsSync(join(root, path))).toBe(true);
		}
		expect(read("CLAUDE.md")).toContain("reply to the user in Vietnamese");
		expect(read("AGENTS.md")).toContain("reply to the user in Vietnamese");
		expect(read(".gitignore")).toContain(".trume/");
	});

	test("creates the readme for each stage and an empty input index", () => {
		initProject(root, options);
		for (const [stage, title] of Object.entries(stages))
			expect(read(`${stageDirectory(stage as Stage)}/README.md`)).toStartWith(
				`# ${title}\n`,
			);
		expect(read(inputIndex)).toBe(emptyInputIndex);
		write(inputIndex, "# Indexed inputs\n- a.pdf\n");
		initProject(root, { ...options, force: true });
		expect(read(inputIndex)).toBe("# Indexed inputs\n- a.pdf\n");
		const mergeRow = read("trume/WORKFLOW.md")
			.split("\n")
			.find((line) => line.startsWith("| “merge”"));
		expect(mergeRow).toContain("Features close through Evaluate.");
		expect(mergeRow).not.toContain("trume done");
	});

	test("removes retired link skills on SessionStart refresh and trume upgrade while keeping user files", async () => {
		expect(
			await runInitCli(
				["--yes", "--install", "link", "--cli", "claude"],
				terminal(),
			),
		).toBe(0);
		const sha256 = (text: string) =>
			new Bun.CryptoHasher("sha256").update(text).digest("hex");
		const seedRetired = (folder: string) => {
			const skillPath = `.claude/skills/${folder}/SKILL.md`;
			const markerPath = `.claude/skills/${folder}/.trume-version`;
			const skillBody = `---\nname: ${folder}\n---\n`;
			const markerBody = "0.1.0\n";
			write(skillPath, skillBody);
			write(markerPath, markerBody);
			const inventory = JSON.parse(read(".trume/skill-install.json"));
			inventory[skillPath] = sha256(skillBody);
			inventory[markerPath] = sha256(markerBody);
			write(
				".trume/skill-install.json",
				`${JSON.stringify(inventory, null, 2)}\n`,
			);
			return [skillPath, markerPath] as const;
		};

		const [uiSkill, uiMarker] = seedRetired("trume-ui-craft");
		const [handoffSkill, handoffMarker] = seedRetired("trume-handoff");
		write(".claude/skills/trume-ui-craft/my-notes.md", "Keep my notes\n");

		expect(refreshLinkSkills(root, ["claude"])).toBe(
			"trume: refreshed project skills.",
		);
		for (const retired of [uiSkill, uiMarker, handoffSkill, handoffMarker]) {
			expect(existsSync(join(root, retired))).toBe(false);
			expect(read(".trume/skill-install.json")).not.toContain(retired);
		}
		expect(read(".claude/skills/trume-ui-craft/my-notes.md")).toBe(
			"Keep my notes\n",
		);
		expect(existsSync(join(root, ".claude/skills/trume-tdd/SKILL.md"))).toBe(
			true,
		);

		seedRetired("trume-ui-craft");
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli([], root)).toBe(0);
		} finally {
			quiet.mockRestore();
		}
		expect(existsSync(join(root, uiSkill))).toBe(false);
		expect(existsSync(join(root, uiMarker))).toBe(false);
		expect(read(".trume/skill-install.json")).not.toContain("trume-ui-craft");
		expect(read(".claude/skills/trume-ui-craft/my-notes.md")).toBe(
			"Keep my notes\n",
		);
	});

	test("quotes a scoped package name so project.yaml stays valid", () => {
		write("package.json", JSON.stringify({ name: "@acme/api" }));
		initProject(root, options);
		expect(read("trume/project.yaml")).toContain('name: "@acme/api"');
		expect(() => readProjectConfig(root)).not.toThrow();
	});

	test("merges into existing settings, CLAUDE.md and .gitignore", () => {
		write(
			".claude/settings.json",
			JSON.stringify({
				model: "opus",
				permissions: { allow: ["Bash(ls)"], ask: ["Bash(rm *)"] },
			}),
		);
		write("CLAUDE.md", "# Mine\n\nKeep this.\n");
		write(".gitignore", "node_modules\n");
		initProject(root, options);
		initProject(root, { ...options, language: "English" });
		const settings = JSON.parse(read(".claude/settings.json"));
		expect(settings.model).toBe("opus");
		expect(settings.permissions.allow).toEqual(["Bash(ls)"]);
		expect(settings.permissions.ask).not.toContain("Edit(.trume/**)");
		expect(
			settings.permissions.ask.filter((rule: string) => rule === "Bash(rm *)"),
		).toHaveLength(1);
		const claude = read("CLAUDE.md");
		expect(claude).toContain("Keep this.");
		expect(claude).toContain("reply to the user in English");
		expect(claude).not.toContain("Vietnamese");
		expect(claude.match(/BEGIN trume/g)).toHaveLength(1);
		expect(claude).toContain("trume/WORKFLOW.md");
		expect(claude).not.toContain("150k tokens");
		expect(read("AGENTS.md")).not.toContain("150k tokens");
		expect(settings.hooks.PermissionRequest).toBeUndefined();
		expect(settings.hooks.PostToolUse[0].matcher).toBe(
			"AskUserQuestion|ExitPlanMode",
		);
		expect(settings.hooks.PostToolUseFailure[0].matcher).toBe("Agent");
		expect(settings.hooks.PreToolUse[0].matcher).toBe(
			"Bash|PowerShell|Write|Edit|NotebookEdit|Read|Grep|Agent|ExitPlanMode",
		);
		const codexHooks = JSON.parse(read(".codex/hooks.json"));
		expect(codexHooks.hooks.PermissionRequest).toBeUndefined();
		expect(codexHooks.hooks.PreToolUse[0].matcher).toBe("Bash|apply_patch");
		expect(codexHooks.hooks.PostToolUse[0].matcher).toBe("request_user_input");
		expect(claude).toContain("| Step | Skill | Step | Skill |");
		for (const skill of [
			"research",
			"brainstorm",
			"grill",
			"spec",
			"design",
			"plan",
			"tdd",
			"review",
			"security",
			"debug",
			"catalog",
			"predict",
			"ship",
			"release",
			"next",
		])
			expect(claude).toContain(`\`trume-${skill}\``);
		for (const rule of [
			"State assumptions and ask when unclear",
			"Write the minimum code that meets the REQs",
			"Make surgical changes",
			"Define the check first (a red test)",
		])
			expect(claude).toContain(rule);
		expect(claude).not.toMatch(/ClaudeKit|global instruction/i);
		expect(read("AGENTS.md")).toContain("trume-next");
		expect(read(".gitignore").match(/^\.trume\/$/gm)).toHaveLength(1);
	});

	test("replaces untouched generated files but keeps edited ones unless forced", () => {
		initProject(root, options);
		appendFeedback(root, "Add an example for the spec.");
		const feedback = read("trume/FEEDBACK.md");
		write("trume/architecture.md", "# Our architecture\n");
		const rerun = initProject(root, { ...options, mode: "docs" });
		expect(read("trume/project.yaml")).toContain("mode: docs");
		expect(read("trume/architecture.md")).toBe("# Our architecture\n");
		expect(rerun.join("\n")).toContain("kept trume/architecture.md");
		initProject(root, { ...options, force: true });
		expect(read("trume/architecture.md")).not.toBe("# Our architecture\n");
		expect(read("trume/FEEDBACK.md")).toBe(feedback);
	});

	test("keeps existing files it did not create", () => {
		write("trume/project.yaml", "schemaVersion: 1\nname: mine\n");
		const lines = initProject(root, options);
		expect(read("trume/project.yaml")).toBe("schemaVersion: 1\nname: mine\n");
		expect(lines.join("\n")).toContain("kept trume/project.yaml");
	});

	test("reads odd package.json names safely", () => {
		write("package.json", "null");
		expect(() => initProject(root, { ...options, dryRun: true })).not.toThrow();
		write("package.json", "{broken");
		expect(() => initProject(root, { ...options, dryRun: true })).not.toThrow();
		write(".trume/init.json", "{broken");
		write("package.json", '{"name":"a$&b","scripts":{"test":"node --test"}}');
		expect(detectInit(root).tests).toEqual(["npm run test"]);
		initProject(root, { ...options, language: "English 2" });
		expect(readProjectConfig(root).language).toBe("English 2");
		expect(read("trume/architecture.md")).toContain("a$&b");
	});

	test("REQ-1 ignores the placeholder test script npm init writes", () => {
		write(
			"package.json",
			'{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}',
		);
		initProject(root, options);
		expect(readProjectConfig(root).commands.test).toBeUndefined();
	});

	const begin = "<!-- BEGIN trume -->";
	const end = "<!-- END trume -->";
	test.each<[string, string, string | Buffer, string]>([
		["a BEGIN line alone", "CLAUDE.md", `${begin}\n\nMy rules.\n`, "pair"],
		[
			"a BEGIN line before a whole block",
			"CLAUDE.md",
			`${begin}\nMine.\n${begin}\nold\n${end}\n`,
			"pair",
		],
		["an END line alone", "AGENTS.md", `Mine.\r\n${end}\r\n`, "pair"],
		[
			"UTF-16 text",
			"CLAUDE.md",
			Buffer.from("\uFEFF# My rules\n", "utf16le"),
			"UTF-8",
		],
		[
			"Latin-1 text",
			".gitignore",
			Buffer.from("caf\u00e9/\n", "latin1"),
			"UTF-8",
		],
		[
			"Latin-1 settings",
			".claude/settings.json",
			Buffer.from('{"note":"caf\u00e9"}', "latin1"),
			"UTF-8",
		],
	])("REQ-1 stops before writing on %s", (_name, path, content, reason) => {
		write(path, "");
		writeFileSync(join(root, path), content);
		const bytes = readFileSync(join(root, path));
		const before = files(root);
		const run = () => initProject(root, options);
		expect(run).toThrow(path);
		expect(run).toThrow(reason);
		expect(files(root)).toEqual(before);
		expect(readFileSync(join(root, path))).toEqual(bytes);
	});

	test("REQ-1 replaces only whole-line markers and reads settings with a BOM", () => {
		const prose = `The ${begin} and ${end} lines are managed.\n\nKeep me.\n`;
		write("CLAUDE.md", `\uFEFF${prose}\n${begin}\r\nold\r\n${end}\r\n\nEnd.\n`);
		write(".claude/settings.json", '\uFEFF{"model":"opus"}');
		initProject(root, options);
		const guide = read("CLAUDE.md");
		expect(guide).toStartWith(`\uFEFF${prose}\n${begin}\n## trume`);
		expect(guide).toEndWith(`${end}\r\n\nEnd.\n`);
		expect(guide).not.toContain("old\r\n");
		expect(JSON.parse(read(".claude/settings.json")).model).toBe("opus");
	});

	test("REQ-1 a dropped host loses trume's hooks but not the user's empty files", async () => {
		expect(await runInitCli(["--yes", "--cli=both"], terminal())).toBe(0);
		write(".codex/hooks.json", `\uFEFF${read(".codex/hooks.json")}`);
		const empty = '{"version":1,"hooks":{}}';
		write(".cursor/hooks.json", empty);
		expect(await runInitCli(["--yes", "--cli=claude"], terminal())).toBe(0);
		expect(existsSync(join(root, ".codex/hooks.json"))).toBe(false);
		expect(read(".cursor/hooks.json")).toBe(empty);
	});

	test("REQ-1 records the main branch when init runs on a feature branch", () => {
		git(root, "init", "-q", "-b", "main");
		git(root, "commit", "-q", "--allow-empty", "-m", "seed");
		git(root, "switch", "-qc", "feat/login");
		initProject(root, options);
		expect(readProjectConfig(root).mainBranch).toBe("main");
	});

	test("REQ-1 a repo folder with a space joins the workspace", () => {
		for (const repo of ["my api", "web"]) {
			mkdirSync(join(root, repo));
			git(join(root, repo), "init", "-q", "-b", "main");
		}
		initProject(root, options);
		expect(readProjectConfig(root).repos).toMatchObject({
			"my-api": { path: "my api" },
			web: { path: "web" },
		});
	});

	test("REQ-1 dropping a host restores the user's guide file", async () => {
		const setup = async (cli: string) =>
			expect(await runInitCli(["--yes", `--cli=${cli}`], terminal())).toBe(0);
		for (const text of ["# Mine\r\n\r\nRules.\r\n", "# Mine\n"]) {
			write("CLAUDE.md", text);
			await setup("both");
			await setup("codex");
			expect(read("CLAUDE.md")).toBe(text);
		}
		// A copy pasted after the user's text leaves with the first one.
		write(
			"CLAUDE.md",
			`Top.\n\n${begin}\na\n${end}\n\nMid.\n\n${begin}\nb\n${end}\n`,
		);
		await setup("both");
		expect(read("CLAUDE.md").split(begin)).toHaveLength(2);
		await setup("codex");
		expect(read("CLAUDE.md")).toContain("Mid.");
		expect(read("CLAUDE.md")).not.toContain(begin);
	});

	test("REQ-1 names the settings file with a hook entry it cannot read", () => {
		for (const stop of ['{"a":1}', '[{"matcher":"x"}]']) {
			write(".claude/settings.json", `{"hooks":{"Stop":${stop}}}`);
			expect(() => initProject(root, options)).toThrow(
				".claude/settings.json has a Stop entry",
			);
		}
	});

	test("stops on a settings.json it cannot parse", () => {
		write(".claude/settings.json", "{ not json");
		expect(() => initProject(root, options)).toThrow(".claude/settings.json");
		expect(read(".claude/settings.json")).toBe("{ not json");
	});

	test("--yes writes the planned files and shows the next step without checking plugins", async () => {
		git(root, "init");
		write("src/index.ts", "export {};\n");
		git(root, "add", "src/index.ts");
		const plan = initProject(root, { ...options, dryRun: true });
		expect(files(root)).toEqual(["src/index.ts"]);
		const tty = terminal();
		const code = await runInitCli(["--yes", "--lang", "Vietnamese"], {
			...tty,
			plugins: {
				...installedCodex,
				find: () => {
					throw new Error("Unexpected PATH check");
				},
			},
		});
		expect(code).toBe(0);
		expect(files(root).sort()).toEqual([...plan.write, "src/index.ts"].sort());
		expect(readProjectConfig(root).mode).toBe("idea");
		expect(read("AGENTS.md")).toContain("reply to the user in Vietnamese");
		expect(tty.output()).toContain(nextStep);
		expect(tty.output()).toContain(
			"In Codex, run /hooks once and trust the trume hooks.",
		);
		expect(tty.output()).not.toContain("Set up trume here?");
	});

	test("previews kept files and overlay rebases without writing anything", () => {
		const legacy = ".trume/overlays/template--architecture.json";
		const override = "trume/overlays/template--architecture.json";
		const outdated = JSON.stringify({
			base: "Old template",
			content: "Old template",
		});
		write(legacy, outdated);
		write(".trume/.gitignore", "*\n");
		write("trume/README.md", "# Keep this\n");
		const before = files(root).sort();
		const plan = initProject(root, { ...options, dryRun: true });
		expect(files(root).sort()).toEqual(before);
		expect(read(legacy)).toBe(outdated);
		expect(plan.keep).toContain("trume/README.md");
		expect(plan.write).toContain(override);
		initProject(root, options);
		expect(files(root).sort()).toEqual(
			[...new Set([...before, ...plan.write])]
				.filter((path) => path !== legacy)
				.sort(),
		);
		expect(read(override)).not.toBe(outdated);
		expect(read("trume/README.md")).toBe("# Keep this\n");
		write(override, outdated);
		expect(initProject(root, { ...options, dryRun: true }).write).toContain(
			override,
		);
		expect(read(override)).toBe(outdated);
	});

	test("previews the inherited inventory and writes it only on apply", () => {
		git(root, "init");
		write("index.ts", "export {};\n");
		git(root, "add", "index.ts");
		const inherit = { ...options, mode: "inherit" } as const;
		const plan = initProject(root, { ...inherit, dryRun: true });
		expect(files(root)).toEqual(["index.ts"]);
		expect(plan.write).toContain(".trume/inherited-files.json");
		initProject(root, inherit);
		expect(files(root).sort()).toEqual([...plan.write, "index.ts"].sort());
	});

	test.each([
		["\x03", 130],
		["\x1b", 130],
		["\x1b[B\r", 0],
	] as const)(
		"leaves the project untouched when the write prompt receives %j",
		async (keys, expected) => {
			const tty = terminal([
				["How should trume be installed in this project?", "\r"],
				["Which CLIs should trume set up?", "\r"],
				["How should the work run?", "\r"],
				["Set up trume here?", keys],
			]);
			const code = await runInitCli(["--mode", "idea", "--lang", "English"], {
				...tty,
				plugins: installedCodex,
			});
			expect(code).toBe(expected);
			expect(files(root)).toEqual([]);
			expect(tty.output()).not.toContain("Uninstall the trume plugin");
			expect(tty.output()).toMatch(/trume will write \d+ files \(trume\/ \d+/);
			expect(tty.output()).not.toContain("Write  trume/project.yaml");
			expect(tty.output()).not.toContain(nextStep);
			expect(tty.stdin.isRaw).toBe(false);
		},
	);

	test("reports workspace repos and package test scripts", () => {
		write("code/api/index.ts", "export {};\n");
		write("code/api/package.json", '{"scripts":{"test":"node --test"}}');
		git(join(root, "code/api"), "init");
		git(join(root, "code/api"), "add", "index.ts");
		expect(detectInit(root)).toEqual({
			location: "Workspace with Git repos in code/api.",
			tests: ["code/api (npm run test)"],
			gitWarning: undefined,
		});
	});

	test("REQ-1 a folder init may not list does not stop the repo search", () => {
		write("api/index.ts", "export {};\n");
		git(join(root, "api"), "init");
		mkdirSync(join(root, "data"));
		const list = fs.readdirSync;
		const denied = spyOn(fs, "readdirSync").mockImplementation(((
			path: string,
			options: never,
		) => {
			if (path === join(root, "data")) throw new Error("EACCES");
			return list(path, options);
		}) as never);
		try {
			expect(detectInit(root).location).toContain("api");
		} finally {
			denied.mockRestore();
		}
	});

	test("reports configured workspace repos even before they are cloned", () => {
		write(
			"trume/project.yaml",
			"repos:\n  api:\n    path: code/api\n    commands:\n      test: npm test\n",
		);
		for (const withRootGit of [false, true]) {
			if (withRootGit) git(root, "init");
			const detected = detectInit(root);
			expect(detected.location).toContain("code/api");
			expect(detected.tests).toEqual(["code/api (npm test)"]);
			expect(detected.gitWarning).toBeUndefined();
		}
	});

	test("dry-run lists an updated workspace ignore file only as a write", () => {
		initProject(root, options);
		write(
			"trume/project.yaml",
			`${read("trume/project.yaml")}\nrepos:\n  api:\n    path: api\n`,
		);
		const plan = initProject(root, { ...options, dryRun: true });
		expect(plan.write).toContain(".gitignore");
		expect(plan.keep).not.toContain(".gitignore");
		expect(read(".gitignore")).not.toContain("/api/");
	});

	test("warns at the end of init when the folder has no Git repository", async () => {
		const tty = terminal();
		expect(await runInitCli(["--yes", "--cli", "claude"], tty)).toBe(0);
		expect(tty.output()).toContain(
			"Warning: this folder is not a Git repository",
		);
		git(root, "init");
		expect(detectInit(root).gitWarning).toBeUndefined();
	});

	test("includes the workspace repos in the confirmation summary and final output", async () => {
		for (const name of ["api", "web"]) {
			mkdirSync(join(root, name));
			git(join(root, name), "init");
		}
		const tty = terminal([["Set up trume here?", "\r"]]);
		expect(
			await runInitCli(
				[
					"--mode",
					"idea",
					"--lang",
					"English",
					"--install",
					"link",
					"--cli",
					"codex",
					"--execution",
					"single",
				],
				{
					...tty,
					plugins: {
						...installedCodex,
						find: () => undefined,
						codexInstalled: () => false,
					},
				},
			),
		).toBe(0);
		const summary = "Workspace: 2 repos (api, web).";
		const confirmation = tty.output().indexOf("Set up trume here?");
		const preview = tty.output().slice(0, confirmation);
		const completed = tty.output().slice(confirmation);
		expect(preview).toMatch(
			/trume will write .*Workspace: 2 repos \(api, web\)\./,
		);
		expect(completed).toContain(summary);
		const yes = terminal();
		expect(await runInitCli(["--yes"], yes)).toBe(0);
		expect(yes.output()).toContain(summary);
	}, 30_000);

	test("records each repo's remote and clones the missing ones for a teammate", async () => {
		const remotes = mkdtempSync(join(tmpdir(), "trume-remote-"));
		try {
			const remote = join(remotes, "api.git");
			git(remotes, "init", "--bare", "api.git");
			git(root, "clone", remote, "api");
			expect(await runInitCli(["--yes"], terminal())).toBe(0);
			expect(readProjectConfig(root).repos?.api?.remote).toBe(remote);
			expect(read(".gitignore")).toContain("/api/\n");

			// A teammate cloned the workspace root without its child repos.
			rmSync(join(root, "api"), { recursive: true, force: true });
			const teammate = terminal();
			expect(await runInitCli(["--yes"], teammate)).toBe(0);
			expect(teammate.output()).toContain("✓ cloned api into api");
			expect(existsSync(join(root, "api", ".git"))).toBe(true);
			expect(read(".gitignore").match(/\/api\//g)).toHaveLength(1);

			rmSync(join(root, "api"), { recursive: true, force: true });
			writeFileSync(
				join(root, "trume/project.yaml"),
				read("trume/project.yaml").replace("api.git", "gone.git"),
			);
			const failed = terminal();
			expect(await runInitCli(["--yes"], failed)).toBe(1);
			expect(failed.output()).toContain("✗ could not clone api from");
		} finally {
			rmSync(remotes, { recursive: true, force: true });
		}
	}, 60_000);

	test("upgrade appends an install setting and explains an invalid project", () => {
		const project = "trume/project.yaml";
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			write(project, "mode: idea");
			expect(runUpgradeCli(["--install=link"], root)).toBe(0);
			expect(read(project)).toBe("mode: idea\ninstall: link\n");
			write(project, "clis: [invalid\n");
			expect(runUpgradeCli([], root)).toBe(1);
			expect(errors).toHaveBeenCalledWith(
				expect.stringContaining("trume upgrade:"),
			);
		} finally {
			quiet.mockRestore();
			errors.mockRestore();
		}
	});

	test("an inherit teammate clones missing repos before writing the inventory", async () => {
		const remotes = mkdtempSync(join(tmpdir(), "trume-remote-"));
		try {
			const remote = join(remotes, "api.git");
			git(remotes, "init", "--bare", "api.git");
			git(root, "clone", remote, "api");
			writeFileSync(join(root, "api", "a.ts"), "export {};\n");
			git(join(root, "api"), "add", ".");
			git(
				join(root, "api"),
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.test",
				"commit",
				"-m",
				"seed",
			);
			git(join(root, "api"), "push", "origin", "HEAD");
			expect(await runInitCli(["--yes", "--mode", "inherit"], terminal())).toBe(
				0,
			);
			const inventory = ".trume/inherited-files.json";
			expect(existsSync(join(root, inventory))).toBe(true);
			rmSync(join(root, "api"), { recursive: true, force: true });
			rmSync(join(root, ".trume"), { recursive: true, force: true });
			const teammate = terminal();
			expect(await runInitCli(["--yes"], teammate)).toBe(0);
			expect(teammate.output()).toContain("✓ cloned api into api");
			expect(read(inventory)).toContain("api/a.ts");
			rmSync(join(root, "api"), { recursive: true, force: true });
			rmSync(join(root, ".trume"), { recursive: true, force: true });
			rmSync(remote, { recursive: true, force: true });
			const missing = terminal();
			expect(await runInitCli(["--yes"], missing)).toBe(1);
			expect(missing.output()).toContain(
				`skipped ${inventory}: repo api is missing`,
			);
			expect(existsSync(join(root, inventory))).toBe(false);
		} finally {
			rmSync(remotes, { recursive: true, force: true });
		}
	}, 60_000);

	function inheritRepo() {
		write("lib/old.cjs", "module.exports = 1;\n");
		write("lib/edited.cjs", "module.exports = 2;\n");
		git(root, "init", "-q");
		commitAll("seed");
	}
	function commitAll(message: string) {
		git(root, "add", "lib");
		git(
			root,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.test",
			"commit",
			"-qm",
			message,
		);
	}
	const inventory = () =>
		JSON.parse(read(".trume/inherited-files.json")) as Record<string, string>;

	test("an Inherit re-run after a pull records new and updated clean files", async () => {
		inheritRepo();
		expect(await runInitCli(["--yes", "--mode", "inherit"], terminal())).toBe(
			0,
		);
		const before = inventory();
		write("lib/new.cjs", "module.exports = 3;\n");
		write("lib/old.cjs", "module.exports = 10;\n");
		commitAll("pulled");
		write("lib/edited.cjs", "module.exports = 20;\n");
		expect(await runInitCli(["--yes", "--mode", "inherit"], terminal())).toBe(
			0,
		);
		const after = inventory();
		expect(after["lib/new.cjs"]).toBeString();
		expect(after["lib/old.cjs"]).not.toBe(before["lib/old.cjs"]);
		expect(after["lib/edited.cjs"]).toBe(before["lib/edited.cjs"]);
	}, 30_000);

	test("switching Inherit to Migration replaces an unedited baseline and keeps an edited one", async () => {
		inheritRepo();
		const baseline = "trume/00-baseline/baseline.md";
		expect(await runInitCli(["--yes", "--mode", "inherit"], terminal())).toBe(
			0,
		);
		expect(await runInitCli(["--yes", "--mode", "migration"], terminal())).toBe(
			0,
		);
		expect(read(baseline)).toContain("## Legacy System");
		expect(await runInitCli(["--yes", "--mode", "inherit"], terminal())).toBe(
			0,
		);
		expect(read(baseline)).toContain("## Module Map");
		write(baseline, `${read(baseline)}\nOur notes.\n`);
		const run = terminal();
		expect(await runInitCli(["--yes", "--mode", "migration"], run)).toBe(0);
		expect(read(baseline)).toContain("Our notes.");
		expect(run.output()).toContain("edited inherit baseline");
		// Following the message replaces the baseline and nothing else.
		write("trume/architecture.md", "# Ours\n");
		rmSync(join(root, baseline));
		expect(await runInitCli(["--yes"], terminal())).toBe(0);
		expect(read(baseline)).toContain("## Legacy System");
		expect(
			await runInitCli(["--yes", "--force", "--mode", "inherit"], terminal()),
		).toBe(0);
		expect(read(baseline)).toContain("## Module Map");
		expect(read("trume/architecture.md")).toBe("# Ours\n");
	}, 60_000);

	test("leaves credentials out of a recorded remote", async () => {
		mkdirSync(join(root, "api"));
		git(join(root, "api"), "init");
		git(
			join(root, "api"),
			"remote",
			"add",
			"origin",
			"https://oauth2:ghp_SECRET@github.com/acme/api.git",
		);
		expect(await runInitCli(["--yes"], terminal())).toBe(0);
		expect(read("trume/project.yaml")).not.toContain("ghp_SECRET");
		expect(readProjectConfig(root).repos?.api?.remote).toBe(
			"https://github.com/acme/api.git",
		);
	}, 30_000);

	test("install mode switches refresh unedited agents and preserve edited agents", async () => {
		git(root, "init");
		expect(await runInitCli(["--yes", "--install", "link"], terminal())).toBe(
			0,
		);
		const editedPath = ".claude/agents/designer.md";
		const edited = `${read(editedPath)}\nProject-specific guidance.\n`;
		write(editedPath, edited);
		expect(read(".gitignore")).toContain(".claude/skills/trume-*/");
		expect(await runInitCli(["--yes", "--install", "plugin"], terminal())).toBe(
			0,
		);
		expect(read(".gitignore")).not.toContain("skills/trume-*/");
		for (const path of [
			".claude/agents/reviewer.md",
			".codex/agents/reviewer.toml",
		])
			expect(read(path)).toContain("trume:review");
		expect(doctor(root).lines.join("\n")).not.toContain(
			"Agent files are missing",
		);
		expect(await runInitCli(["--yes", "--install", "link"], terminal())).toBe(
			0,
		);
		for (const path of [
			".claude/agents/reviewer.md",
			".codex/agents/reviewer.toml",
		])
			expect(read(path)).toContain("trume-review");
		expect(read(editedPath)).toBe(edited);
	}, 60_000);

	test("REQ-1 switching to the plugin without .trume removes unchanged skill copies", async () => {
		expect(await runInitCli(["--yes", "--install", "link"], terminal())).toBe(
			0,
		);
		const copies = files(root).filter((path) =>
			path.startsWith(".claude/skills/trume-"),
		);
		const [edited = ""] = copies;
		write(edited, "mine\n");
		rmSync(join(root, ".trume"), { recursive: true });
		expect(await runInitCli(["--yes", "--install", "plugin"], terminal())).toBe(
			0,
		);
		expect(copies.filter((path) => existsSync(join(root, path)))).toEqual([
			edited,
		]);
	}, 60_000);

	test("a plugin install creates no Claude settings file of its own", () => {
		initProject(root, { ...options, install: "plugin", clis: ["claude"] });
		expect(existsSync(join(root, ".claude/settings.json"))).toBe(false);
		write(".claude/settings.json", '{"model":"opus"}\n');
		initProject(root, { ...options, install: "plugin", clis: ["claude"] });
		expect(JSON.parse(read(".claude/settings.json"))).toEqual({
			model: "opus",
		});
	});

	test("a dry run lists the applied version file only when it would change", () => {
		initProject(root, options);
		expect(initProject(root, { ...options, dryRun: true }).write).not.toContain(
			"trume/version",
		);
		write("trume/version", "0.0.1\n");
		expect(initProject(root, { ...options, dryRun: true }).write).toContain(
			"trume/version",
		);
	});

	test("the confirmation summary names the repos init will clone", () => {
		expect(
			summarizeFilePlan({
				write: [],
				keep: [],
				remove: [],
				clone: [{ path: "api", remote: "https://example.test/api.git" }],
			}),
		).toContain("It clones api from https://example.test/api.git.");
	});

	test("does not show a workspace summary for a single git checkout", async () => {
		git(root, "init");
		const tty = terminal();
		expect(await runInitCli(["--yes"], tty)).toBe(0);
		expect(tty.output()).not.toContain("Workspace:");
	}, 30_000);

	test("sets execution noninteractively and applies it again on a re-run", async () => {
		expect(
			await runInitCli(["--yes", "--execution", "multi"], terminal()),
		).toBe(0);
		expect(readProjectConfig(root)).toMatchObject({
			execution: "multi",
			maxParallel: 3,
		});
		const tty = terminal([
			["Which CLIs should trume set up?", "\r"],
			["Set up trume here?", "\r"],
		]);
		expect(
			await runInitCli(["--execution", "single"], {
				...tty,
				plugins: {
					find: () => undefined,
					codexInstalled: () => false,
					run: async () => ({ ok: true, stdout: "" }),
				},
			}),
		).toBe(0);
		expect(tty.output()).not.toContain("How should the work run?");
		expect(readProjectConfig(root).execution).toBe("single");
	});

	test("trume add taste installs the companion plugin and reports a failed host", async () => {
		const seen: string[][] = [];
		const tty = terminal();
		const code = await runAddCli(["taste", "--cli", "both"], {
			...tty,
			plugins: {
				find: (name) => (name === "claude" ? "claude" : undefined),
				codexInstalled: () => false,
				run: async (name, args) => {
					seen.push([name, ...args]);
					return { ok: true, stdout: "" };
				},
			},
		});
		expect(code).toBe(1);
		expect(seen).toEqual([
			["claude", "plugin", "marketplace", "add", "Leonxlnx/taste-skill"],
			["claude", "plugin", "install", "taste-skill@taste-skill"],
		]);
		expect(tty.output()).toContain("Codex is missing from PATH");
		expect(await runAddCli(["nope"], tty)).toBe(2);
		// --cli=codex picks Codex only, like --cli codex.
		const hosts: string[] = [];
		await runAddCli(["taste", "--cli=codex"], {
			...tty,
			plugins: {
				find: (name) => {
					hosts.push(name);
					return undefined;
				},
				codexInstalled: () => false,
				run: async () => ({ ok: true, stdout: "" }),
			},
		});
		expect(hosts).toEqual(["codex"]);
		expect(await runAddCli(["taste", "--cli", "cursor,agy"], tty)).toBe(1);
		expect(tty.errors()).toContain("Nothing was installed");
		expect(await runAddCli(["taste", "--cli", "bogus"], tty)).toBe(2);
		expect(tty.errors()).toContain(
			"--cli must be both or a comma-separated list",
		);

		write("trume/project.yaml", "broken: [\n");
		const fallback = terminal();
		expect(
			await runAddCli(["taste"], {
				...fallback,
				plugins: {
					...installedCodex,
					find: (name) => name,
					run: async () => ({ ok: true, stdout: "" }),
				},
			}),
		).toBe(0);
		expect(fallback.output()).toContain("claude plugin install");
		expect(fallback.output()).toContain("codex plugin add");

		write("trume/project.yaml", "clis: [claude]\n");
		const prompt = recordUserPrompt(root, "session", "Install taste.");
		const scoped = terminal();
		expect(
			await runAddCli(
				["taste"],
				{
					...scoped,
					plugins: {
						...installedCodex,
						find: (name) => name,
						run: async () => ({ ok: true, stdout: "" }),
					},
				},
				prompt,
			),
		).toBe(0);
		expect(scoped.output()).toContain("trume: installed taste-skill");
		expect(scoped.output()).not.toContain("codex plugin add");
	});

	test("discovers Windows plugin shims and uses cmd to invoke them", async () => {
		const tty = terminal();
		const platform = process.platform;
		const path = process.env.PATH;
		const extensions = process.env.PATHEXT;
		const shim = join(root, "claude.cmd");
		write("claude.cmd", "@echo off\n");
		chmodSync(shim, 0o755);
		const child = new ChildProcess();
		const stdin = new PassThrough();
		Object.defineProperty(child, "stdin", { value: stdin });
		const invokeShim = (
			_file: string,
			_args: readonly string[],
			_options: childProcess.ExecFileOptions,
			callback: (error: null, stdout: string, stderr: string) => void,
		) => {
			callback(null, "", "");
			return child;
		};
		const exec = spyOn(childProcess, "execFile").mockImplementation(
			invokeShim as typeof childProcess.execFile,
		);
		try {
			Object.defineProperty(process, "platform", { value: "win32" });
			process.env.PATH = [join(root, "missing"), `"${root}"`].join(delimiter);
			process.env.PATHEXT = ".TXT;.EXE;.cmd";
			expect(await runAddCli(["taste", "--cli", "codex"], tty)).toBe(1);
			expect(exec).not.toHaveBeenCalled();
			const status = await runAddCli(["taste", "--cli", "claude"], tty);
			expect(status, tty.output()).toBe(0);
			expect(exec).toHaveBeenCalledWith(
				process.env.ComSpec ?? "cmd.exe",
				[
					"/d",
					"/v:off",
					"/s",
					"/c",
					'""%TRUME_PLUGIN_EXECUTABLE%" plugin install taste-skill@taste-skill"',
				],
				expect.objectContaining({
					cwd: root,
					env: expect.objectContaining({ TRUME_PLUGIN_EXECUTABLE: shim }),
					windowsVerbatimArguments: true,
				}),
				expect.any(Function),
			);
			expect(stdin.writableEnded).toBe(true);
			exec.mockImplementation(((
				_file: string,
				_args: readonly string[],
				_options: unknown,
				callback: (error: Error) => void,
			) => {
				callback(
					Object.assign(new Error("plugin command failed"), { code: 7 }),
				);
				return child;
			}) as typeof childProcess.execFile);
			expect(await runAddCli(["taste", "--cli", "claude"], tty)).toBe(1);
			expect(tty.output()).toContain("failed (exit code 7)");
		} finally {
			Object.defineProperty(process, "platform", { value: platform });
			if (path === undefined) delete process.env.PATH;
			else process.env.PATH = path;
			if (extensions === undefined) delete process.env.PATHEXT;
			else process.env.PATHEXT = extensions;
			exec.mockRestore();
			stdin.destroy();
			tty.stdin.destroy();
			tty.stdout.destroy();
			tty.stderr.destroy();
		}
	});

	test("declines or cancels optional plugin installation after writing settings", async () => {
		initProject(root, { ...options, install: "plugin", clis: ["claude"] });
		const path = process.env.PATH;
		const extensions = process.env.PATHEXT;
		try {
			process.env.PATH = join(root, "missing");
			delete process.env.PATHEXT;
			for (const [keys, expected] of [
				["2\r", "Install the trume plugin for Claude Code now?"],
				["\x03", "Plugin setup skipped."],
			] as const) {
				const tty = terminal([
					["Which CLIs should trume set up?", "\r"],
					["Set up trume here?", "\r"],
					["Install the trume plugin for Claude Code now?", keys],
				]);
				try {
					expect(await runInitCli([], tty)).toBe(0);
					expect(tty.output()).toContain(expected);
					expect(readProjectConfig(root).clis).toEqual(["claude"]);
				} finally {
					tty.stdin.destroy();
					tty.stdout.destroy();
					tty.stderr.destroy();
				}
			}
			const both = terminal([
				["Set up trume here?", "\r"],
				["Install the trume plugin for Claude Code now?", "2\r"],
				["Install the trume plugin for Codex now?", "2\r"],
			]);
			try {
				expect(await runInitCli(["--cli", "both"], both)).toBe(0);
				expect(readProjectConfig(root).clis).toEqual(["claude", "codex"]);
			} finally {
				both.stdin.destroy();
				both.stdout.destroy();
				both.stderr.destroy();
			}
			const partialFail = terminal([
				["Set up trume here?", "\r"],
				["Install the trume plugin for Claude Code now?", "\r"],
				["Install the trume plugin for Codex now?", "\x03"],
			]);
			try {
				expect(await runInitCli(["--cli", "both"], partialFail)).toBe(1);
				expect(partialFail.output()).toContain("Plugin setup skipped.");
			} finally {
				partialFail.stdin.destroy();
				partialFail.stdout.destroy();
				partialFail.stderr.destroy();
			}
		} finally {
			if (path === undefined) delete process.env.PATH;
			else process.env.PATH = path;
			if (extensions !== undefined) process.env.PATHEXT = extensions;
		}
	});

	test("--help and unknown options never write or install anything", async () => {
		const unexpected = {
			find: () => {
				throw new Error("Unexpected plugin check");
			},
			codexInstalled: () => false,
			run: async () => {
				throw new Error("Unexpected install");
			},
		};
		const tty = { ...terminal(), plugins: unexpected };
		expect(await runInitCli(["--help"], tty)).toBe(0);
		expect(tty.output()).toContain("Usage: trume init");
		expect(await runInitCli(["--dry-run"], tty)).toBe(2);
		expect(tty.errors()).toContain("Unknown option --dry-run");
		for (const [args, message] of [
			[["--yes", "--lang", "--dry-run"], "--lang needs a value"],
			[["--lang", "--yes"], "--lang needs a value"],
			[["--yes", "--lang"], "--lang needs a value"],
			[["--yes", "--install", "plugin", "--install=bogus"], "given twice"],
			[["--mode", "bogus"], "mode"],
			[["--install", "bogus"], "install"],
			[["--execution", "bogus"], "execution"],
			[["--cli", "bogus"], "cli"],
		] as const) {
			expect(await runInitCli(args, tty)).toBe(2);
			expect(tty.errors()).toContain(message);
		}
		expect(files(root)).toEqual([]);
		const cli = spyOn(console, "error").mockImplementation(() => {});
		try {
			for (const args of [
				["--cli", "bogus"],
				["--install", "bogus"],
				["--install", "plugin"],
				[],
			]) {
				expect(runUpgradeCli(args, root)).not.toBe(0);
			}
		} finally {
			cli.mockRestore();
		}
		expect(await runAddCli(["taste", "--help"], tty)).toBe(0);
		expect(await runAddCli(["taste", "--yes"], tty)).toBe(2);
		expect(
			await runAddCli(["taste", "--cli", "codex", "--cli", "bogus"], tty),
		).toBe(2);
	});

	test("checks selected plugins, reports a manual install on failure, and still writes", async () => {
		const seen: string[][] = [];
		const tty = terminal([
			["Where does the project start?", "1\r"],
			["Which language do you and the AI chat in?", "3\r"],
			["Which language? [English]:", "French\r"],
			["Which CLIs should trume set up?", "\r"],
			["How should the work run?", "2\r"],
			["Set up trume here?", "\r"],
			["Install the trume plugin for Codex now?", "\r"],
		]);
		const code = await runInitCli(["--install", "plugin"], {
			...tty,
			plugins: {
				find: (name) => name,
				codexInstalled: () => false,
				run: async (name, args) => {
					seen.push([name, ...args]);
					return name === "claude"
						? { ok: true, stdout: "trume@trume" }
						: { ok: false, reason: "exit code 1" };
				},
			},
		});
		expect(code).toBe(1);
		expect(tty.errors()).toBe("");
		expect(seen).toEqual([
			["claude", "plugin", "list"],
			[
				"codex",
				"plugin",
				"marketplace",
				"add",
				"anhtranhai835/trume",
				"--ref",
				"release",
			],
			["codex", "plugin", "add", "trume@trume"],
		]);
		expect(tty.output()).toContain(
			"Retry from a session with CLI access:\n  codex plugin add trume@trume",
		);
		expect(tty.output().trimEnd().endsWith(nextStep)).toBe(true);
		expect(readProjectConfig(root).execution).toBe("multi");
		expect(read("AGENTS.md")).toContain("reply to the user in French");

		const declined = terminal([
			["Which CLIs should trume set up?", "\r"],
			["Set up trume here?", "\r"],
			["Install the trume plugin for Codex now?", "2\r"],
		]);
		const declinedCode = await runInitCli([], {
			...declined,
			plugins: {
				find: (name) => name,
				codexInstalled: () => false,
				run: async (name) =>
					name === "claude"
						? { ok: true, stdout: "trume@trume" }
						: { ok: false, reason: "exit code 1" },
			},
		});
		expect(declinedCode).toBe(0);
	});

	test.each([
		["\r", ["claude", "cursor"]],
		["2\r", ["claude", "codex"]],
	] as const)(
		"REQ-1 a re-run offers the saved CLIs first and applies choice %j",
		async (keys, clis) => {
			expect(
				await runInitCli(["--yes", "--cli=claude,cursor"], terminal()),
			).toBe(0);
			const tty = terminal([
				["Which CLIs should trume set up?", keys],
				["Set up trume here?", "\r"],
			]);
			const plugins = {
				...installedCodex,
				find: () => undefined,
				codexInstalled: () => false,
			};
			expect(await runInitCli([], { ...tty, plugins })).toBe(0);
			expect(tty.output()).toContain("Claude Code + Cursor");
			expect(readProjectConfig(root).clis).toEqual([...clis]);
		},
	);

	test("installs link hooks and skills alongside user hooks", async () => {
		git(root, "init");
		const userHook = {
			matcher: "example",
			hooks: [
				{ type: "command", command: 'echo "trume hook claude --from project"' },
			],
		};
		write(
			".claude/settings.json",
			JSON.stringify({ hooks: { Stop: [userHook] } }),
		);
		const tty = terminal();
		expect(await runInitCli(["--yes", "--install", "link"], tty)).toBe(0);
		expect(readProjectConfig(root).install).toBe("link");
		expect(JSON.parse(read(".claude/settings.json")).hooks.Stop[0]).toEqual(
			userHook,
		);
		expect(read(".claude/settings.json")).toContain(
			"trume hook claude --from project",
		);
		expect(read(".codex/hooks.json")).toContain(
			"trume hook codex --from project",
		);
		for (const dir of [".claude/skills", ".agents/skills"]) {
			expect(read(`${dir}/trume-brainstorm/SKILL.md`)).toContain(
				"name: trume-brainstorm",
			);
			expect(read(`${dir}/trume-tdd/SKILL.md`)).toContain("name: trume-tdd");
			expect(read(`${dir}/trume-tdd/SKILL.md`)).toContain("trume-debug");
			expect(read(`${dir}/trume-tdd/SKILL.md`)).not.toContain("trume:");
			expect(
				existsSync(join(root, dir, "trume-tdd/references/good-tests.md")),
			).toBe(true);
			expect(read(".gitignore")).toContain(`${dir}/trume-*/\n`);
		}
		expect(read(".codex/agents/implementer.toml")).toContain("trume-debug");
	});

	test.each(["claude", "codex"] as const)(
		"installs and refreshes only the selected %s CLI",
		async (cli) => {
			const tty = terminal();
			expect(await runInitCli(["--yes", "--cli", cli], tty)).toBe(0);
			expect(readProjectConfig(root).clis).toEqual([cli]);
			const selected =
				cli === "claude"
					? [
							".claude/settings.json",
							".claude/agents/tester.md",
							".claude/skills/trume-tdd/SKILL.md",
							"CLAUDE.md",
						]
					: [
							".codex/hooks.json",
							".codex/agents/tester.toml",
							".agents/skills/trume-tdd/SKILL.md",
							"AGENTS.md",
						];
			const absent =
				cli === "claude"
					? [".agents", ".codex", "AGENTS.md"]
					: [".claude", "CLAUDE.md"];
			for (const file of selected)
				expect(existsSync(join(root, file))).toBe(true);
			for (const file of absent)
				expect(existsSync(join(root, file))).toBe(false);
			expect(await runInitCli(["--yes"], terminal())).toBe(0);
			const marker = `${cli === "claude" ? ".claude" : ".agents"}/skills/trume-tdd/.trume-version`;
			write(marker, "previous-version\n");
			expect(refreshLinkSkills(root, readProjectConfig(root).clis)).toContain(
				"refreshed project skills",
			);
			expect(read(marker)).not.toBe("previous-version\n");
			for (const file of absent)
				expect(existsSync(join(root, file))).toBe(false);
		},
	);

	test("C10: REQ-1 dropping a host keeps and reports customized agents", async () => {
		expect(await runInitCli(["--yes", "--cli=both"], terminal())).toBe(0);
		const file = ".claude/agents/reviewer.md";
		const edited = `${read(file)}\nCheck project-specific invariants.\n`;
		write(file, edited);
		const generated = ".claude/agents/implementer.md";
		write(generated, read(generated).replaceAll("\n", "\r\n"));
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli(["--cli=codex", "--dry-run"], root)).toBe(0);
			expect(output).toHaveBeenCalledWith(`  Keep   ${file}`);
			expect(output).toHaveBeenCalledWith(`  Remove ${generated}`);
			expect(runUpgradeCli(["--cli=codex"], root)).toBe(0);
			expect(output).toHaveBeenCalledWith(`! kept ${file} (customized agent)`);
			expect(read(file)).toBe(edited);
			expect(existsSync(join(root, generated))).toBe(false);
			const result = initProject(root, { ...options, reuseConfig: true });
			expect(result.join("\n")).toContain(`kept ${file}`);
			expect(read(file)).toBe(edited);
		} finally {
			output.mockRestore();
		}
	});

	test("REQ-1 upgrade refreshes an unedited agent file from an older release and a dropped host removes it", async () => {
		expect(await runInitCli(["--yes", "--cli=both"], terminal())).toBe(0);
		const file = ".codex/agents/tester.toml";
		const current = read(file);
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			write(file, beta5Tester.replaceAll("\n", "\r\n"));
			expect(runUpgradeCli([], root)).toBe(0);
			expect(read(file)).toBe(current);
			write(file, beta5Tester);
			expect(runUpgradeCli(["--cli=claude"], root)).toBe(0);
			expect(existsSync(join(root, file))).toBe(false);
		} finally {
			output.mockRestore();
		}
	});

	test("upgrade swaps owned advisor files and adds or drops CLI files while preserving user additions", async () => {
		expect(await runInitCli(["--yes", "--cli=claude"], terminal())).toBe(0);
		write(".claude/agents/advisor.md", "<!-- trume-generated -->\n");
		write(".codex/agents/advisor.toml", 'name = "my-advisor"\n');
		const preview = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli(["--cli", "both", "--dry-run"], root)).toBe(0);
			expect(preview).toHaveBeenCalledWith(
				"  Remove .claude/agents/advisor.md",
			);
			expect(preview).toHaveBeenCalledWith("  Write  .codex/hooks.json");
			expect(existsSync(join(root, ".claude/agents/advisor.md"))).toBe(true);
			expect(runUpgradeCli(["--cli", "both"], root)).toBe(0);
			expect(readProjectConfig(root).clis).toEqual(["claude", "codex"]);
			expect(existsSync(join(root, ".claude/agents/advisor.md"))).toBe(false);
			expect(read(".claude/agents/debugger.md")).toContain("trume-debug");
			expect(read(".codex/agents/advisor.toml")).toBe('name = "my-advisor"\n');
			expect(read(".codex/hooks.json")).toContain("trume hook codex");
			write("AGENTS.md", `# My instructions\n\n${read("AGENTS.md")}`);
			write(".agents/skills/trume-tdd/notes.md", "My test notes\n");
			const claudeSettings = JSON.parse(read(".claude/settings.json"));
			claudeSettings.permissions = { ask: ["Bash(my-command)"] };
			write(".claude/settings.json", JSON.stringify(claudeSettings));
			write(
				"trume/project.yaml",
				read("trume/project.yaml").replace(/^clis:.*$/m, "clis: [claude]"),
			);
			expect(runUpgradeCli([], root)).toBe(0);
			expect(readProjectConfig(root).clis).toEqual(["claude"]);
			for (const file of [
				".codex/hooks.json",
				".codex/agents/debugger.toml",
				".agents/skills/trume-tdd/SKILL.md",
			])
				expect(existsSync(join(root, file))).toBe(false);
			expect(read("AGENTS.md").trim()).toBe("# My instructions");
			expect(read(".agents/skills/trume-tdd/notes.md")).toBe("My test notes\n");
			expect(read(".codex/agents/advisor.toml")).toBe('name = "my-advisor"\n');
			expect(runUpgradeCli(["--cli=codex"], root)).toBe(0);
			expect(JSON.parse(read(".claude/settings.json"))).toEqual({
				permissions: { ask: ["Bash(my-command)"] },
			});
		} finally {
			preview.mockRestore();
		}
	});

	test("init --force regenerates an edited file in an existing project", async () => {
		expect(await runInitCli(["--yes"], terminal())).toBe(0);
		const readme = read("trume/README.md");
		write("trume/README.md", "# Mine\n");
		expect(await runInitCli(["--yes"], terminal())).toBe(0);
		expect(read("trume/README.md")).toBe("# Mine\n");
		expect(await runInitCli(["--yes", "--force"], terminal())).toBe(0);
		expect(read("trume/README.md")).toBe(readme);
	});

	test("switching project.yaml to plugin drops the project hooks and skill copies", async () => {
		expect(await runInitCli(["--yes", "--cli=both"], terminal())).toBe(0);
		expect(existsSync(join(root, ".claude/skills/trume-tdd/SKILL.md"))).toBe(
			true,
		);
		write(
			"trume/project.yaml",
			read("trume/project.yaml").replace(/^install: \w+$/m, "install: plugin"),
		);
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli([], root)).toBe(0);
		} finally {
			output.mockRestore();
		}
		for (const file of [
			".claude/skills/trume-tdd/SKILL.md",
			".agents/skills/trume-tdd/SKILL.md",
			".trume/skill-install.json",
		])
			expect(existsSync(join(root, file))).toBe(false);
		expect(read(".claude/settings.json")).not.toContain("trume hook");
		expect(read(".codex/hooks.json")).not.toContain("trume hook");
	});

	test("preserves an existing user skill when adding its CLI", async () => {
		expect(await runInitCli(["--yes", "--cli=claude"], terminal())).toBe(0);
		const path = ".agents/skills/trume-plan/SKILL.md";
		write(path, "# My own plan skill\n");
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli(["--cli=both"], root)).toBe(0);
			expect(read(path)).toBe("# My own plan skill\n");
			expect(
				existsSync(join(root, ".agents/skills/trume-plan/.trume-version")),
			).toBe(false);
		} finally {
			output.mockRestore();
		}
	});

	test("refuses invalid Codex hooks before writing", async () => {
		write(".codex/hooks.json", "{ not json");
		const tty = terminal();
		expect(await runInitCli(["--yes"], tty)).toBe(1);
		expect(tty.errors()).toContain(".codex/hooks.json is not valid JSON");
		expect(files(root)).toEqual([".codex/hooks.json"]);
	});

	test("offers to uninstall the Claude plugin after writing project hooks", async () => {
		const seen: string[][] = [];
		const tty = terminal([
			["Which CLIs should trume set up?", "\r"],
			["How should the work run?", "\r"],
			["Set up trume here?", "\r"],
			["Uninstall the trume plugin for Claude Code?", "\r"],
		]);
		expect(
			await runInitCli(
				["--mode", "idea", "--lang", "English", "--install", "link"],
				{
					...tty,
					plugins: {
						find: (name) => (name === "claude" ? name : undefined),
						codexInstalled: () => false,
						run: async (_name, args) => {
							expect(read(".claude/settings.json")).toContain(
								"trume hook claude --from project",
							);
							seen.push(args);
							return { ok: true, stdout: "trume@trume" };
						},
					},
				},
			),
		).toBe(0);
		expect(seen).toEqual([
			["plugin", "list"],
			["plugin", "uninstall", "trume@trume"],
		]);
		expect(tty.output()).toContain(
			"claude plugin uninstall trume@trume succeeded.",
		);
	});

	test("installs project hooks for a task workspace and cleans only its generated paths", () => {
		write("trume/project.yaml", "install: link\n");
		setupTaskWorkspaceInstall(root, readProjectConfig(root));
		expect(read(".codex/hooks.json")).toContain(
			"trume hook codex --from project",
		);
		expect(read(".agents/skills/trume-grill/SKILL.md")).toContain(
			"name: trume-grill",
		);
		expect(read(".agents/skills/trume-next/SKILL.md")).toContain(
			"name: trume-next",
		);
		const retired = ".agents/skills/trume-handoff/SKILL.md";
		const content = "# Retired skill\n";
		write(retired, content);
		for (const inventory of [
			".trume/task-install.json",
			".trume/skill-install.json",
		]) {
			const record = JSON.parse(read(inventory));
			record[retired] = new Bun.CryptoHasher("sha256")
				.update(content)
				.digest("hex");
			write(inventory, JSON.stringify(record));
		}
		expect(refreshLinkSkills(root, ["claude", "codex"])).toContain("refreshed");
		expect(existsSync(join(root, retired))).toBe(false);
		expect(read(".trume/task-install.json")).not.toContain(retired);
		write(".agents/skills/trume-grill/my-notes.md", "Keep this file\n");
		removeTaskWorkspaceInstall(root);
		expect(existsSync(join(root, ".codex/hooks.json"))).toBe(false);
		expect(existsSync(join(root, ".agents/skills/trume-grill/SKILL.md"))).toBe(
			false,
		);
		expect(read(".agents/skills/trume-grill/my-notes.md")).toBe(
			"Keep this file\n",
		);
	});
});

describe("project install with the Node bundle", () => {
	let runtime: string;
	let bundle: string;

	beforeAll(async () => {
		runtime = mkdtempSync(join(tmpdir(), "trume-bundled-"));
		const dist = join(runtime, "dist");
		const build = await Bun.build({
			entrypoints: ["src/cli.ts"],
			outdir: dist,
			target: "node",
			format: "esm",
			minify: true,
			splitting: true,
			naming: { entry: "trume.js", chunk: "[name].js" },
			metafile: true,
		});
		expect(build.success).toBe(true);
		writeFileSync(
			join(dist, ".trume-bundle.json"),
			JSON.stringify(build.metafile),
		);
		writeFileSync(join(dist, "stale.js"), "throw new Error('stale chunk');");
		writeFileSync(join(runtime, "package.json"), '{"type":"module"}');
		cpSync("plugin/skills", join(runtime, "skills"), { recursive: true });
		bundle = join(dist, "trume.js");
	});

	afterAll(() => {
		rmSync(runtime, { recursive: true, force: true });
	});

	function node(args: string[], cwd = root, input = "") {
		const stdin = join(runtime, "stdin");
		const stdout = join(runtime, "stdout");
		const stderr = join(runtime, "stderr");
		writeFileSync(stdin, input);
		const fds: [number, number, number] = [
			openSync(stdin, "r"),
			openSync(stdout, "w"),
			openSync(stderr, "w"),
		];
		try {
			const { status, error } = spawnSync("node", args, { cwd, stdio: fds });
			if (error) throw error;
			return {
				status,
				stdout: readFileSync(stdout, "utf8"),
				stderr: readFileSync(stderr, "utf8"),
			};
		} finally {
			for (const fd of fds) closeSync(fd);
		}
	}

	function cli(...args: string[]) {
		const result = node([bundle, ...args]);
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		return result.stdout;
	}

	const session = (event: "SessionStart" | "Stop", cwd = root) =>
		JSON.stringify({
			cwd,
			hook_event_name: event,
			session_id: "project-install-test",
			transcript_path: join(root, "transcript.jsonl"),
			permission_mode: "default",
			...(event === "Stop"
				? { stop_hook_active: false }
				: { source: "startup" }),
		});
	const entry = "trume/vendor/dist/trume.js";
	const skill = ".agents/skills/trume-tdd/SKILL.md";
	const marker = ".agents/skills/trume-tdd/.trume-version";

	test("vendors only the reachable bundle, and the Codex launcher finds it from a workspace subfolder", () => {
		const child = join(root, "code", "repo");
		mkdirSync(child, { recursive: true });
		git(child, "init");
		cli("init", "--yes", "--install", "vendor");
		expect(read("trume/WORKFLOW.md")).toContain(
			"node trume/vendor/dist/trume.js",
		);
		for (const host of [".claude", ".agents"])
			expect(read(`${host}/skills/trume-next/SKILL.md`)).toContain(
				"name: trume-next",
			);
		const pkg = JSON.parse(read("trume/vendor/package.json"));
		expect(pkg).toMatchObject({ type: "module", private: true });
		const dist = readdirSync(join(root, "trume/vendor/dist")).sort();
		expect(dist).toContain("trume.js");
		expect(dist).toContain("docs.js");
		expect(dist).toContain("pdfjs.js");
		expect(dist).not.toContain("stale.js");
		expect(dist).not.toContain(".trume-bundle.json");
		expect(node([join(root, entry), "--version"], child).stdout.trim()).toBe(
			pkg.version,
		);
		expect(
			node([join(root, entry), "overlay", "show", "skill", "debug"], child)
				.stdout,
		).toContain("name: debug");
		expect(read(".gitignore")).not.toContain("/skills/trume-*/");
		expect(existsSync(join(child, ".codex/hooks.json"))).toBe(false);
		expect(read(".claude/settings.json")).toContain(
			'node \\"$CLAUDE_PROJECT_DIR/trume/vendor/dist/trume.js\\" hook claude --from project',
		);

		cli("feature", "Vendor Stop");
		write(
			"trume/01-research/F001-vendor-stop.md",
			"## Context\nA partial draft.\n",
		);
		const state = read(".trume/state.json");
		const payload = session("Stop", child);
		const direct = node(
			[join(root, entry), "hook", "codex", "--from", "project"],
			child,
			payload,
		);
		expect(direct.status).toBe(0);
		expect(JSON.parse(direct.stdout)).toMatchObject({ decision: "block" });
		write(".trume/state.json", state);
		const { hooks } = JSON.parse(read(".codex/hooks.json"));
		const stop = hooks.Stop[0].hooks[0];
		expect(stop.timeout).toBe(600);
		const source = /^node -e "(.*)"$/.exec(stop.command)?.[1];
		expect(source).toBeDefined();
		expect(node(["-e", source ?? ""], child, payload)).toEqual(direct);
	});

	test.each([
		["link", []],
		["plugin", ["--from", "project"]],
	] as const)(
		"ignores a hook from the other install source in %s mode",
		(mode, flags) => {
			cli("init", "--yes", "--install", mode);
			if (mode === "link") rmSync(join(root, skill));
			const result = node(
				[bundle, "hook", "codex", ...flags],
				root,
				session("SessionStart"),
			);
			expect(result).toEqual({ status: 0, stdout: "", stderr: "" });
			expect(existsSync(join(root, skill))).toBe(false);
			expect(read(".codex/agents/implementer.toml")).toContain(
				mode === "link" ? "trume-debug" : "trume:debug",
			);
		},
	);

	test("refreshes missing or outdated link skills and leaves vendor skills alone", () => {
		cli("init", "--yes", "--install", "link");
		const started = () =>
			node(
				[bundle, "hook", "codex", "--from", "project"],
				root,
				session("SessionStart"),
			);
		rmSync(join(root, skill));
		write(".claude/skills/trume-debug/.trume-version", "old\n");
		write(".claude/skills/trume-debug/SKILL.md", "Old debug skill\n");
		const output = started();
		expect(output).toEqual({
			status: 0,
			stdout: expect.stringContaining("trume: refreshed project skills.\n"),
			stderr: "",
		});
		expect(read(skill)).toContain("name: trume-tdd");
		expect(read(".claude/skills/trume-debug/SKILL.md")).toContain(
			"name: trume-debug",
		);
		for (const host of [".claude", ".agents"]) {
			const skills = `${host}/skills`;
			for (const [source, sibling] of [
				["review", "design/references/ui-review.md"],
				["spec", "tdd/references/edge-cases.md"],
			]) {
				expect(read(`${skills}/trume-${source}/SKILL.md`)).toContain(
					`../trume-${sibling}`,
				);
				expect(existsSync(join(root, `${skills}/trume-${sibling}`))).toBe(true);
			}
		}
		const linkStart = started().stdout;
		expect(linkStart).toContain("trume: No open work.");
		expect(linkStart).not.toContain("refreshed project skills");
		cli("upgrade", "--install", "vendor");
		expect(read(".gitignore")).not.toContain("/skills/trume-*/");
		write(marker, "old\n");
		const vendorStart = started().stdout;
		expect(vendorStart).toContain("trume: No open work.");
		expect(vendorStart).not.toContain("refreshed project skills");
		expect(read(marker)).toBe("old\n");
	});

	test("init --install link retires the vendored runtime and keeps the link skills", () => {
		cli("init", "--yes", "--install", "vendor");
		cli("init", "--yes", "--install", "link");
		for (const path of [entry, "trume/vendor/package.json", vendorManifest])
			expect(existsSync(join(root, path))).toBe(false);
		expect(read(skill)).toContain("name: trume-tdd");
		expect(existsSync(join(root, ".trume/skill-install.json"))).toBe(true);
		expect(cli("upgrade")).not.toContain("✓ removed .agents/skills");
		expect(read(skill)).toContain("name: trume-tdd");
	}, 30_000);

	test("re-init retires generated files for a host removed from project settings", () => {
		cli("init", "--yes", "--install", "vendor", "--cli", "both");
		const retired = [
			".codex/hooks.json",
			".codex/agents/reviewer.toml",
			".agents/skills/trume-tdd/SKILL.md",
			entry,
		];
		for (const path of retired) expect(existsSync(join(root, path))).toBe(true);
		write("AGENTS.md", `# My instructions\n\n${read("AGENTS.md")}`);
		write(
			"trume/project.yaml",
			read("trume/project.yaml")
				.replace(/^clis:.*$/m, "clis: [claude]")
				.replace(/^install:.*$/m, "install: link"),
		);
		cli("init", "--yes");
		for (const path of retired)
			expect(existsSync(join(root, path))).toBe(false);
		expect(read("AGENTS.md").trim()).toBe("# My instructions");
		expect(read(".claude/skills/trume-tdd/SKILL.md")).toContain(
			"name: trume-tdd",
		);
	}, 30_000);

	test("re-init leaves a disabled host's linked configuration and skills alone", () => {
		cli("init", "--yes", "--install", "link", "--cli", "claude");
		write("shared-codex/hooks.json", '{"hooks": {}}\n');
		write("shared-agents/skills/trume-tdd/SKILL.md", "My shared skills\n");
		symlinkSync(join(root, "shared-codex"), join(root, ".codex"), "junction");
		symlinkSync(join(root, "shared-agents"), join(root, ".agents"), "junction");
		cli("init", "--yes");
		expect(read(".codex/hooks.json")).toBe('{"hooks": {}}\n');
		expect(read(".agents/skills/trume-tdd/SKILL.md")).toBe(
			"My shared skills\n",
		);
	}, 30_000);

	test("moving an incomplete vendor install to link retires its managed runtime", () => {
		cli("init", "--yes", "--install", "vendor");
		rmSync(join(root, "trume/vendor/package.json"));
		cli("upgrade", "--install", "link");
		expect(existsSync(join(root, entry))).toBe(false);
		expect(existsSync(join(root, vendorManifest))).toBe(false);
	}, 30_000);

	test("adding a host to vendor init retires obsolete managed runtime files", () => {
		cli("init", "--yes", "--install", "vendor", "--cli", "claude");
		const stale = "trume/vendor/dist/obsolete.js";
		const contents = "// Older bundle chunk\n";
		write(stale, contents);
		write(
			vendorManifest,
			JSON.stringify({
				...JSON.parse(read(vendorManifest)),
				[stale]: installDigest(contents),
			}),
		);
		cli("init", "--yes", "--cli", "both");
		expect(existsSync(join(root, stale))).toBe(false);
		expect(read(vendorManifest)).not.toContain(stale);
	}, 30_000);

	test("init and add can run without readable workflow state", () => {
		cli("init", "--yes", "--install", "link");
		write(".trume/state.json", "{");
		for (const [command, flag] of [
			["init", "--help"],
			["add", "-h"],
		] as const) {
			expect(cli(command, flag)).toContain(`Usage: trume ${command}`);
		}
		const invalid = node([bundle, "add", "unknown"]);
		expect(invalid.status).toBe(2);
		expect(invalid.stderr).toContain("Usage: trume add");
	});

	test("moving to vendor drops the link skill ignore lines when no skill copies are on disk", () => {
		cli("init", "--yes", "--install", "link");
		expect(read(".gitignore")).toContain(".claude/skills/trume-*/");
		rmSync(join(root, ".claude/skills"), { recursive: true });
		rmSync(join(root, ".agents/skills"), { recursive: true });
		write(
			"trume/project.yaml",
			read("trume/project.yaml").replace(/^install: \w+$/m, "install: vendor"),
		);
		cli("upgrade");
		expect(read(".gitignore")).not.toContain("skills/trume-*/");
	}, 30_000);

	test.each(["both", "claude"])(
		"init with %s keeps the recorded version while it keeps an older vendored runtime",
		(clis) => {
			cli("init", "--yes", "--install", "vendor", "--cli", clis);
			write(
				"trume/vendor/package.json",
				`${JSON.stringify({ type: "module", private: true, version: "0.0.1" }, null, 2)}\n`,
			);
			write("trume/version", "0.0.1\n");
			cli("init", "--yes");
			expect(read("trume/version")).toBe("0.0.1\n");
			expect(read("trume/vendor/package.json")).toContain("0.0.1");
		},
		30_000,
	);

	test("init keeps the recorded version when the vendored package.json is unreadable", () => {
		cli("init", "--yes", "--install", "vendor");
		write("trume/vendor/package.json", "null");
		write("trume/version", "0.0.1\n");
		cli("init", "--yes");
		expect(read("trume/version")).toBe("0.0.1\n");
	}, 30_000);

	test("upgrade to vendor writes the vendored package.json after the files it describes", () => {
		cli("init", "--yes", "--install", "link");
		const wrote = cli("upgrade", "--install", "vendor")
			.split("\n")
			.filter((line) => line.startsWith("✓ wrote "))
			.map((line) => line.slice("✓ wrote ".length));
		const manifest = wrote.indexOf(vendorManifest);
		expect(manifest).toBeGreaterThan(-1);
		expect(wrote[manifest + 1]).toBe("trume/vendor/package.json");
		expect(
			wrote
				.filter((path) => path.startsWith("trume/vendor/dist/"))
				.every((path) => wrote.indexOf(path) < manifest),
		).toBe(true);
	}, 30_000);

	test("a re-run applies the settings passed as flags without asking", async () => {
		cli(
			"init",
			"--yes",
			"--install",
			"vendor",
			"--mode",
			"docs",
			"--lang",
			"Vietnamese",
		);
		const config = read("trume/project.yaml");
		const tty = terminal([
			["Which CLIs should trume set up?", "\r"],
			["Set up trume here?", "\r"],
			["Uninstall the trume plugin for Codex?", "\r"],
		]);
		const code = await runInitCli(
			["--mode", "idea", "--lang", "French", "--install", "link"],
			{
				...tty,
				plugins: installedCodex,
			},
		);
		expect(code).toBe(0);
		expect(tty.output()).not.toContain("Where does the project start?");
		expect(tty.output()).not.toContain("Which language");
		expect(tty.output()).not.toContain("How should trume be installed");
		expect(tty.output()).toContain("codex plugin remove trume@trume");
		expect(tty.output()).not.toContain("How should the work run?");
		expect(read("trume/project.yaml")).not.toBe(config);
		expect(readProjectConfig(root)).toMatchObject({
			mode: "idea",
			install: "link",
			language: "French",
		});
	}, 30_000);

	test("a re-run without flags keeps the saved settings", async () => {
		cli(
			"init",
			"--yes",
			"--install",
			"vendor",
			"--mode",
			"docs",
			"--lang",
			"Vietnamese",
		);
		const config = read("trume/project.yaml");
		const tty = terminal();
		expect(await runInitCli(["--yes"], tty)).toBe(0);
		expect(tty.output()).toContain("Commit trume/vendor");
		expect(read("trume/project.yaml")).toBe(config);
		expect(read("AGENTS.md")).toContain("reply to the user in Vietnamese");
	}, 30_000);

	test("rejects incomplete or invalid metadata from the built plugin", () => {
		const graph = readFileSync("plugin/dist/.trume-bundle.json", "utf8");
		const parse = JSON.parse;
		for (const [outputs, expected] of [
			[{}, "Missing trume.js in the trume bundle graph"],
			[
				{ "./trume.js": { imports: [{ path: "../unbuilt.js" }] } },
				"Invalid chunk in the trume bundle graph",
			],
		] as const) {
			const read = spyOn(JSON, "parse").mockImplementation((text, reviver) =>
				text === graph ? { outputs } : parse(text, reviver),
			);
			try {
				expect(() =>
					planAssets(root, "vendor", "plugin", "init", ["claude"]),
				).toThrow(expected);
			} finally {
				read.mockRestore();
			}
		}
	});

	test("honors the inventory of a vendored runtime when planning another install", async () => {
		expect(await runInitCli(["--yes", "--install", "vendor"], terminal())).toBe(
			0,
		);
		const original = read(vendorManifest);
		const install = readInstallInventory(root);
		if (!install) throw new Error("Expected a vendor inventory");
		const untracked = "trume/vendor/skills/tdd/local-notes.md";
		write(untracked, "Project-only notes.\n");
		const assets = spyOn(overlayAssets, "bundledSkills").mockReturnValue(
			pathToFileURL(`${join(root, "trume/vendor/skills")}/`),
		);
		try {
			const target = join(root, "teammate");
			mkdirSync(target);
			const plan = planAssets(target, "vendor", "plugin", "init", ["claude"]);
			expect(plan.write.has(untracked)).toBe(false);
			expect(plan.write.get("trume/vendor/dist/trume.js")).toEqual(
				readFileSync(join(root, "trume/vendor/dist/trume.js")),
			);
			expect(plan.write.has(".claude/skills/trume-tdd/SKILL.md")).toBe(true);
		} finally {
			assets.mockRestore();
		}

		const tracked = ".claude/skills/trume-tdd/SKILL.md";
		rmSync(join(root, tracked));
		write(
			vendorManifest,
			JSON.stringify({ ...install, [tracked]: "0".repeat(64) }),
		);
		expect(() =>
			planAssets(root, "vendor", "vendor", "init", ["claude"]),
		).toThrow("The vendored install is incomplete");
		write(vendorManifest, "[]");
		expect(() => readInstallInventory(root)).toThrow(
			"Invalid trume file inventory",
		);
		write(vendorManifest, original);

		const target = join(root, "teammate");
		const firstLink = planAssets(target, "link", "plugin", "init", ["claude"]);
		for (const [file, bytes] of firstLink.write) {
			mkdirSync(dirname(join(target, file)), { recursive: true });
			writeFileSync(join(target, file), bytes);
		}
		writeFileSync(join(target, tracked), "# Locally edited skill\n");
		const keepLocal = planAssets(target, "link", "link", "init", ["claude"]);
		expect(keepLocal.keep).toContain(tracked);
		expect(keepLocal.write.has(tracked)).toBe(false);
	}, 30_000);

	test("previews, upgrades, and switches installs while preserving user files", async () => {
		expect(await runInitCli(["--yes", "--install", "vendor"], terminal())).toBe(
			0,
		);
		const version = cli("--version").trim();
		const brainstormReadme = "trume/01a-brainstorm/README.md";
		rmSync(join(root, brainstormReadme));
		write(marker, "old\n");
		write(skill, "Old tdd skill\n");
		write("trume/vendor/user-notes.txt", "keep vendor notes\n");
		write(".agents/skills/trume-tdd/personal.md", "keep skill notes\n");
		write(
			"trume/vendor/skills/tdd/references/personal.md",
			"keep personal notes\n",
		);
		write("trume/03-specs/F019-my-feature.md", "keep my spec\n");
		write("trume/WORKFLOW.md", "Old manual\n");
		write("trume/version", "0.0.1\n");
		const before = files(root)
			.sort()
			.map((path) => [path, read(path)]);
		const upgradePreview = cli("upgrade", "--dry-run");
		expect(upgradePreview).toContain(`Write  ${skill}`);
		expect(upgradePreview).toContain("Write  trume/WORKFLOW.md");
		expect(upgradePreview).toContain(`Write  ${brainstormReadme}`);
		expect(
			files(root)
				.sort()
				.map((path) => [path, read(path)]),
		).toEqual(before);
		const upgraded = cli("upgrade");
		expect(upgraded).toContain(`✓ wrote ${skill}`);
		expect(upgraded).toContain("What's new since 0.0.1:");
		expect(cli("upgrade")).not.toContain("What's new");
		expect(read("trume/WORKFLOW.md")).toContain("## single execution");
		expect(read(brainstormReadme)).toStartWith("# 01a-brainstorm\n");
		expect(read(marker).trim()).toBe(version);
		expect(read(skill)).toContain("trume-debug");

		// Git can give committed text CRLF line endings on Windows.
		write(entry, read(entry).replace(/\r?\n/g, "\r\n"));
		write(
			"trume/project.yaml",
			"\uFEFFinstall: vendor # keep this comment\r\nmode: idea\r\n",
		);
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli(["--install", "link", "--dry-run"], root)).toBe(0);
			const preview = output.mock.calls.flat().join("\n");
			expect(preview).toContain(`Remove ${entry}`);
			expect(preview).toContain(`Remove ${skill}`);
			expect(preview).not.toContain("Remove trume/vendor/user-notes.txt");
			expect(runUpgradeCli(["--install", "link"], root)).toBe(0);
		} finally {
			output.mockRestore();
		}
		expect(readProjectConfig(root).install).toBe("link");
		expect(read("trume/project.yaml")).toBe(
			"\uFEFFinstall: link # keep this comment\r\nmode: idea\r\n",
		);
		expect(existsSync(join(root, entry))).toBe(false);
		expect(existsSync(join(root, skill))).toBe(false);
		expect(read(".codex/hooks.json")).toContain(
			"trume hook codex --from project",
		);
		expect(read(".gitignore")).toContain(".agents/skills/trume-*/");
		expect(read("trume/vendor/user-notes.txt")).toBe("keep vendor notes\n");
		expect(read(".agents/skills/trume-tdd/personal.md")).toBe(
			"keep skill notes\n",
		);
		expect(read("trume/vendor/skills/tdd/references/personal.md")).toBe(
			"keep personal notes\n",
		);
		expect(read("trume/03-specs/F019-my-feature.md")).toBe("keep my spec\n");
		expect(
			node(
				[bundle, "hook", "codex", "--from", "project"],
				root,
				session("SessionStart"),
			).stdout,
		).toContain("trume: refreshed project skills.\n");
		expect(read(skill)).toContain("name: trume-tdd");
	}, 30_000);

	test("upgrade and init update unedited Claude role files with Skill and warn for edited ones", async () => {
		expect(
			await runInitCli(
				["--yes", "--install", "link", "--cli", "claude"],
				terminal(),
			),
		).toBe(0);
		const designer = ".claude/agents/designer.md";
		const implementer = ".claude/agents/implementer.md";
		const withoutSkill = (text: string) => text.replace("  - Skill\n", "");
		write(designer, withoutSkill(read(designer)));
		const editedImpl = withoutSkill(read(implementer)).replace(
			"name: implementer\n",
			"name: implementer\nmodel: sonnet\n",
		);
		write(implementer, editedImpl);

		const dryRunLog = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli(["--dry-run"], root)).toBe(0);
			const preview = dryRunLog.mock.calls.flat().join("\n");
			expect(preview).toContain(`Write  ${designer}`);
			expect(preview).toContain(`Keep   ${implementer}`);
		} finally {
			dryRunLog.mockRestore();
		}

		const upgradeLog = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(runUpgradeCli([], root)).toBe(0);
			const output = upgradeLog.mock.calls.flat().join("\n");
			expect(output).toContain(`✓ wrote ${designer}`);
			expect(output).toContain(implementer);
			expect(output).toContain("Skill");
			expect(output).not.toContain("✓ already up to date");
		} finally {
			upgradeLog.mockRestore();
		}
		expect(read(designer)).toMatch(/^ {2}- Skill$/m);
		expect(read(implementer)).toBe(editedImpl);

		// Re-running init also updates unedited role files and notices edited ones.
		write(designer, withoutSkill(read(designer)));
		const initLines = initProject(root, {
			mode: "idea",
			language: "English",
			force: false,
			install: "link",
			clis: ["claude"],
			reuseConfig: true,
		});
		expect(initLines.join("\n")).toContain(designer);
		expect(initLines.join("\n")).toContain(implementer);
		expect(initLines.join("\n")).toContain("Skill");
		expect(read(designer)).toMatch(/^ {2}- Skill$/m);
		expect(read(implementer)).toBe(editedImpl);
	}, 30_000);
});

test("a shared remote keeps no token from the URL query", () => {
	const dir = mkdtempSync(join(tmpdir(), "trume-origin-"));
	try {
		git(dir, "init", "-q");
		git(
			dir,
			"remote",
			"add",
			"origin",
			"https://user:secret@example.test/api.git?token=abc#frag",
		);
		expect(originUrl(dir)).toBe("https://example.test/api.git");
		git(dir, "remote", "set-url", "origin", "ssh://git@example.test/repo");
		expect(originUrl(dir)).toBe("ssh://git@example.test/repo");
		git(
			dir,
			"remote",
			"set-url",
			"origin",
			"ssh://git:placeholder@example.test/repo",
		);
		expect(originUrl(dir)).toBeUndefined();
		git(dir, "remote", "set-url", "origin", "https://[bad");
		expect(originUrl(dir)).toBeUndefined();
		// An empty folder inside the repo is not a repo with that origin.
		mkdirSync(join(dir, "api"));
		expect(originUrl(join(dir, "api"))).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a repo folder with glob characters is ignored literally", () => {
	expect(ignoreRepoLines("", ["api[1]", "web*"])).toBe(
		"/api\\[1\\]/\n/web\\*/\n",
	);
});

test("installer scripts fail when the installed package has no bin even if an older shim exists", () => {
	const dir = mkdtempSync(join(tmpdir(), "trume-install-script-"));
	const repoRoot = join(import.meta.dir, "..");
	const stubBin = join(dir, "stub-bin");
	const prefix = join(dir, "prefix");
	const root = join(prefix, "lib", "node_modules");
	const pkgDir = join(root, "@anhtranhai835", "trume");
	const onWindows = process.platform === "win32";
	const posixBin = join(prefix, "bin");
	const pkgJson = join(pkgDir, "package.json");
	try {
		mkdirSync(stubBin, { recursive: true });
		mkdirSync(posixBin, { recursive: true });
		mkdirSync(pkgDir, { recursive: true });
		if (onWindows) {
			writeFileSync(
				join(stubBin, "npm.cmd"),
				'@echo off\r\nif "%1"=="prefix" (echo %TRUME_STUB_PREFIX%& exit /b 0)\r\nif "%1"=="root" (echo %TRUME_STUB_ROOT%& exit /b 0)\r\nexit /b 0\r\n',
			);
			// Node also ships npm.ps1, which the Restricted policy blocks.
			writeFileSync(join(stubBin, "npm.ps1"), "exit 1\r\n");
			writeFileSync(join(prefix, "trume.cmd"), "@echo 1.2.3\r\n");
		}
		writeFileSync(
			join(stubBin, "npm"),
			'#!/usr/bin/env sh\ncase "$1" in\n  prefix) printf "%s\\n" "$TRUME_STUB_PREFIX" ;;\n  root) printf "%s\\n" "$TRUME_STUB_ROOT" ;;\n  *) exit 0 ;;\nesac\n',
		);
		chmodSync(join(stubBin, "npm"), 0o755);
		writeFileSync(join(posixBin, "trume"), "#!/usr/bin/env sh\necho 1.2.3\n");
		chmodSync(join(posixBin, "trume"), 0o755);

		const env = {
			...process.env,
			PATH: `${stubBin}${delimiter}${process.env.PATH ?? ""}`,
			TRUME_REF: "main",
			TRUME_STUB_PREFIX: prefix,
			TRUME_STUB_ROOT: root,
		};
		const psShell = onWindows ? "powershell" : "pwsh";

		writeFileSync(pkgJson, JSON.stringify({ name: "@anhtranhai835/trume" }));
		const shFail = childProcess.spawnSync(
			"bash",
			[join(repoRoot, "install.sh")],
			{ env, encoding: "utf8" },
		);
		expect(shFail.status).not.toBe(0);
		expect(shFail.stderr).toContain("has no trume command");

		const psFail = childProcess.spawnSync(
			psShell,
			["-NoLogo", "-NoProfile", "-File", join(repoRoot, "install.ps1")],
			{ env, encoding: "utf8" },
		);
		expect(psFail.stdout).toContain("has no trume command");
		expect(psFail.stdout).not.toContain("Installed trume");

		writeFileSync(
			pkgJson,
			JSON.stringify({
				name: "@anhtranhai835/trume",
				bin: { trume: "dist/trume.js" },
			}),
		);
		const shPass = childProcess.spawnSync(
			"bash",
			[join(repoRoot, "install.sh")],
			{ env, encoding: "utf8" },
		);
		expect(shPass.status).toBe(0);
		expect(shPass.stdout).toContain("Installed trume 1.2.3.");

		const psPass = childProcess.spawnSync(
			psShell,
			["-NoLogo", "-NoProfile", "-File", join(repoRoot, "install.ps1")],
			{ env, encoding: "utf8" },
		);
		expect(psPass.status).toBe(0);
		expect(psPass.stdout).toContain("Installed trume 1.2.3.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

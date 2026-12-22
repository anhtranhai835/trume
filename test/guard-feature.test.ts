import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeToEvent } from "../src/adapters/claude.ts";
import { codexToEvent } from "../src/adapters/codex.ts";
import { applyGateLevel } from "../src/core/gates.ts";
import type { RuntimeState } from "../src/core/state.ts";
import { type GuardOptions, guard } from "../src/hooks/guard.ts";

const idleOptions: GuardOptions = { state: { attempts: {} } };

const root = "C:/proj";
const dir = "trume/06-implementation/F001-login";
const designDir = "trume/04-design/F001-login";
type Feature = NonNullable<RuntimeState["feature"]>;
const feature = (
	phase: Feature["phase"],
	route: Feature["route"] = "feature",
) => ({ id: "F001", name: "Login", route, phase, dir }) satisfies Feature;

const fixture = (cli: string, name: string) =>
	JSON.parse(
		readFileSync(
			join(import.meta.dir, "fixtures", cli, `${name}.json`),
			"utf8",
		),
	);
const claudeWrite = (file: string) =>
	claudeToEvent({
		...fixture("claude-code", "PreToolUse-Write"),
		cwd: root,
		tool_input: { file_path: `${root}/${file}`, content: "x" },
	});
const claudeBash = (command: string, cwd = root) =>
	claudeToEvent({
		...fixture("claude-code", "PreToolUse-Write"),
		cwd,
		tool_name: "Bash",
		tool_input: { command },
	});
const codexPatch = (file: string) =>
	codexToEvent({
		...fixture("codex", "PreToolUse-apply_patch"),
		cwd: root,
		tool_input: {
			command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch`,
		},
	});

const opts = (f: Feature): GuardOptions => ({
	state: { attempts: {}, feature: f },
});

test("both providers block writes to configured repositories and their ancestors", () => {
	const options: GuardOptions = {
		state: idleOptions.state,
		readOnly: ["archives/old", "C:/legacy api"],
	};
	const codexBash = (command: string) =>
		codexToEvent({
			...fixture("codex", "PreToolUse-Bash"),
			cwd: root,
			tool_input: { command },
		});
	for (const event of [
		claudeWrite("archives/old/a.ts"),
		codexPatch("archives/old/a.ts"),
		codexPatch("C:/legacy api/a.ts"),
		...[claudeBash, codexBash].flatMap((shell) => [
			shell('Set-Content -LiteralPath "../legacy api/a" x'),
			shell("echo x > archives/old/new"),
			shell("cd archives/old && touch a"),
			shell("mv archives/old/a new"),
			shell("cp source archives/old"),
			shell("rm -r archives"),
			shell("cd archives && find old -delete"),
			shell("git -C archives/old add a"),
			shell("git -C archives/old restore a"),
			shell("node -e \"fs.copyFileSync('new', 'archives/old/a')\""),
		]),
	]) {
		const decision = guard(event, root, options);
		expect(decision).toMatchObject({
			type: "block",
			category: "readonly-repository",
		});
		expect(
			applyGateLevel(decision, {
				verify: "shadow",
				tdd: "shadow",
				system: "hard",
				lock: "hard",
			}).type,
		).toBe("block");
	}
	for (const shell of [claudeBash, codexBash]) {
		for (const command of [
			"rg --files archives/old",
			'Get-Content "../legacy api/a"',
			"git -C archives/old status",
			'cp "../legacy api/a" new',
			"python -c \"open('../legacy api/a', 'r').read()\"",
			"node -e \"fs.copyFileSync('../legacy api/a', 'new')\"",
			"touch archives/older/a",
		]) {
			expect(guard(shell(command), root, options)).toEqual({ type: "allow" });
		}
	}
});

test("execution: multi blocks writes to files another running task owns", () => {
	const others: GuardOptions = {
		state: { attempts: {}, feature: feature("implement") },
		otherTaskFiles: { "src/b.ts": "T02" },
	};
	for (const event of [
		claudeWrite("src/b.ts"),
		claudeBash("echo x > src/b.ts"),
		claudeBash("rm src/b.ts"),
		codexPatch("src/b.ts"),
		codexToEvent({
			...fixture("codex", "PreToolUse-apply_patch"),
			cwd: root,
			tool_input: {
				command: "*** Begin Patch\n*** Delete File: src/b.ts\n*** End Patch",
			},
		}),
	]) {
		expect(guard(event, root, others)).toMatchObject({
			type: "block",
			category: "task-guard",
			targets: ["src/b.ts (T02)"],
		});
	}
	expect(guard(claudeWrite("src/a.ts"), root, others).type).toBe("allow");
});

test("execution: multi matches folder and glob Files of another task", () => {
	for (const owned of ["src/auth/", "src/auth/**"]) {
		const others: GuardOptions = {
			state: { attempts: {}, feature: feature("implement") },
			otherTaskFiles: { [owned]: "T02" },
		};
		expect(guard(claudeWrite("src/auth/login.ts"), root, others)).toMatchObject(
			{
				type: "block",
				category: "task-guard",
				targets: ["src/auth/login.ts (T02)"],
			},
		);
		expect(guard(claudeWrite("src/a.ts"), root, others).type).toBe("allow");
	}
});

test("execution: multi blocks moving or deleting a folder that holds another task's file", () => {
	const others: GuardOptions = {
		state: { attempts: {}, feature: feature("implement") },
		otherTaskFiles: { "src/b.ts": "T02" },
	};
	for (const command of ["rm -r src", "mv src lib"]) {
		expect(guard(claudeBash(command), root, others)).toMatchObject({
			type: "block",
			category: "task-guard",
			targets: ["src (T02)"],
		});
	}
	for (const command of ["mkdir -p src", "rm -r srcx"]) {
		expect(guard(claudeBash(command), root, others).type).toBe("allow");
	}
});

test("a task owns glob matches inside a moved folder", () => {
	const project = mkdtempSync(join(tmpdir(), "trume-owner-"));
	try {
		mkdirSync(join(project, "src/admin/pages"), { recursive: true });
		writeFileSync(join(project, "src/admin/pages/route.ts"), "export {};\n");
		const options: GuardOptions = {
			state: { attempts: {}, feature: feature("implement") },
			otherTaskFiles: { "src/*/pages/route.ts": "T02" },
		};
		const decision = guard(
			claudeBash("mv src/admin admin", project),
			project,
			options,
		);
		expect(decision).toMatchObject({
			type: "block",
			category: "task-guard",
			targets: ["src/admin (T02)"],
		});
		mkdirSync(join(project, "src/public/pages"), { recursive: true });
		writeFileSync(join(project, "src/public/pages/index.ts"), "export {};\n");
		expect(
			guard(claudeBash("mv src/public public", project), project, options).type,
		).toBe("allow");
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

test("before Implement only trume/ can be written", () => {
	const spec = opts(feature("spec"));
	for (const event of [
		claudeWrite("src/login.ts"),
		claudeWrite("test/login.test.ts"),
		claudeBash("echo x > src/login.ts"),
		codexPatch("src/login.ts"),
	]) {
		expect(guard(event, root, spec)).toMatchObject({
			type: "block",
			category: "task-guard",
			reason: expect.stringContaining("SPEC"),
		});
	}
	for (const file of [
		"trume/03-specs/F001-login.md",
		"trume/component-catalog.md",
	]) {
		expect(guard(claudeWrite(file), root, spec)).toEqual({ type: "allow" });
	}
});

test("before Implement a write through an unexpanded shell variable is not blocked as outside trume/", () => {
	const event = codexToEvent({
		...fixture("codex", "PreToolUse-Bash"),
		cwd: root,
		tool_input: {
			command:
				"$path='trume/glossary.md'\n(Get-Content $path -Raw) | Set-Content $path -Encoding ascii",
		},
	});
	expect(guard(event, root, opts(feature("grill")))).toEqual({
		type: "allow",
	});
});

test.each([
	'tmp=$(mktemp); git diff > "$tmp"; rm -f "$tmp"',
	"Remove-Item $env:TEMP\\x.txt",
	"rm ~/scratch.txt",
])("REQ-1: %s is not blocked before Implement or in REVIEW", (command) => {
	const event = claudeBash(command);
	expect(guard(event, root, opts(feature("spec")))).toEqual({ type: "allow" });
	const review: GuardOptions = {
		state: {
			attempts: {},
			task: {
				id: "T01",
				reqs: ["REQ-1"],
				phase: "review",
				lockedTests: {},
				baseTestSnapshots: {},
				reviewStatus: "pending",
			},
		},
	};
	expect(guard(event, root, review)).toEqual({ type: "allow" });
});

test("REQ-1: TEST allows editing the files a listed test folder holds", () => {
	const project = mkdtempSync(join(tmpdir(), "trume-guard-"));
	try {
		mkdirSync(join(project, "test"));
		const run = (folder: string) =>
			guard(
				claudeBash(`grep -rl foo ${folder} | xargs sed -i s/a/b/`, project),
				project,
				{
					state: {
						attempts: {},
						task: {
							id: "T01",
							reqs: ["REQ-1"],
							phase: "test",
							lockedTests: {},
							baseTestSnapshots: {},
							reviewStatus: "pending",
						},
					},
				},
			);
		expect(run("test")).toEqual({ type: "allow" });
		expect(run("src")).toMatchObject({ type: "block", targets: ["src"] });
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

test.each(["rm -rf .", "find . -delete"])(
	"blocks %s before Implement",
	(command) => {
		expect(
			guard(claudeBash(command), root, opts(feature("spec"))),
		).toMatchObject({
			type: "block",
			category: "task-guard",
			targets: ["."],
		});
	},
);

test("checks the real project root and the existing prefix of a new write target", () => {
	const project = mkdtempSync(join(tmpdir(), "trume-guard-"));
	try {
		const alias = join(project, "alias");
		symlinkSync(project, alias, "junction");
		for (const [cwd, projectRoot] of [
			[project, alias],
			[alias, project],
		] as const) {
			const event = claudeToEvent({
				...fixture("claude-code", "PreToolUse-Write"),
				cwd,
				tool_input: {
					file_path: join(cwd, "new-folder", "new-file.ts"),
					content: "x",
				},
			});
			expect(guard(event, projectRoot, opts(feature("spec")))).toMatchObject({
				type: "block",
				category: "task-guard",
				targets: ["new-folder/new-file.ts"],
			});
		}
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

test("Design permits workflow mockups while product code and later mockup edits stay blocked", () => {
	const design = opts(feature("design"));
	const html = `${designDir}/option-a.html`;
	expect(guard(codexPatch(html), root, design)).toEqual({ type: "allow" });
	expect(guard(claudeWrite(`${designDir}/design.md`), root, design)).toEqual({
		type: "allow",
	});
	for (const target of [`${designDir}/extra.js`, "src/login.ts"]) {
		expect(guard(codexPatch(target), root, design).type).toBe("block");
	}
	expect(guard(codexPatch(html), root, opts(feature("plan"))).type).toBe(
		"block",
	);
});

test("Brainstorm allows its document but blocks product code in both hosts", () => {
	const options = opts(feature("brainstorm"));
	for (const write of [claudeWrite, codexPatch]) {
		expect(guard(write("src/login.ts"), root, options)).toMatchObject({
			type: "block",
			category: "task-guard",
			reason: expect.stringContaining("BRAINSTORM"),
		});
		expect(
			guard(write("trume/01a-brainstorm/F001-login.md"), root, options),
		).toEqual({ type: "allow" });
	}
});

test("the user can open the gate, and quick fixes or Implement are not blocked", () => {
	const blocked = guard(
		claudeWrite("src/login.ts"),
		root,
		opts(feature("plan")),
	);
	expect(blocked.type).toBe("block");
	expect(
		applyGateLevel(blocked, {
			verify: "hard",
			tdd: "shadow",
			lock: "hard",
			system: "hard",
		}),
	).toEqual({ type: "allow" });
	expect(
		guard(claudeWrite("src/login.ts"), root, opts(feature("implement"))),
	).toEqual({ type: "allow" });
	expect(
		guard(claudeWrite("src/login.ts"), root, opts(feature("implement", "fix"))),
	).toEqual({ type: "allow" });
});

test("E4: REQ-1 shell control flow keeps Evaluate reopen operator-only", () => {
	const options = opts(feature("evaluate"));
	const reopen = 'trume task reopen-test T01 --reason "adjust assertion"';
	for (const command of [
		`if true; then ${reopen}; fi`,
		`if false; then :; else ${reopen}; fi`,
		`for i in 1; do ${reopen}; done`,
		`if ${reopen}; then :; fi`,
		`if false; then :; elif ${reopen}; then :; fi`,
		`while ! ${reopen}; do break; done`,
		`until ${reopen}; do break; done`,
	])
		expect(guard(claudeBash(command), root, options)).toMatchObject({
			type: "block",
			category: "trume-command",
		});
	expect(guard(claudeBash(`echo 'then ${reopen}'`), root, options).type).toBe(
		"allow",
	);
});

test("only the input index can be edited by the agent", () => {
	const research = opts(feature("research"));
	for (const event of [
		claudeWrite("trume/00-inputs/brief.pdf"),
		codexPatch("trume/00-inputs/nested/INDEX.md"),
		claudeBash("cp notes.md trume/00-inputs/"),
		claudeBash("rm trume/00-inputs/brief.pdf"),
		claudeBash(
			`cd trume/00-inputs && node -e "fs.writeFileSync('brief.pdf', 'x')"`,
		),
	]) {
		expect(guard(event, root, research)).toMatchObject({
			type: "block",
			category: "readonly-repository",
		});
		expect(guard(event, root, idleOptions)).toMatchObject({ type: "block" });
	}
	expect(
		guard(claudeWrite("trume/00-inputs/INDEX.md"), root, research),
	).toEqual({ type: "allow" });
});

test("Grep checks its search location independently of the search pattern", () => {
	const grep = (cwd: string, input: Record<string, string>) =>
		claudeToEvent({
			...fixture("claude-code", "PreToolUse-Read"),
			cwd,
			tool_name: "Grep",
			tool_input: input,
		});
	const options = { state: { attempts: {} } };
	expect(
		guard(
			grep(root, {
				pattern: "trume/00-inputs/brief.md",
				path: "trume/03-specs",
			}),
			root,
			options,
		),
	).toEqual({ type: "allow" });
	expect(
		guard(
			grep(`${root}/trume/00-inputs`, { pattern: "requirements" }),
			root,
			options,
		),
	).toMatchObject({ type: "block", category: "readonly-repository" });
});

test("keeps feedback append-only for inline scripts after changing directories", () => {
	const event = claudeBash(
		`cd trume && node -e "fs.writeFileSync('FEEDBACK.md', 'x')"`,
	);
	expect(guard(event, root, idleOptions)).toMatchObject({
		type: "block",
		category: "trume-system",
		targets: ["trume/FEEDBACK.md"],
	});
});

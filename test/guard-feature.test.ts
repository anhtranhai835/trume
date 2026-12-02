import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeToEvent } from "../src/adapters/claude.ts";
import { codexToEvent } from "../src/adapters/codex.ts";
import { applyGateLevel } from "../src/core/gates.ts";
import { type GuardOptions, guard } from "../src/core/guard.ts";
import type { RuntimeState } from "../src/core/state.ts";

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
const claudeBash = (command: string) =>
	claudeToEvent({
		...fixture("claude-code", "PreToolUse-Write"),
		cwd: root,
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

const opts = (f: Feature): GuardOptions => ({ feature: f });

test("both providers block writes to configured repositories and their ancestors", () => {
	const options: GuardOptions = { readOnly: ["archives/old", "C:/legacy api"] };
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
				guard: "shadow",
				context: "shadow",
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
		feature: feature("implement"),
		otherTaskFiles: { "src/b.ts": "T02" },
	};
	for (const event of [
		claudeWrite("src/b.ts"),
		claudeBash("echo x > src/b.ts"),
		claudeBash("rm src/b.ts"),
		codexPatch("src/b.ts"),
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
			feature: feature("implement"),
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
			guard: "hard",
			context: "soft",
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

test("stray files in a legacy feature folder are blocked at every step", () => {
	const dir = "trume/features/F001-login";
	for (const phase of ["research", "implement"] as const) {
		expect(
			guard(
				claudeWrite(`${dir}/ghi-chu.md`),
				root,
				opts({ ...feature(phase), dir }),
			),
		).toMatchObject({
			type: "block",
			category: "task-guard",
			reason: expect.stringContaining("01-research.md"),
		});
	}
	expect(
		guard(
			claudeBash(`echo x > ${dir}/ghi-chu.md`),
			root,
			opts({ ...feature("plan"), dir }),
		),
	).toMatchObject({ type: "block" });
	expect(
		guard(
			claudeWrite(`${dir}/tasks/T01/notes.md`),
			root,
			opts({ ...feature("implement"), dir }),
		),
	).toEqual({ type: "allow" });
});

test("only the input index can be edited by the agent", () => {
	const research = opts(feature("research"));
	for (const event of [
		claudeWrite("trume/00-inputs/brief.pdf"),
		codexPatch("trume/00-inputs/nested/INDEX.md"),
		claudeBash("cp notes.md trume/00-inputs/"),
		claudeBash("rm trume/00-inputs/brief.pdf"),
	]) {
		expect(guard(event, root, research)).toMatchObject({
			type: "block",
			category: "readonly-repository",
		});
		expect(guard(event, root)).toMatchObject({ type: "block" });
	}
	expect(
		guard(claudeWrite("trume/00-inputs/INDEX.md"), root, research),
	).toEqual({ type: "allow" });
});

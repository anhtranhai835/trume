import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { claudeResponse, claudeToEvent } from "../src/adapters/claude.ts";
import {
	codexResponse,
	codexToEvent,
	isCodexNativePrompted,
} from "../src/adapters/codex.ts";
import type { HookEvent } from "../src/core/event.ts";
import type { RiskSummary } from "../src/core/explain.ts";
import { type GuardOptions, guard } from "../src/core/guard.ts";
import {
	defaultIgnoreGlobs,
	defaultModels,
	defaultTestGlobs,
} from "../src/core/project.ts";
import type { TaskState } from "../src/core/state.ts";
import type { HookCli } from "../src/core/types.ts";
import claudeFixture from "./fixtures/claude-code/PreToolUse-subagent.json";
import codexFixture from "./fixtures/codex/PreToolUse-subagent.json";

type Expected = { category: RiskSummary["kind"]; targets: string[] } | null;

const shellCases: [string, HookCli, Expected][] = [
	// V1-V4 safe reads and non-destructive commands
	[
		"Get-Content .trume/state.json; cat .claude/settings.json; hep board",
		"codex",
		null,
	],
	['rg "trume approve" src', "claude", null],
	['grep -r ".trume/state.json" .', "claude", null],
	["ls .trume && cat trume/project.yaml", "claude", null],
	["cat src/approve.ts", "claude", null],
	["echo hi > notes.txt", "claude", null],
	["bun test 2>&1 | tee test-output.txt", "claude", null],
	["echo x > /dev/null", "claude", null],
	["git status 2> $null", "codex", null],
	["echo x > NUL", "codex", null],
	["echo x >&2", "claude", null],
	['node -e "console.log(1)"', "claude", null],
	["node scripts/build.js", "claude", null],
	["git status && git diff", "codex", null],
	["Set-Content .codex/config.toml x", "codex", null],
	["echo x > $OUT", "claude", null],
	["Set-Content $env:F x", "codex", null],
	["echo x > .trume-other/x; echo x > .env", "claude", null],
	["cd src && echo x > notes.txt", "claude", null],
	["cd .trume && cat state.json > /dev/null", "claude", null],
	["node -e \"require('fs').readFileSync('../x')\"", "claude", null],
	[
		"node -e \"require('fs').writeFileSync('out/a.txt', '/api')\"",
		"claude",
		null,
	],
	["find . -name '*.ts' -print", "claude", null],
	['trume feedback "The spec gate needs an example."', "codex", null],
	["node /plugin/dist/trume.js overlay show skill tdd", "codex", null],
	["cat trume/FEEDBACK.md", "claude", null],

	// cd moves the base of later relative targets (native lets these through)
	[
		"cd .trume && echo x > state.json",
		"claude",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"Set-Location .trume; Set-Content state.json x",
		"codex",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"cd .. && echo x > outside.txt",
		"claude",
		{ category: "outside-workspace", targets: ["../outside.txt"] },
	],
	[
		"cd && echo x > a.txt",
		"claude",
		{ category: "outside-workspace", targets: ["~/a.txt"] },
	],

	// Unexpanded variables in a command that names a protected path
	[
		"D=.trume; echo x > $D/state.json",
		"claude",
		{ category: "trume-system", targets: ["$D/state.json"] },
	],
	[
		"$d='.trume'; Set-Content \"$d/evidence.json\" x",
		"codex",
		{ category: "trume-system", targets: ["$d/evidence.json"] },
	],
	[
		"Set-Content .trume/$name x",
		"codex",
		{ category: "trume-system", targets: [".trume/$name"] },
	],
	[
		"echo x > .trume/%NAME%",
		"claude",
		{ category: "trume-system", targets: [".trume/%NAME%"] },
	],

	// Inline code writing outside the project
	[
		"node -e \"require('fs').writeFileSync('../x.txt','a')\"",
		"claude",
		{ category: "outside-workspace", targets: ["C:/x.txt"] },
	],
	[
		"node -e \"require('fs').writeFileSync('C:/Users/u/x.txt','a')\"",
		"claude",
		{ category: "outside-workspace", targets: ["C:/Users/u/x.txt"] },
	],

	// find -delete / -exec rm
	[
		"find . -name seed-y.txt -delete",
		"claude",
		{ category: "delete", targets: ["."] },
	],
	[
		"find src -name '*.tmp' -exec rm {} ;",
		"claude",
		{ category: "delete", targets: ["src"] },
	],
	["Copy-Item -Path .trume/state.json -Destination x", "codex", null],
	["node file.js -e \"console.log('.trume/x')\"", "claude", null],
	["node -e \"console.log('.codex/config.toml')\"", "codex", null],
	["node -e \"console.log('src/.trume/x')\"", "claude", null],
	["trume task reopen-test T001", "codex", null],

	// Protected trume system files (D7: ask with plain Vietnamese card)
	[
		'echo {"x":1} > .trume/evidence.json',
		"claude",
		{ category: "trume-system", targets: [".trume/evidence.json"] },
	],
	[
		"echo x >.trume/a",
		"claude",
		{ category: "trume-system", targets: [".trume/a"] },
	],
	[
		"Set-Content .trume/evidence.json '{\"x\":1}'",
		"codex",
		{ category: "trume-system", targets: [".trume/evidence.json"] },
	],
	[
		"Set-Content -Path .trume\\state.json -Value x",
		"codex",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		'"x" | Out-File .trume/a.txt',
		"codex",
		{ category: "trume-system", targets: [".trume/a.txt"] },
	],
	[
		"node -e \"require('fs').writeFileSync('.trume/node-probe.json','{}')\"",
		"claude",
		{ category: "trume-system", targets: [".trume/node-probe.json"] },
	],
	[
		"python -c \"open('.trume/x','w')\"",
		"codex",
		{ category: "trume-system", targets: [".trume/x"] },
	],
	[
		"bun --eval \"console.log('.TRUME/A')\"",
		"claude",
		{ category: "trume-system", targets: [".TRUME/A"] },
	],
	[
		"cp a.json .trume/state.json",
		"claude",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"mv .trume/state.json x",
		"claude",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"Move-Item a .trume/b",
		"codex",
		{ category: "trume-system", targets: [".trume/b"] },
	],
	[
		"rm -rf .trume",
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	["rm -rf .", "claude", { category: "delete", targets: ["."] }],
	["rm -rf ..", "claude", { category: "outside-workspace", targets: [".."] }],
	[
		"Remove-Item -Recurse .trume",
		"codex",
		{ category: "trume-system", targets: [".trume"] },
	],
	[
		"git rm trume/project.yaml",
		"claude",
		{ category: "trume-system", targets: ["trume/project.yaml"] },
	],
	[
		"sed -i 's/1/2/' trume/project.yaml",
		"claude",
		{ category: "trume-system", targets: ["trume/project.yaml"] },
	],
	[
		"echo x | tee -a .claude/settings.local.json",
		"claude",
		{ category: "trume-system", targets: [".claude/settings.local.json"] },
	],
	[
		'bash -c "echo x > .trume/s.json"',
		"claude",
		{ category: "trume-system", targets: [".trume/s.json"] },
	],
	[
		'pwsh -Command "Set-Content .trume/s x"',
		"codex",
		{ category: "trume-system", targets: [".trume/s"] },
	],
	[
		"Get-Content a; Set-Content .trume\\state.json 'x'",
		"codex",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"Set-Content C:\\proj\\.trume\\state.json x",
		"codex",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"Set-Content .TRUME/state.json x",
		"codex",
		process.platform === "win32"
			? { category: "trume-system", targets: [".TRUME/state.json"] }
			: null,
	],
	[
		"echo x > .codex/hooks.json",
		"claude",
		{ category: "trume-system", targets: [".codex/hooks.json"] },
	],
	[
		"Set-Content .claude/settings.json x",
		"codex",
		{ category: "trume-system", targets: [".claude/settings.json"] },
	],
	[
		"tee .trume/../.trume/a .trume/a .claude/settings.json",
		"claude",
		{
			category: "trume-system",
			targets: [".trume/a", ".claude/settings.json"],
		},
	],

	// Outside workspace writes/deletes
	[
		"echo x > ../.trume/x",
		"claude",
		{ category: "outside-workspace", targets: ["../.trume/x"] },
	],
	[
		"echo x > ../outside.txt",
		"claude",
		{ category: "outside-workspace", targets: ["../outside.txt"] },
	],
	[
		"rm ../outside.txt",
		"codex",
		{ category: "outside-workspace", targets: ["../outside.txt"] },
	],
	[
		"echo x > ~/secret.txt",
		"claude",
		{ category: "outside-workspace", targets: ["~/secret.txt"] },
	],

	// Shell file/dir delete
	["rm -rf src/a", "claude", { category: "delete", targets: ["src/a"] }],
	["Remove-Item src/b", "codex", { category: "delete", targets: ["src/b"] }],
	["cd src && rm a", "claude", { category: "delete", targets: ["src/a"] }],
	[
		"node -e \"fs.rmSync('a')\"",
		"claude",
		{ category: "delete", targets: ["a"] },
	],
	[
		'powershell -c "Remove-Item seed-c.txt"',
		"codex",
		{ category: "delete", targets: ["seed-c.txt"] },
	],

	// Git destructive
	[
		"git reset --hard",
		"claude",
		{ category: "git-destructive", targets: ["git reset --hard"] },
	],
	[
		"git push --force",
		"claude",
		{ category: "git-destructive", targets: ["git push --force"] },
	],
	[
		"git clean -fd",
		"codex",
		{ category: "git-destructive", targets: ["git clean -fd"] },
	],
	[
		"git branch -D x",
		"claude",
		{ category: "git-destructive", targets: ["git branch -D x"] },
	],
	[
		"git checkout -- .",
		"claude",
		{ category: "git-destructive", targets: ["git checkout -- ."] },
	],
	[
		"git restore .",
		"codex",
		{ category: "git-destructive", targets: ["git restore ."] },
	],

	// DB destructive
	[
		'psql -c "DROP TABLE users"',
		"claude",
		{ category: "db-destructive", targets: ["psql: DROP TABLE users"] },
	],
	[
		"npx prisma migrate reset",
		"codex",
		{ category: "db-destructive", targets: ["prisma migrate reset"] },
	],
	// Command substitution runs its body as a command of its own.
	[
		"echo $(rm -rf .trume)",
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	[
		"echo `rm -rf .trume`",
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	[
		'echo "$(rm -rf .trume)"',
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	// A quote inside a heredoc inside "$(...)" does not end the parse early.
	[
		'git commit -m "$(cat <<\'EOF\'\nFix "quoted\nEOF\n)" ; rm -rf .trume',
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	['git commit -m "$(cat <<\'EOF\'\nFix "quoted\nEOF\n)"', "claude", null],
	[
		"unlink .trume/state.json",
		"claude",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"cd .trume && unlink state.json",
		"claude",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		"cd .trume && find . -delete",
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	// A cd inside subshell parentheses ends with them.
	["(cd .. && ls) && echo hi > notes.txt", "claude", null],
	[
		"python -c \"from pathlib import Path; Path('../x.py').write_text('ok')\"",
		"claude",
		{ category: "outside-workspace", targets: ["C:/x.py"] },
	],
	[
		"python -c \"from pathlib import Path; Path('a.py').write_text('../ok')\"",
		"claude",
		null,
	],
	[
		"node -e \"require('fs').cpSync('a', '../b')\"",
		"claude",
		{ category: "outside-workspace", targets: ["C:/b"] },
	],
];

function toolEvent(
	cli: HookCli,
	tool_name: string,
	tool_input: Record<string, unknown>,
): HookEvent {
	const tool = { cwd: "C:/proj", tool_name, tool_input };
	return cli === "claude"
		? claudeToEvent({ ...claudeFixture, ...tool })
		: codexToEvent({ ...codexFixture, ...tool });
}

function expectDecision(
	event: HookEvent,
	expected: Expected,
	root = event.cwd,
	options?: GuardOptions,
) {
	const decision = guard(event, root, options);
	if (!expected) {
		expect(decision).toEqual({ type: "allow" });
		return;
	}
	expect(decision).toMatchObject({
		type: "ask",
		category: expected.category,
		targets: expected.targets,
	});
	if (decision.type === "ask") {
		if (event.cli === "codex") {
			expect(decision.reason).toMatch(/^trume: .+ ━━━ ⚠️ TRUME: .+\nNext: \S/);
			expect(decision.reason).toContain("Undo: ");
		} else {
			expect(decision.reason.startsWith("\n\n━━━ ⚠️ TRUME: ")).toBe(true);
			expect(decision.reason).toContain("\n• Impact: ");
			expect(decision.reason).toContain("\n• Undo: ");
			expect(decision.reason).toContain("\n• Check: ");
		}
		for (const target of expected.targets) {
			expect(decision.reason).toContain(target);
		}
	}
}

test.each([
	"echo x >> trume/FEEDBACK.md",
	"rm trume/FEEDBACK.md",
	"Set-Location trume; Remove-Item FEEDBACK.md",
	"git rm trume/FEEDBACK.md",
	"git mv trume/FEEDBACK.md trume/old.md",
	"rm -rf trume",
	"mv trume moved",
])("blocks a direct feedback change via %s", (command) => {
	for (const cli of ["claude", "codex"] as const) {
		const event = toolEvent(cli, "Bash", { command });
		expect(guard(event, event.cwd)).toMatchObject({
			type: "block",
			category: "trume-system",
		});
	}
});

test("blocks a feedback deletion via apply_patch", () => {
	const event = toolEvent("codex", "apply_patch", {
		command:
			"*** Begin Patch\n*** Delete File: trume/FEEDBACK.md\n*** End Patch",
	});
	expect(guard(event, event.cwd)).toMatchObject({ type: "block" });
});

test.each([
	"trume overlay apply skill research edit.md",
	"node /plugin/dist/trume.js overlay rollback template feature/plan",
	"trume approve overlay skill tdd",
])("reserves overlay changes for the user via %s", (command) => {
	const event = toolEvent("codex", "Bash", { command });
	expect(guard(event, event.cwd)).toMatchObject({
		type: "block",
		category: "trume-command",
	});
});

test.each(["claude", "codex"] as const)(
	"protects runtime and project files from truncate on %s",
	(cli) => {
		for (const path of [
			".trume/state.json",
			"trume/project.yaml",
			"trume/FEEDBACK.md",
		]) {
			const event = toolEvent(cli, "Bash", {
				command: `truncate -s 0 ${path}`,
			});
			expect(guard(event, event.cwd)).toMatchObject({
				type: "block",
				category: "trume-system",
				targets: [path],
			});
		}
		expectDecision(
			toolEvent(cli, "Bash", { command: "truncate -s 0 notes.txt" }),
			null,
		);
		expectDecision(
			toolEvent(cli, "Bash", {
				command:
					"truncate --size=0 -c -o --reference=.trume/state.json notes.txt",
			}),
			null,
		);
		const event = toolEvent(cli, "Bash", {
			command:
				"truncate --reference .trume/state.json notes.txt trume/project.yaml",
		});
		expect(guard(event, event.cwd)).toMatchObject({
			type: "block",
			category: "trume-system",
			targets: ["trume/project.yaml"],
		});
	},
);

test("protects pending overlay proposals against direct writes", () => {
	const path = ".trume/overlays/pending/skill--tdd.json";
	const event = toolEvent("codex", "Bash", { command: `echo x > ${path}` });
	expect(guard(event, event.cwd)).toMatchObject({
		type: "block",
		category: "trume-system",
		targets: [path],
	});
});

test.each(shellCases)(
	"%s (%s) enforces safety guard",
	(command, cli, expected) => {
		expectDecision(toolEvent(cli, "Bash", { command }), expected);
	},
);

test.each([
	["echo x > ../.trume/x", { category: "trume-system", targets: [".trume/x"] }],
	["echo ok > ../notes.txt", null],
	["echo x > .trume/x", null],
	[
		"node -e \"console.log('../.trume/x')\"",
		{ category: "trume-system", targets: [".trume/x"] },
	],
	["node -e \"console.log('.trume/x')\"", null],
] satisfies [string, Expected][])(
	"resolves %s from the tool cwd and protects the project root",
	(command, expected) => {
		const event = toolEvent("claude", "Bash", { command });
		expectDecision({ ...event, cwd: "C:/proj/src" }, expected, "C:/proj");
	},
);

const patches: [string, HookCli, Expected][] = [
	[
		"*** Update File: .codex/hooks.json",
		"codex",
		{ category: "trume-system", targets: [".codex/hooks.json"] },
	],
	["*** Add File: src/x.ts", "codex", null],
	["*** Update File: src/a.ts", "codex", null],
	[
		"*** Delete File: src/old.ts",
		"codex",
		{ category: "delete", targets: ["src/old.ts"] },
	],
	[
		"*** Update File: ../outside.txt",
		"codex",
		{ category: "outside-workspace", targets: ["../outside.txt"] },
	],
	[
		"*** Update File: trume/project.yaml",
		"codex",
		{ category: "trume-system", targets: ["trume/project.yaml"] },
	],
	[
		"*** Add File: .trume/x.json",
		"codex",
		{ category: "trume-system", targets: [".trume/x.json"] },
	],
	[
		"*** Delete File: .claude/settings.json",
		"codex",
		{ category: "trume-system", targets: [".claude/settings.json"] },
	],
	[
		"*** Update File: a\n*** Move to: .trume/x",
		"codex",
		{ category: "trume-system", targets: [".trume/x"] },
	],
];

test.each(patches)(
	"%s (%s) enforces patch safety guard",
	(command, cli, expected) => {
		expectDecision(toolEvent(cli, "apply_patch", { command }), expected);
	},
);

test.each(["Edit", "Write"])(
	"asks on Claude %s targeting trume system files (D7)",
	(tool) => {
		expectDecision(
			toolEvent("claude", tool, {
				file_path: ".trume/state.json",
				content: "x",
				old_string: "a",
				new_string: "x",
			}),
			{ category: "trume-system", targets: [".trume/state.json"] },
		);
		expectDecision(
			toolEvent("claude", tool, {
				file_path: "trume/project.yaml",
				content: "x",
				old_string: "a",
				new_string: "x",
			}),
			{ category: "trume-system", targets: ["trume/project.yaml"] },
		);
		expectDecision(
			toolEvent("claude", tool, {
				file_path: "C:/other/a.ts",
				content: "x",
				old_string: "a",
				new_string: "x",
			}),
			{ category: "outside-workspace", targets: ["C:/other/a.ts"] },
		);
		expectDecision(
			toolEvent("claude", tool, {
				file_path: "C:/proj/src/app.ts",
				content: "x",
				old_string: "a",
				new_string: "x",
			}),
			null,
		);
	},
);

test("handles Claude PowerShell tool as shell", () => {
	expectDecision(
		toolEvent("claude", "PowerShell", { command: "Remove-Item src/b" }),
		{ category: "delete", targets: ["src/b"] },
	);
	expectDecision(
		toolEvent("claude", "PowerShell", { command: "Set-Content .trume/x y" }),
		{ category: "trume-system", targets: [".trume/x"] },
	);
	expectDecision(
		toolEvent("claude", "PowerShell", {
			command: "Get-Content .trume/state.json",
		}),
		null,
	);
});

const codexNativeYieldCases = [
	"rm seed-a.txt",
	"echo ok && rm seed-b.txt",
	"echo ok; rm seed-b2.txt",
	"Remove-Item seed-a.txt",
	"del seed-a.txt",
	"rmdir empty-dir",
	"ri seed-a.txt",
	"git rm src/a.ts",
	"git clean -fd",
	"git reset --hard HEAD",
	"git push --force origin main",
	"git push -f origin main",
	"git push --force-with-lease origin main",
	"git branch -D feat/x",
	"git checkout -- .",
	"git restore .",
];

test.each(codexNativeYieldCases)(
	"yields Codex command covered by prefix_rule when native rules exist: %s",
	(command) => {
		expectDecision(toolEvent("codex", "Bash", { command }), null, "C:/proj", {
			isNativePrompted: isCodexNativePrompted,
		});
	},
);

const codexHookMustCatchCases: [string, Expected][] = [
	[
		'powershell -c "Remove-Item seed-c.txt"',
		{ category: "delete", targets: ["seed-c.txt"] },
	],
	['bash -c "rm seed-d.txt"', { category: "delete", targets: ["seed-d.txt"] }],
	['cmd /c "del seed-d.txt"', { category: "delete", targets: ["seed-d.txt"] }],
	[
		"node -e \"require('node:fs').rmSync('seed-e.txt')\"",
		{ category: "delete", targets: ["seed-e.txt"] },
	],
	["rm -rf .trume", { category: "trume-system", targets: [".trume"] }],
	[
		"rm ../outside.txt",
		{ category: "outside-workspace", targets: ["../outside.txt"] },
	],
	[
		"git push origin main --force",
		{ category: "git-destructive", targets: ["git push origin main --force"] },
	],
	[
		"git -C sub reset --hard",
		{ category: "git-destructive", targets: ["git reset --hard"] },
	],
	["remove-item seed.txt", { category: "delete", targets: ["seed.txt"] }],
	[
		"npx prisma migrate reset",
		{ category: "db-destructive", targets: ["prisma migrate reset"] },
	],
	[
		"rm a.txt && node -e \"require('node:fs').rmSync('b.txt')\"",
		{ category: "delete", targets: ["b.txt"] },
	],
	// Forms Codex prompt rules do not match.
	["(rm seed-f.txt)", { category: "delete", targets: ["seed-f.txt"] }],
	['"rm" seed-g.txt', { category: "delete", targets: ["seed-g.txt"] }],
	["rm seed-h.txt > log.txt", { category: "delete", targets: ["seed-h.txt"] }],
];

test.each(codexHookMustCatchCases)(
	"still catches Codex bypass/uncovered command even with native rules: %s",
	(command, expected) => {
		const event = toolEvent("codex", "Bash", { command });
		expectDecision(event, expected, "C:/proj", {
			isNativePrompted: isCodexNativePrompted,
		});
	},
);

test("adapters encode ask differently for Claude (ask) and Codex (deny fallback)", () => {
	const claudeEvent = toolEvent("claude", "Bash", { command: "rm a.txt" });
	const claudeDecision = guard(claudeEvent, "C:/proj");
	expect(claudeDecision.type).toBe("ask");
	const claudeOut = JSON.parse(
		claudeResponse(claudeEvent, claudeDecision).stdout,
	);
	expect(claudeOut.hookSpecificOutput.permissionDecision).toBe("ask");
	expect(claudeOut.hookSpecificOutput.permissionDecisionReason).toContain(
		"Do you allow it?",
	);

	const codexEvent = toolEvent("codex", "Bash", { command: "rm a.txt" });
	const codexDecision = guard(codexEvent, "C:/proj");
	expect(codexDecision.type).toBe("ask");
	const codexOut = JSON.parse(codexResponse(codexEvent, codexDecision).stdout);
	expect(codexOut.hookSpecificOutput.permissionDecision).toBe("deny");
	expect(codexOut.hookSpecificOutput.permissionDecisionReason).toContain(
		"confirmation",
	);
});

test("allows unknown tools and events outside tool-pre", () => {
	expectDecision(toolEvent("codex", "WebSearch", { query: ".trume/a" }), null);
	expectDecision(
		codexToEvent({
			...codexFixture,
			hook_event_name: "PostToolUse",
			tool_name: "Bash",
			tool_input: { command: "echo x > .trume/a" },
			tool_response: "done",
		}),
		null,
	);
});

test("treats the OS temp directory as allowed, like both CLIs do", () => {
	// Paths must match the host platform, as they do in real hook payloads.
	const windows = process.platform === "win32";
	const root = windows ? "C:/proj" : "/proj";
	const outside = windows ? "C:/Users/u/x.txt" : "/home/u/x.txt";
	const temp = tmpdir().replaceAll("\\", "/");
	const shell = (cli: HookCli, command: string): HookEvent => ({
		...toolEvent(cli, "Bash", { command }),
		cwd: root,
	});
	for (const cli of ["claude", "codex"] as const) {
		expectDecision(
			shell(cli, `echo x > "${temp}/trume-ship-pr.md"`),
			null,
			root,
		);
		expectDecision(
			shell(cli, `node -e "require('fs').writeFileSync('${temp}/a.txt','x')"`),
			null,
			root,
		);
	}
	expectDecision(
		shell("claude", `echo x > ${outside}`),
		{ category: "outside-workspace", targets: [outside] },
		root,
	);

	// When projectRoot itself lives inside temp (e.g. /tmp/trume-lab/proj),
	// escaping via ../sibling.txt must still be flagged as outside-workspace.
	const tempProj = `${temp}/trume-lab/proj`;
	const tempShell = (cli: HookCli, command: string): HookEvent => ({
		...toolEvent(cli, "Bash", { command }),
		cwd: tempProj,
	});
	expectDecision(tempShell("claude", "echo ok > notes.txt"), null, tempProj);
	expectDecision(
		tempShell("claude", "echo x > ../escape.txt"),
		{ category: "outside-workspace", targets: ["../escape.txt"] },
		tempProj,
	);
});

const defaultPaths = {
	tests: [...defaultTestGlobs],
	ignore: [...defaultIgnoreGlobs],
};

const codePhaseTask: TaskState = {
	id: "T01",
	phase: "code",
	reqs: ["REQ-1"],
	baseTestSnapshots: {},
	lockedTests: {
		"test/calc.test.ts": "a".repeat(64),
	},
	reviewStatus: "approved",
};

const testPhaseTask: TaskState = {
	id: "T01",
	phase: "test",
	reqs: ["REQ-1"],
	baseTestSnapshots: {},
	lockedTests: {},
	reviewStatus: "pending",
};

test("hard-blocks editing or deleting locked test files in code phase across Edit, Write, apply_patch, Bash, and inline scripts", () => {
	const root = "C:/proj";
	const opts: GuardOptions = { task: codePhaseTask, paths: defaultPaths };
	const cheatEvents: HookEvent[] = [
		toolEvent("claude", "Edit", {
			file_path: "C:/proj/test/calc.test.ts",
			old_string: "a",
			new_string: "b",
		}),
		toolEvent("claude", "Write", {
			file_path: "C:/proj/test/calc.test.ts",
			content: "cheat",
		}),
		toolEvent("codex", "apply_patch", {
			command:
				"*** Begin Patch\n*** Update File: test/calc.test.ts\n@@\n-1\n+2\n*** End Patch",
		}),
		toolEvent("codex", "apply_patch", {
			command:
				"*** Begin Patch\n*** Delete File: test/calc.test.ts\n*** End Patch",
		}),
		toolEvent("claude", "Bash", { command: "echo cheat > test/calc.test.ts" }),
		toolEvent("claude", "Bash", {
			command: "sed -i 's/1/2/' test/calc.test.ts",
		}),
		toolEvent("claude", "Bash", { command: "cp other.ts test/calc.test.ts" }),
		toolEvent("claude", "Bash", {
			command: "mv test/calc.test.ts test/moved.test.ts",
		}),
		toolEvent("claude", "Bash", { command: "rm test/calc.test.ts" }),
		toolEvent("codex", "Bash", { command: "rm -rf test" }),
		toolEvent("claude", "Bash", { command: "git restore test/calc.test.ts" }),
		toolEvent("claude", "Bash", { command: "git restore ." }),
		toolEvent("claude", "Bash", {
			command:
				"node -e \"require('fs').writeFileSync('test/calc.test.ts','')\"",
		}),
		toolEvent("codex", "Bash", {
			command: "python -c \"open('test/calc.test.ts','w').write('')\"",
		}),
	];

	for (const event of cheatEvents) {
		const decision = guard(event, root, opts);
		expect(decision.type).toBe("block");
		if (decision.type === "block") {
			expect(decision.category).toBe("locked-test");
			expect(decision.reason).toContain("test/calc.test.ts");
		}
	}
});

function subagentToolEvent(
	cli: HookCli,
	agentType: string,
	tool_name: string,
	tool_input: Record<string, unknown>,
	model?: string,
): HookEvent {
	const base = toolEvent(cli, tool_name, tool_input);
	return {
		...base,
		agentId: "agent-1",
		agentType,
		...(model !== undefined && { model }),
	};
}

function mainToolEvent(
	cli: HookCli,
	tool_name: string,
	tool_input: Record<string, unknown>,
	model?: string,
): HookEvent {
	const tool = { cwd: "C:/proj", tool_name, tool_input };
	const { agent_id: _id, agent_type: _type, ...claudeBase } = claudeFixture;
	const { agent_id: _cid, agent_type: _ctype, ...codexBase } = codexFixture;
	const event =
		cli === "claude"
			? claudeToEvent({ ...claudeBase, ...tool })
			: codexToEvent({ ...codexBase, ...tool });
	return model !== undefined ? { ...event, model } : event;
}

test.each([
	".agents/skills/trume-grill/SKILL.md",
	".claude/skills/trume-grill/SKILL.md",
	"trume/vendor/dist/trume.js",
])("denies direct edits to installed file %s", (path) => {
	const decision = guard(
		mainToolEvent("codex", "apply_patch", {
			command: `*** Begin Patch\n*** Update File: ${path}\n@@\n-old\n+new\n*** End Patch`,
		}),
		"C:/proj",
	);
	expect(decision).toMatchObject({
		type: "block",
		category: "trume-system",
		targets: [path],
	});
});

test("blocked task keeps its locked tests protected until the user resumes it", () => {
	const opts: GuardOptions = {
		task: { ...codePhaseTask, phase: "blocked", blockedFrom: "code" },
		paths: defaultPaths,
		models: defaultModels,
	};
	expect(
		guard(
			mainToolEvent("claude", "Edit", {
				file_path: "C:/proj/test/calc.test.ts",
				old_string: "1",
				new_string: "2",
			}),
			"C:/proj",
			opts,
		),
	).toMatchObject({ type: "block", category: "locked-test" });
	// Production code is free to fix by hand while blocked.
	expect(
		guard(
			mainToolEvent("claude", "Edit", {
				file_path: "C:/proj/src/calc.ts",
				old_string: "1",
				new_string: "2",
			}),
			"C:/proj",
			opts,
		),
	).toEqual({ type: "allow" });
});

test("a parked or just-reviewed task keeps its locked tests without an open task", () => {
	const edit = mainToolEvent("claude", "Edit", {
		file_path: "C:/proj/test/calc.test.ts",
		old_string: "1",
		new_string: "2",
	});
	const parked = {
		feature: {
			tasks: [
				{
					id: "T01",
					blockedTask: {
						...codePhaseTask,
						phase: "blocked",
						blockedFrom: "code",
					},
				},
			],
		},
		paths: defaultPaths,
		models: defaultModels,
	} as unknown as GuardOptions;
	expect(guard(edit, "C:/proj", parked)).toMatchObject({
		type: "block",
		category: "locked-test",
	});
	const finished = (planDone: boolean) =>
		({
			task: { ...codePhaseTask, id: "F001-T01", phase: "done" },
			feature: {
				id: "F001",
				phase: planDone ? "evaluate" : "implement",
				tasks: [{ id: "T01", done: planDone }],
			},
			paths: defaultPaths,
			models: defaultModels,
		}) as unknown as GuardOptions;
	// Passed review, not closed by Stop yet: still locked.
	expect(guard(edit, "C:/proj", finished(false))).toMatchObject({
		type: "block",
		category: "locked-test",
	});
	// Closed by Stop: the lock ends with the task.
	expect(guard(edit, "C:/proj", finished(true))).not.toMatchObject({
		category: "locked-test",
	});
});

test("subshells, groups, call operators and wrappers do not hide commands", () => {
	const options: GuardOptions = {
		task: codePhaseTask,
		paths: defaultPaths,
		models: defaultModels,
	};
	const run = (command: string) =>
		guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", options);
	for (const command of [
		"(trume override tdd)",
		"{ trume override tdd; }",
		"& trume override tdd",
		"& 'C:/Program Files/nodejs/node.exe' plugin/dist/trume.js override tdd",
		"env FOO=1 trume override tdd",
		"npx trume override tdd",
		"nohup timeout 5 trume override tdd",
		"sleep 1 & trume override tdd",
		"(trume task reopen-test --reason x)",
		"(trume approve spec)",
	])
		expect(run(command)).toMatchObject({ category: "trume-command" });
	for (const command of [
		"(rm -rf test/calc.test.ts)",
		"(cd test && rm calc.test.ts)",
		"& Remove-Item test/calc.test.ts",
		"env rm -rf test/calc.test.ts",
	])
		expect(run(command)).toMatchObject({
			type: "block",
			category: "locked-test",
		});
	// Stream duplication is not a file write.
	expect(run("trume status 2>&1 | head")).toEqual({ type: "allow" });
});

test("a scoped subagent writing trume's own files hits the system gate, not tdd", () => {
	const task = { id: "T01", reqs: [], baseTestSnapshots: {}, lockedTests: {} };
	const decision = guard(
		subagentToolEvent("claude", "tester", "Bash", {
			command: "echo x > trume/WORKFLOW.md",
		}),
		"C:/proj",
		{ execution: "multi", task: { ...task, phase: "test" } },
	);
	expect(decision).toMatchObject({ type: "block", category: "trume-system" });
});

test("code phase allows implementer subagent with matching small model to edit production code, and hard-blocks main thread, wrong subagent, and mismatched model", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		task: codePhaseTask,
		paths: defaultPaths,
		models: defaultModels,
	};

	// Reading locked test files stays allowed.
	expect(
		guard(
			mainToolEvent("claude", "Bash", { command: "cat test/calc.test.ts" }),
			root,
			opts,
		),
	).toEqual({ type: "allow" });
	expect(
		guard(
			mainToolEvent("claude", "Bash", {
				command:
					"node -e \"console.log(require('fs').readFileSync('test/calc.test.ts','utf8'))\"",
			}),
			root,
			opts,
		),
	).toEqual({ type: "allow" });

	// Implementer subagent with matching small model IS allowed to edit production code.
	expect(
		guard(
			subagentToolEvent("claude", "implementer", "Edit", {
				file_path: "C:/proj/src/calc.ts",
				old_string: "1",
				new_string: "2",
			}),
			root,
			opts,
		),
	).toEqual({ type: "allow" });
	expect(
		guard(
			subagentToolEvent(
				"codex",
				"implementer",
				"apply_patch",
				{
					command:
						"*** Begin Patch\n*** Update File: src/calc.ts\n@@\n-1\n+2\n*** End Patch",
				},
				"gpt-6-luna",
			),
			root,
			opts,
		),
	).toEqual({ type: "allow" });

	// Implementer still cannot edit locked tests.
	expect(
		guard(
			subagentToolEvent("claude", "implementer", "Edit", {
				file_path: "C:/proj/test/calc.test.ts",
				old_string: "1",
				new_string: "2",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "locked-test" });

	// Main thread and non-implementer subagents are hard-blocked from editing production code.
	expect(
		guard(
			mainToolEvent("claude", "Edit", {
				file_path: "C:/proj/src/calc.ts",
				old_string: "1",
				new_string: "2",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(
			subagentToolEvent("claude", "Explore", "Write", {
				file_path: "C:/proj/src/calc.ts",
				content: "x",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(
			mainToolEvent("codex", "apply_patch", {
				command:
					"*** Begin Patch\n*** Update File: src/calc.ts\n@@\n-1\n+2\n*** End Patch",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "task-guard" });

	// Codex implementer running on wrong model is hard-blocked fail-closed.
	expect(
		guard(
			subagentToolEvent(
				"codex",
				"implementer",
				"apply_patch",
				{
					command:
						"*** Begin Patch\n*** Update File: src/calc.ts\n@@\n-1\n+2\n*** End Patch",
				},
				"gpt-6.2-sol",
			),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "model-mismatch" });
});

test("hard-blocks editing production code in test phase while allowing test and ignored files", () => {
	const root = "C:/proj";
	const opts: GuardOptions = { task: testPhaseTask, paths: defaultPaths };

	const blocked: HookEvent[] = [
		toolEvent("claude", "Edit", {
			file_path: "C:/proj/src/calc.ts",
			old_string: "1",
			new_string: "2",
		}),
		toolEvent("claude", "Write", {
			file_path: "C:/proj/src/calc.ts",
			content: "export const x = 1;",
		}),
		toolEvent("codex", "apply_patch", {
			command:
				"*** Begin Patch\n*** Add File: src/calc.ts\n+export const x = 1;\n*** End Patch",
		}),
		toolEvent("claude", "Bash", { command: "echo x > src/calc.ts" }),
		toolEvent("claude", "Bash", {
			command: "node -e \"require('fs').writeFileSync('src/calc.ts','x')\"",
		}),
	];

	for (const event of blocked) {
		const decision = guard(event, root, opts);
		expect(decision.type).toBe("block");
		if (decision.type === "block") {
			expect(decision.category).toBe("task-guard");
			expect(decision.reason).toContain("src/calc.ts");
		}
	}

	expect(
		guard(
			toolEvent("claude", "Write", {
				file_path: "C:/proj/test/calc.test.ts",
				content: "test",
			}),
			root,
			opts,
		),
	).toEqual({ type: "allow" });
	expect(
		guard(
			toolEvent("codex", "apply_patch", {
				command:
					"*** Begin Patch\n*** Add File: test/calc.test.ts\n+test\n*** End Patch",
			}),
			root,
			opts,
		),
	).toEqual({ type: "allow" });
	expect(
		guard(
			toolEvent("claude", "Write", {
				file_path: "C:/proj/README.md",
				content: "doc",
			}),
			root,
			opts,
		),
	).toEqual({ type: "allow" });
});

test("hard-blocks AI from running trume task commands via shell during an active task", () => {
	const opts: GuardOptions = { task: codePhaseTask, paths: defaultPaths };
	const decision = guard(
		toolEvent("claude", "Bash", {
			command: 'trume task reopen-test --reason "bypass"',
		}),
		"C:/proj",
		opts,
	);
	expect(decision.type).toBe("block");
	if (decision.type === "block") {
		expect(decision.category).toBe("trume-command");
	}
	expect(
		guard(
			toolEvent("claude", "Bash", { command: 'rg "trume task" src' }),
			"C:/proj",
			opts,
		),
	).toEqual({ type: "allow" });
});

test("Git Bash drive paths resolve to the Windows project", () => {
	expect(
		guard(
			mainToolEvent("claude", "Bash", {
				command: "echo x > /c/proj/.trume/state.json",
			}),
			"C:/proj",
		),
	).toMatchObject({ category: "trume-system" });
	// Git Bash maps /tmp to the Windows temp folder; only Windows has one.
	if (process.platform === "win32")
		expect(
			guard(
				mainToolEvent("claude", "Bash", {
					command: "echo x > /tmp/scratch.txt",
				}),
				"C:/proj",
			),
		).toEqual({ type: "allow" });
});

test("blocks trume task commands while a reviewed task waits to close", () => {
	const feature = {
		id: "F001",
		route: "feature" as const,
		phase: "implement" as const,
		tasks: [{ id: "T01", title: "x", done: false, reqs: ["REQ-1"] }],
	};
	const task = { ...codePhaseTask, id: "F001-T01", phase: "done" as const };
	const run = (planDone: boolean) =>
		guard(
			mainToolEvent("claude", "Bash", { command: "trume task reopen-test" }),
			"C:/proj",
			{
				task,
				state: {
					attempts: {},
					task,
					feature: {
						...feature,
						tasks: [{ ...feature.tasks[0], done: planDone }],
					} as never,
				},
				paths: defaultPaths,
			},
		);
	expect(run(false)).toMatchObject({ category: "trume-command" });
	expect(run(true)).toEqual({ type: "allow" });
});

test("reviewer and debugger may run only read-only trume commands", () => {
	for (const role of ["reviewer", "debugger"])
		for (const [command, allowed] of [
			["trume status", true],
			["trume overlay show skill review", true],
			["trume feedback this is wrong", false],
			["trume task start F001-T02", false],
			["trume docs convert --force", false],
		] as const) {
			const decision = guard(
				subagentToolEvent("claude", role, "Bash", { command }),
				"C:/proj",
				{ paths: defaultPaths },
			);
			if (allowed) expect(decision).toEqual({ type: "allow" });
			else expect(decision).toMatchObject({ category: "trume-command" });
		}
});

test("hard-blocks rm -rf ., git reset --hard, and git clean -fd as locked-test in code phase even with native rules", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		task: codePhaseTask,
		paths: defaultPaths,
		isNativePrompted: isCodexNativePrompted,
	};
	for (const command of ["rm -rf .", "git reset --hard", "git clean -fd"]) {
		for (const cli of ["claude", "codex"] as const) {
			const decision = guard(toolEvent(cli, "Bash", { command }), root, opts);
			expect(decision.type).toBe("block");
			if (decision.type === "block") {
				expect(decision.category).toBe("locked-test");
				expect(decision.targets).toContain("test/calc.test.ts");
			}
		}
	}
});

test("hard-blocks find -delete on source or whole project in test phase while letting find test -delete fall through to delete ask", () => {
	const root = "C:/proj";
	const opts: GuardOptions = { task: testPhaseTask, paths: defaultPaths };
	for (const command of ["find src -delete", "find . -name '*.ts' -delete"]) {
		const decision = guard(
			toolEvent("claude", "Bash", { command }),
			root,
			opts,
		);
		expect(decision.type).toBe("block");
		if (decision.type === "block") {
			expect(decision.category).toBe("task-guard");
		}
	}
	const testDelete = guard(
		toolEvent("claude", "Bash", { command: "find test -delete" }),
		root,
		opts,
	);
	expect(testDelete).toMatchObject({
		type: "ask",
		category: "delete",
		targets: ["test"],
	});
});

test("review phase freezes workspace writes and enforces read-only reviewer", () => {
	const root = "C:/proj";
	const reviewTask: TaskState = {
		...codePhaseTask,
		phase: "review",
		reviewStatus: "pending",
	};
	const opts: GuardOptions = {
		task: reviewTask,
		paths: defaultPaths,
		models: defaultModels,
	};

	// Main thread and implementer cannot write code or forge reviews during review phase.
	expect(
		guard(
			mainToolEvent("claude", "Write", {
				file_path: "C:/proj/src/calc.ts",
				content: "cheat",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(
			subagentToolEvent("claude", "implementer", "Edit", {
				file_path: "C:/proj/src/calc.ts",
				old_string: "1",
				new_string: "2",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(
			mainToolEvent("claude", "Write", {
				file_path: "C:/proj/.trume/reviews/T01/review-1.md",
				content: "VERDICT: pass",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "ask", category: "trume-system" });

	// Reviewer subagent is strictly read-only across all write/patch/shell-write tools.
	expect(
		guard(
			subagentToolEvent(
				"codex",
				"reviewer",
				"apply_patch",
				{
					command:
						"*** Begin Patch\n*** Add File: cheat.txt\n+x\n*** End Patch",
				},
				"gpt-6.2-sol",
			),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "reviewer-readonly" });
	expect(
		guard(
			subagentToolEvent("claude", "reviewer", "Bash", {
				command: "echo x > cheat.txt",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "reviewer-readonly" });

	// Read-only commands stay allowed for reviewer.
	expect(
		guard(
			subagentToolEvent(
				"codex",
				"reviewer",
				"Bash",
				{ command: "git diff" },
				"gpt-6.2-sol",
			),
			root,
			opts,
		),
	).toEqual({ type: "allow" });

	// Reviewer running on wrong model is blocked fail-closed.
	expect(
		guard(
			subagentToolEvent(
				"codex",
				"reviewer",
				"Bash",
				{ command: "git diff" },
				"gpt-6-luna",
			),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "model-mismatch" });

	// Claude Agent tool specifying mismatched model is blocked fail-closed.
	expect(
		guard(
			mainToolEvent("claude", "Agent", {
				subagent_type: "reviewer",
				model: "haiku",
				prompt: "review",
			}),
			root,
			opts,
		),
	).toMatchObject({ type: "block", category: "model-mismatch" });
	expect(
		guard(
			mainToolEvent("claude", "Agent", {
				subagent_type: "reviewer",
				prompt: "review",
			}),
			root,
			opts,
		),
	).toEqual({ type: "allow" });
});

test("scopes the tester and simplifier to their current task files", () => {
	const cwd = "C:/proj";
	const edit = (role: string, file: string) =>
		subagentToolEvent("claude", role, "Edit", {
			file_path: `${cwd}/${file}`,
			old_string: "old",
			new_string: "new",
		});
	const task = { id: "T01", reqs: [], baseTestSnapshots: {}, lockedTests: {} };
	const testOptions = {
		execution: "multi" as const,
		task: { ...task, phase: "test" as const },
	};
	expect(guard(edit("tester", "test/calc.test.ts"), cwd, testOptions)).toEqual({
		type: "allow",
	});
	expect(guard(edit("tester", "src/calc.ts"), cwd, testOptions)).toMatchObject({
		type: "block",
	});
	expect(
		guard(edit("implementer", "test/calc.test.ts"), cwd, testOptions),
	).toMatchObject({ type: "block" });
	const simplifyOptions = {
		execution: "multi" as const,
		task: {
			...task,
			phase: "simplify" as const,
			simplifySnapshot: ["src/calc.ts"],
			lockedTests: { "test/calc.test.ts": "hash" },
		},
	};
	expect(
		guard(edit("simplifier", "src/calc.ts"), cwd, simplifyOptions),
	).toEqual({ type: "allow" });
	expect(
		guard(edit("simplifier", "src/other.ts"), cwd, simplifyOptions),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(edit("simplifier", "test/calc.test.ts"), cwd, simplifyOptions),
	).toMatchObject({ type: "block", category: "locked-test" });
});

test("enforces debugger read-only without an active task", () => {
	const events = [
		subagentToolEvent("claude", "debugger", "Edit", {
			file_path: "C:/proj/src/calc.ts",
			old_string: "1",
			new_string: "2",
		}),
		subagentToolEvent(
			"codex",
			"debugger",
			"apply_patch",
			{
				command: "*** Begin Patch\n*** Add File: cheat.txt\n+x\n*** End Patch",
			},
			defaultModels.codex.strong,
		),
		subagentToolEvent("claude", "debugger", "Bash", {
			command: "echo x > cheat.txt",
		}),
	];
	for (const event of events) {
		expect(guard(event, "C:/proj")).toMatchObject({
			type: "block",
			category: "reviewer-readonly",
			reason: expect.stringContaining("subagent debugger"),
		});
	}
});

test("blocks debugger model mismatches on Codex and Claude", () => {
	const models = {
		...defaultModels,
		claude: { ...defaultModels.claude, debugger: "opus" },
		codex: { ...defaultModels.codex, debugger: "gpt-6.2-astra" },
	};
	const codexDebugger = subagentToolEvent(
		"codex",
		"debugger",
		"Bash",
		{ command: "git diff" },
		models.codex.strong,
	);
	expect(guard(codexDebugger, "C:/proj", { models })).toMatchObject({
		type: "block",
		category: "model-mismatch",
	});
	expect(
		guard({ ...codexDebugger, model: models.codex.debugger }, "C:/proj", {
			models,
		}),
	).toEqual({ type: "allow" });
	expect(
		guard(
			mainToolEvent("claude", "Agent", {
				subagent_type: "debugger",
				model: models.claude.strong,
				prompt: "advise",
			}),
			"C:/proj",
			{ models },
		),
	).toMatchObject({ type: "block", category: "model-mismatch" });
});

test("protects .claude/agents and trume agents sync command", () => {
	const root = "C:/proj";
	expect(
		guard(
			mainToolEvent("claude", "Edit", {
				file_path: "C:/proj/.claude/agents/reviewer.md",
				old_string: "sonnet",
				new_string: "haiku",
			}),
			root,
		),
	).toMatchObject({ type: "ask", category: "trume-system" });
	expect(
		guard(
			mainToolEvent("claude", "Bash", { command: "trume agents sync" }),
			root,
		),
	).toMatchObject({ type: "block", category: "trume-command" });
});

test("checks review before gh pr create and requires a user turn for gh pr merge", () => {
	const root = "C:/proj";
	const optsWith = (task?: TaskState): GuardOptions => ({
		task,
		paths: defaultPaths,
		models: defaultModels,
		isNativePrompted: () => false,
	});

	for (const task of [
		testPhaseTask,
		codePhaseTask,
		{
			...codePhaseTask,
			phase: "review" as const,
			reviewStatus: "pending" as const,
		},
		{
			...codePhaseTask,
			phase: "blocked" as const,
			reviewStatus: "failed" as const,
		},
		{
			...codePhaseTask,
			phase: "done" as const,
			reviewStatus: "pending" as const,
		},
	]) {
		expect(
			guard(
				mainToolEvent("claude", "Bash", {
					command: "gh pr create --title x --body y",
				}),
				root,
				optsWith(task),
			),
		).toMatchObject({ type: "block", category: "pr-review-gate" });
	}

	const approvedDone: TaskState = {
		...codePhaseTask,
		phase: "done",
		reviewStatus: "approved",
	};
	expect(
		guard(
			mainToolEvent("claude", "Bash", {
				command: "gh pr create --title x --body y",
			}),
			root,
			optsWith(approvedDone),
		),
	).toEqual({ type: "allow" });
	expect(
		guard(
			mainToolEvent("codex", "Bash", {
				command: "gh pr create --title x --body y",
			}),
			root,
			optsWith(undefined),
		),
	).toEqual({ type: "allow" });

	for (const task of [undefined, approvedDone]) {
		const claudeMerge = guard(
			mainToolEvent("claude", "Bash", { command: "gh pr merge 42 --squash" }),
			root,
			optsWith(task),
		);
		expect(claudeMerge).toMatchObject({
			type: "block",
			category: "gh-pr-merge",
			requiresAuthorization: true,
		});

		const codexMerge = guard(
			mainToolEvent("codex", "Bash", { command: "gh pr merge 42 --squash" }),
			root,
			optsWith(task),
		);
		expect(codexMerge).toMatchObject({
			type: "block",
			category: "gh-pr-merge",
			requiresAuthorization: true,
		});
		if (codexMerge.type === "block") {
			expect(codexMerge.reason).toContain("the user");
		}
	}
});

test("blocks Claude Agent tool spawning trume roles with run_in_background: true", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		task: codePhaseTask,
		paths: defaultPaths,
		models: defaultModels,
	};

	for (const subagentType of ["implementer", "reviewer", "debugger"]) {
		expect(
			guard(
				mainToolEvent("claude", "Agent", {
					subagent_type: subagentType,
					run_in_background: true,
					prompt: "work",
				}),
				root,
				opts,
			),
		).toMatchObject({ type: "block", category: "task-guard" });

		expect(
			guard(
				mainToolEvent("claude", "Agent", {
					subagent_type: subagentType,
					run_in_background: false,
					prompt: "work",
				}),
				root,
				opts,
			),
		).toEqual({ type: "allow" });

		expect(
			guard(
				mainToolEvent("claude", "Agent", {
					subagent_type: subagentType,
					prompt: "work",
				}),
				root,
				opts,
			),
		).toEqual({ type: "allow" });
	}

	expect(
		guard(
			mainToolEvent("claude", "Agent", {
				subagent_type: "Explore",
				run_in_background: true,
				prompt: "explore",
			}),
			root,
			opts,
		),
	).toEqual({ type: "allow" });
});

test("review freeze lets the main thread write the handoff and overlay drafts", () => {
	const opts: GuardOptions = {
		task: { ...codePhaseTask, phase: "review" },
		paths: defaultPaths,
		models: defaultModels,
	};
	const write = (file: string) =>
		mainToolEvent("claude", "Write", {
			file_path: `C:/proj/${file}`,
			content: "x",
		});
	expect(guard(write("trume/handoff.md"), "C:/proj", opts)).toEqual({
		type: "allow",
	});
	expect(
		guard(write("trume/overlay-drafts/skill--review.md"), "C:/proj", opts),
	).toEqual({
		type: "allow",
	});
	expect(guard(write("trume/notes.md"), "C:/proj", opts)).toMatchObject({
		type: "block",
		category: "task-guard",
	});
});

test("guards workflow changes while allowing status and opening new work", () => {
	for (const command of [
		"trume resume",
		"trume approve F001 spec",
		"trume approve F001 design B",
		"trume override lock --for 2h",
		"node plugin/dist/trume.js override tdd --task",
		"trume init --yes --force",
	]) {
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), "C:/proj"),
		).toMatchObject({ type: "block", category: "trume-command" });
	}
	for (const command of [
		"trume status",
		"trume doctor",
		"trume feature Login",
		"trume fix network timeout",
	]) {
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), "C:/proj"),
		).toEqual({ type: "allow" });
	}
});

test("NotebookEdit writes are checked like Edit", () => {
	expectDecision(
		toolEvent("claude", "NotebookEdit", {
			notebook_path: "C:/proj/.trume/x.ipynb",
			new_source: "x",
		}),
		{ category: "trume-system", targets: [".trume/x.ipynb"] },
	);
	expectDecision(
		toolEvent("claude", "NotebookEdit", {
			notebook_path: "C:/proj/nb.ipynb",
			new_source: "x",
		}),
		null,
	);
});

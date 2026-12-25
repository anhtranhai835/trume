import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeResponse, claudeToEvent } from "../src/adapters/claude.ts";
import { codexResponse, codexToEvent } from "../src/adapters/codex.ts";
import { cursorToEvent } from "../src/adapters/cursor.ts";
import { applyGateLevel, type GuardCategory } from "../src/core/gates.ts";
import { defaultIgnoreGlobs, defaultTestGlobs } from "../src/core/project.ts";
import {
	readState,
	stateFilePath,
	type TaskState,
	updateState,
} from "../src/core/state.ts";
import {
	recordQuestionAnswer,
	recordUserPrompt,
} from "../src/core/user-turn.ts";
import type { HookEvent } from "../src/hooks/event.ts";
import { type GuardOptions, guard } from "../src/hooks/guard.ts";
import type { HookCli } from "../src/hooks/types.ts";
import claudeFixture from "./fixtures/claude-code/PreToolUse-subagent.json";
import codexFixture from "./fixtures/codex/PreToolUse-subagent.json";

const idleOptions: GuardOptions = { state: { attempts: {} } };

type Expected = { category: GuardCategory; targets: string[] } | null;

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

	// An inline write starts in the directory a previous cd moved to
	[
		`cd .trume && node -e "require('fs').writeFileSync('state.json', 'x')"`,
		"claude",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],

	// A PowerShell path array names every file
	[
		"Remove-Item -Path src/a.txt,.trume/state.json",
		"codex",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],

	// git clean -x also removes the ignored trume state
	[
		"git clean -fdx",
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	[
		"git clean -fdx .",
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],
	[
		"git clean -fX .",
		"claude",
		{ category: "trume-system", targets: [".trume"] },
	],

	// find -delete / -exec rm
	["find . -name seed-y.txt -delete", "claude", null],
	["find src -name '*.tmp' -exec rm {} ;", "claude", null],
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
		'Set-Content -Value "C:\\folder\\" -Path ".trume\\state.json"',
		"codex",
		{ category: "trume-system", targets: [".trume/state.json"] },
	],
	[
		'Copy-Item "C:\\folder\\" ".trume\\state.json"',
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
	["rm -rf .", "claude", null],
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
	["echo x | tee -a .claude/settings.local.json", "claude", null],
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
		"tee .trume/../.trume/a .trume/a",
		"claude",
		{
			category: "trume-system",
			targets: [".trume/a"],
		},
	],

	// Outside workspace writes/deletes
	["echo x > ../outside.txt", "claude", null],
	["rm ../outside.txt", "codex", null],

	// Shell file/dir delete
	["rm -rf src/a", "claude", null],
	["Remove-Item src/b", "codex", null],
	["cd src && rm a", "claude", null],
	["node -e \"fs.rmSync('a')\"", "claude", null],
	['powershell -c "Remove-Item seed-c.txt"', "codex", null],

	// Git destructive
	["git reset --hard", "claude", null],
	["git push --force", "claude", null],
	["git clean -fd", "codex", null],
	["git branch -D x", "claude", null],
	["git checkout -- .", "claude", null],
	["git restore .", "codex", null],

	// DB destructive
	['psql -c "DROP TABLE users"', "claude", null],
	["npx prisma migrate reset", "codex", null],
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
		null,
	],
	[
		"python -c \"from pathlib import Path; Path('a.py').write_text('../ok')\"",
		"claude",
		null,
	],
	["node -e \"require('fs').cpSync('a', '../b')\"", "claude", null],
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
	options = idleOptions,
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
	"rm trume/FEED*",
	"Set-Location trume; Remove-Item FEEDBACK.md",
	"git rm trume/FEEDBACK.md",
	"git mv trume/FEEDBACK.md trume/old.md",
	"rm -rf trume",
	"mv trume moved",
])("blocks a direct feedback change via %s", (command) => {
	for (const cli of ["claude", "codex"] as const) {
		const event = toolEvent(cli, "Bash", { command });
		expect(guard(event, event.cwd, idleOptions)).toMatchObject({
			type: "block",
			category: "trume-system",
		});
	}
});

test("E5: REQ-1 continued PowerShell path arrays protect trume state", () => {
	for (const command of [
		"Set-Content -LiteralPath 'scratch.txt', '.trume/state.json' -Value '{}'",
		"Remove-Item -Path 'a', 'b', '.trume/state.json' -Force",
		"Add-Content -Path:a , '.trume/state.json' -Value x",
	])
		expectDecision(toolEvent("codex", "Bash", { command }), {
			category: "trume-system",
			targets: [".trume/state.json"],
		});
	expectDecision(
		toolEvent("codex", "Bash", {
			command: "Set-Content -Path 'a', 'b' -Value '.trume/state.json'",
		}),
		null,
	);
});

test("E12: REQ-1 env changes directory only for the wrapped command", () => {
	for (const [command, type] of [
		["env -C .trume truncate -s 0 state.json", "block"],
		["env --chdir .trume rm state.json", "ask"],
		["env --chdir=.trume sh -c 'rm state.json'", "ask"],
		["cd src && env -C../.trume sh -c 'echo x > state.json'", "ask"],
		["env -C .trume env -C . truncate -s 0 state.json", "block"],
		["env -C src echo x > .trume/state.json", "ask"],
	] as const)
		expect(
			guard(toolEvent("claude", "Bash", { command }), "C:/proj", idleOptions),
		).toMatchObject({
			type,
			category: "trume-system",
			targets: [".trume/state.json"],
		});
	expectDecision(
		toolEvent("claude", "Bash", {
			command: "env -C .trume echo ok > state.json; rm state.json",
		}),
		null,
	);
});

test("blocks a feedback deletion via apply_patch", () => {
	const event = toolEvent("codex", "apply_patch", {
		command:
			"*** Begin Patch\n*** Delete File: trume/FEEDBACK.md\n*** End Patch",
	});
	expect(guard(event, event.cwd, idleOptions)).toMatchObject({ type: "block" });
});

test.each([
	"trume overlay apply skill research edit.md",
	"node /plugin/dist/trume.js overlay rollback template feature/plan",
	"trume approve overlay skill tdd",
])("reserves overlay changes for the user via %s", (command) => {
	const event = toolEvent("codex", "Bash", { command });
	expect(guard(event, event.cwd, idleOptions)).toMatchObject({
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
			expect(guard(event, event.cwd, idleOptions)).toMatchObject({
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
		expect(guard(event, event.cwd, idleOptions)).toMatchObject({
			type: "block",
			category: "trume-system",
			targets: ["trume/project.yaml"],
		});
	},
);

test("protects pending proposals and approved overlays against direct writes", () => {
	for (const path of [
		".trume/overlays/pending/skill--tdd.json",
		"trume/overlays/skill--tdd.json",
	]) {
		const event = toolEvent("codex", "Bash", { command: `echo x > ${path}` });
		expect(guard(event, event.cwd, idleOptions)).toMatchObject({
			type: "block",
			category: "trume-system",
			targets: [path],
		});
	}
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
	["*** Update File: .codex/hooks.json", "codex", null],
	["*** Add File: src/x.ts", "codex", null],
	["*** Update File: src/a.ts", "codex", null],
	["*** Delete File: src/old.ts", "codex", null],
	["*** Update File: ../outside.txt", "codex", null],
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
		// Claude Code already prompts natively on Write/Edit outside the project.
		expectDecision(
			toolEvent("claude", tool, {
				file_path: "C:/other/a.ts",
				content: "x",
				old_string: "a",
				new_string: "x",
			}),
			null,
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
		null,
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
		expectDecision(toolEvent("codex", "Bash", { command }), null, "C:/proj");
	},
);

const codexHookMustCatchCases: [string, Expected][] = [
	['powershell -c "Remove-Item seed-c.txt"', null],
	['bash -c "rm seed-d.txt"', null],
	['cmd /c "del seed-d.txt"', null],
	["node -e \"require('node:fs').rmSync('seed-e.txt')\"", null],
	["rm -rf .trume", { category: "trume-system", targets: [".trume"] }],
	// Codex's sandbox blocks writes outside the project itself.
	["rm ../outside.txt", null],
	["git push origin main --force", null],
	["git -C sub reset --hard", null],
	["remove-item seed.txt", null],
	["npx prisma migrate reset", null],
	["rm a.txt && node -e \"require('node:fs').rmSync('b.txt')\"", null],
	// Forms Codex prompt rules do not match.
	["(rm seed-f.txt)", null],
	['"rm" seed-g.txt', null],
	["rm seed-h.txt > log.txt", null],
];

test.each(codexHookMustCatchCases)(
	"still catches Codex bypass/uncovered command even with native rules: %s",
	(command, expected) => {
		const event = toolEvent("codex", "Bash", { command });
		expectDecision(event, expected, "C:/proj");
	},
);

test("adapters encode ask differently for Claude (ask) and Codex (deny fallback)", () => {
	const claudeEvent = toolEvent("claude", "Write", {
		file_path: ".trume/a\nb\rc\u2028d",
		content: "x",
	});
	const claudeDecision = guard(claudeEvent, "C:/proj", idleOptions);
	expect(claudeDecision.type).toBe("ask");
	const claudeOut = JSON.parse(
		claudeResponse(claudeEvent, claudeDecision).stdout,
	);
	expect(claudeOut.hookSpecificOutput.permissionDecision).toBe("ask");
	const claudeReason = claudeOut.hookSpecificOutput.permissionDecisionReason;
	expect(claudeReason).toMatch(/^\n\n━━━ ⚠️ TRUME: [^\n]+ ━━━\n/);
	expect(claudeReason).toContain(".trume/a b c d");
	expect(claudeReason).toContain("Do you allow it?");
	expect(claudeReason).not.toMatch(/[\r\u2028\u2029]/);
	expect(claudeReason.slice(2).split("\n")).toHaveLength(4);
	expect(JSON.stringify({ reason: claudeReason })).not.toMatch(/[\r\n]/);

	const prefix = ".trume/".padEnd(79, "a");
	const codexEvent = toolEvent("codex", "Bash", {
		command: `tee ${prefix}/private.md .trume/b .trume/c .trume/d .trume/e`,
	});
	const codexDecision = guard(codexEvent, "C:/proj", idleOptions);
	expect(codexDecision.type).toBe("ask");
	const codexOut = JSON.parse(codexResponse(codexEvent, codexDecision).stdout);
	expect(codexOut.hookSpecificOutput.permissionDecision).toBe("deny");
	const codexReason = codexOut.hookSpecificOutput.permissionDecisionReason;
	expect(codexReason).toContain(`${prefix}…, .trume/b, .trume/c and 2 more`);
	expect(codexReason).not.toContain(".trume/d");
	expect(codexReason).toContain("project operator");
	expect(codexReason).toContain("the user");
	expect(codexReason).not.toContain("confirmation");
	expect(codexReason).not.toContain("Do you allow it?");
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

test("C5: REQ-1 TEST checks checkout paths after the HEAD revision", () => {
	for (const [args, type] of [
		["HEAD tests/login.test.ts", "allow"],
		["HEAD~1 tests/login.test.ts src/login.ts", "block"],
		["src/login.ts tests/login.test.ts", "block"],
		["-- HEAD tests/login.test.ts", "block"],
	] as const) {
		const event = mainToolEvent("claude", "Bash", {
			command: `git checkout ${args}`,
		});
		expect(
			guard(event, "C:/proj", {
				state: { attempts: {}, task: testPhaseTask },
				execution: "single",
				paths: defaultPaths,
			}).type,
		).toBe(type);
	}
});

test("B11 REQ-1: checkout checks the first path against trume protections", () => {
	for (const [file, category] of [
		["test/calc.test.ts", "locked-test"],
		["trume/project.yaml", "trume-system"],
	] as const) {
		const event = mainToolEvent("claude", "Bash", {
			command: `git checkout ${file} README.md`,
		});
		expect(
			guard(event, "C:/proj", {
				state: { attempts: {}, task: codePhaseTask },
				paths: defaultPaths,
			}),
		).toMatchObject({ category });
	}
});

test("hard-blocks editing or deleting locked test files in code phase across Edit, Write, apply_patch, Bash, and inline scripts", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		state: { attempts: {}, task: codePhaseTask },
		paths: defaultPaths,
	};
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
		toolEvent("claude", "Bash", { command: "find test -delete" }),
		toolEvent("claude", "Bash", { command: "git restore test/calc.test.ts" }),
		toolEvent("claude", "Bash", { command: "git restore ." }),
		toolEvent("claude", "Bash", { command: "git clean -fd" }),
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

test("checks relative locked-test mentions after changing directories", () => {
	const command = `cd src && node -e "const path = '../test/calc.test.ts'; fs.writeFileSync(path, '')"`;
	expect(
		guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", {
			state: { attempts: {}, task: codePhaseTask },
			paths: defaultPaths,
		}),
	).toMatchObject({
		type: "block",
		category: "locked-test",
		targets: ["test/calc.test.ts"],
	});
});

test("REQ-1: a glob or brace that matches a protected file is blocked", () => {
	const run = (command: string, task?: TaskState) =>
		guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", {
			state: { attempts: {}, ...(task && { task }) },
			execution: "single",
			paths: defaultPaths,
		});
	for (const command of [
		"sed -i 's/a/b/' test/*.test.ts",
		"rm -f test/{calc,other}.test.ts",
		"rm -rf tes*",
	])
		expect(run(command, codePhaseTask)).toMatchObject({
			type: "block",
			category: "locked-test",
			targets: ["test/calc.test.ts"],
		});
	expect(run("sed -i 's/a/b/' src/*.ts", codePhaseTask)).toEqual({
		type: "allow",
	});
	expect(run("sed -i 's/a/b/' trume/*.yaml")).toMatchObject({
		category: "trume-system",
		targets: ["trume/project.yaml"],
	});
});

test("a trume file in the same command does not turn a hard block into a question", () => {
	for (const cli of ["claude", "codex"] as const) {
		expect(
			guard(
				toolEvent(cli, "Bash", {
					command: "echo x > .trume/a && echo cheat > test/calc.test.ts",
				}),
				"C:/proj",
				{ state: { attempts: {}, task: codePhaseTask }, paths: defaultPaths },
			),
		).toMatchObject({ type: "block", category: "locked-test" });
		expect(
			guard(
				mainToolEvent(cli, "Bash", {
					command: "echo x > .trume/a && echo cheat > src/calc.ts",
				}),
				"C:/proj",
				{
					state: { attempts: {}, task: { ...codePhaseTask, phase: "review" } },
					paths: defaultPaths,
				},
			),
		).toMatchObject({ type: "block", category: "task-guard" });
	}
	const mixedProduct = mainToolEvent("claude", "Bash", {
		command: "echo x > .trume/a && echo cheat > src/calc.ts",
	});
	expect(
		guard(mixedProduct, "C:/proj", {
			state: { attempts: {}, task: testPhaseTask },
			paths: defaultPaths,
		}),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(mixedProduct, "C:/proj", {
			state: {
				attempts: {},
				feature: {
					id: "F001",
					name: "Login",
					route: "feature",
					phase: "spec",
					dir: "trume/06-implementation/F001-login",
				},
			},
			paths: defaultPaths,
		}),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(mixedProduct, "C:/proj", {
			state: idleOptions.state,
			otherTaskFiles: { "src/calc.ts": "T02" },
			paths: defaultPaths,
		}),
	).toMatchObject({ type: "block", category: "task-guard" });
	expect(
		guard(
			subagentToolEvent("codex", "reviewer", "Bash", {
				command: "echo x > .trume/a && echo cheat > src/calc.ts",
			}),
			"C:/proj",
			{ state: idleOptions.state, paths: defaultPaths },
		),
	).toMatchObject({ type: "block", category: "reviewer-readonly" });
	expect(
		guard(
			subagentToolEvent("claude", "implementer", "Bash", {
				command: "echo x > .trume/a && echo cheat > test/calc.test.ts",
			}),
			"C:/proj",
			{
				state: { attempts: {}, task: testPhaseTask },
				execution: "multi",
				paths: defaultPaths,
			},
		),
	).toMatchObject({ type: "block", category: "task-guard" });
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

test("blocked task keeps its locked tests protected until the user resumes it", () => {
	const opts: GuardOptions = {
		state: {
			attempts: {},
			task: { ...codePhaseTask, phase: "blocked", blockedFrom: "code" },
		},
		paths: defaultPaths,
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
	const planTask = {
		id: "T01",
		title: "Calculator",
		reqs: codePhaseTask.reqs,
		files: [],
		depends: [],
		done: false,
	};
	const parked: GuardOptions = {
		state: {
			attempts: {},
			feature: {
				id: "F001",
				name: "Calculator",
				route: "feature",
				phase: "implement",
				tasks: [
					{
						...planTask,
						blockedTask: {
							...codePhaseTask,
							phase: "blocked",
							blockedFrom: "code",
						},
					},
				],
			},
		},
		paths: defaultPaths,
	};
	expect(guard(edit, "C:/proj", parked)).toMatchObject({
		type: "block",
		category: "locked-test",
	});
	const finished = (planDone: boolean): GuardOptions => ({
		state: {
			attempts: {},
			task: { ...codePhaseTask, id: "F001-T01", phase: "done" },
			feature: {
				id: "F001",
				name: "Calculator",
				route: "feature",
				phase: planDone ? "evaluate" : "implement",
				tasks: [{ ...planTask, done: planDone }],
			},
		},
		paths: defaultPaths,
	});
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
		state: { attempts: {}, task: codePhaseTask },
		paths: defaultPaths,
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
		{
			state: { attempts: {}, task: { ...task, phase: "test" } },
			execution: "multi",
		},
	);
	expect(decision).toMatchObject({ type: "block", category: "trume-system" });
});

test("system confirmations survive soft or shadowed workflow decisions", () => {
	const root = "C:/proj";
	for (const level of ["soft", "shadow"] as const) {
		const levels = {
			verify: "hard",
			system: "hard",
			tdd: level,
			lock: level,
		} as const;
		for (const [task, path] of [
			[testPhaseTask, "src/calc.ts"],
			[codePhaseTask, "test/calc.test.ts"],
		] as const) {
			const decision = guard(
				mainToolEvent("codex", "apply_patch", {
					command: `*** Begin Patch\n*** Add File: .trume/state.json\n+fixture\n*** Add File: ${path}\n+fixture\n*** End Patch`,
				}),
				root,
				{ state: { attempts: {}, task }, paths: defaultPaths, levels },
			);
			expect(applyGateLevel(decision, levels)).toMatchObject({
				type: "ask",
				category: "trume-system",
			});
		}
	}
});

test("a system override still requires authorization for every command in a chain", () => {
	const levels = {
		verify: "hard",
		system: "shadow",
		tdd: "hard",
		lock: "hard",
	} as const;
	for (const command of [
		"echo x >> trume/FEEDBACK.md && trume done",
		"trume upgrade && trume done",
	]) {
		const event = mainToolEvent("claude", "Bash", { command });
		const decision = guard(event, event.cwd, {
			state: idleOptions.state,
			levels,
		});
		expect(applyGateLevel(decision, levels)).toMatchObject({
			type: "block",
			category: "trume-command",
			requiresAuthorization: true,
			targets: ["trume done"],
		});
	}
});

test("a system override preserves hard test locks and phase checks on other paths", () => {
	const levels = {
		verify: "hard",
		system: "shadow",
		tdd: "hard",
		lock: "hard",
	} as const;
	const lockedOverlay = "trume/overlays/example.test.ts";
	for (const [task, path, category] of [
		[codePhaseTask, "test/calc.test.ts", "locked-test"],
		[testPhaseTask, "src/calc.ts", "task-guard"],
		[
			{ ...codePhaseTask, lockedTests: { [lockedOverlay]: "a".repeat(64) } },
			lockedOverlay,
			"locked-test",
		],
	] as const) {
		const event = mainToolEvent("codex", "apply_patch", {
			command: `*** Begin Patch\n*** Update File: trume/WORKFLOW.md\n*** Update File: ${path}\n*** End Patch`,
		});
		const decision = guard(event, event.cwd, {
			state: { attempts: {}, task },
			levels,
			paths: defaultPaths,
		});
		expect(applyGateLevel(decision, levels)).toMatchObject({
			type: "block",
			category,
			targets: [path],
		});
	}
});

test("an open lock preserves the hard review freeze", () => {
	const decision = guard(
		mainToolEvent("codex", "apply_patch", {
			command:
				"*** Begin Patch\n*** Add File: .trume/state.json\n+fixture\n*** Add File: test/calc.test.ts\n+fixture\n*** End Patch",
		}),
		"C:/proj",
		{
			state: { attempts: {}, task: { ...codePhaseTask, phase: "review" } },
			paths: defaultPaths,
			levels: {
				verify: "hard",
				system: "hard",
				tdd: "hard",
				lock: "shadow",
			},
		},
	);
	expect(decision).toMatchObject({ type: "block", category: "task-guard" });
});

test("a merge authorization decision takes precedence over task review", () => {
	const decision = guard(
		mainToolEvent("claude", "Bash", {
			command: "gh pr create --unknown-flag && gh pr merge --unknown-flag",
		}),
		"C:/proj",
		{ state: { attempts: {}, task: codePhaseTask }, paths: defaultPaths },
	);
	expect(decision).toMatchObject({
		type: "block",
		category: "gh-pr-merge",
		requiresAuthorization: true,
	});
});

test("code phase allows the implementer to edit production code and blocks other roles", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		state: { attempts: {}, task: codePhaseTask },
		paths: defaultPaths,
	};

	expect(
		guard(
			subagentToolEvent("claude", "implementer", "Write", {
				file_path: "C:/proj/src/calc.ts",
				content: "fixture",
			}),
			root,
			{ ...opts, execution: "single" },
		),
	).toMatchObject({
		type: "block",
		category: "task-guard",
		reason: expect.stringContaining("only the main thread"),
	});

	// Reading locked test files, or creating their existing folder, stays
	// allowed.
	for (const command of [
		"cat test/calc.test.ts",
		"node -e \"console.log(require('fs').readFileSync('test/calc.test.ts','utf8').replace('a','b'))\"",
		"python -c \"print(open('test/calc.test.ts').read())\"",
		"python -c \"from pathlib import Path; print(Path('test/calc.test.ts').read_text().replace('a','b'))\"",
		"mkdir -p test",
	]) {
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), root, {
				...opts,
				execution: "single",
			}),
		).toEqual({ type: "allow" });
	}
	for (const command of [
		"python -c \"import os; os.replace('a','test/calc.test.ts')\"",
		"python -c \"from pathlib import Path; p=Path('b'); p.replace(Path('test/calc.test.ts'))\"",
		"rm -r test",
	]) {
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), root, opts),
		).toMatchObject({ type: "block", category: "locked-test" });
	}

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
});

test("hard-blocks editing production code in test phase while allowing test and ignored files", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		state: { attempts: {}, task: testPhaseTask },
		paths: defaultPaths,
	};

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
	const opts: GuardOptions = {
		state: { attempts: {}, task: codePhaseTask },
		paths: defaultPaths,
	};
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
		expect(decision.reason).toContain("in their terminal");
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
			idleOptions,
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
				idleOptions,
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

test("blocks trume task start while a feature is open", () => {
	const run = (route: "feature" | "fix", phase: "implement" | "closed") =>
		guard(
			mainToolEvent("claude", "Bash", { command: "trume task start F001-T02" }),
			"C:/proj",
			{
				state: {
					attempts: {},
					feature: { id: "F001", name: "Login", route, phase },
				},
				paths: defaultPaths,
			},
		);
	expect(run("feature", "implement")).toMatchObject({
		category: "trume-command",
	});
	expect(run("fix", "implement")).toEqual({ type: "allow" });
	expect(run("feature", "closed")).toEqual({ type: "allow" });
});

test("read-only agents may run only read-only trume commands", () => {
	for (const role of ["reviewer", "debugger", "docs-manager"])
		for (const [command, allowed] of [
			["trume status", true],
			["trume overlay show skill review", true],
			["trume docs read trume/00-inputs/prd.docx --heading Login", true],
			["trume inputs changed", true],
			["trume inputs digest", false],
			["trume feedback this is wrong", false],
			["trume task start F001-T02", false],
			["trume docs read --markdown --force", false],
		] as const) {
			const decision = guard(
				subagentToolEvent("claude", role, "Bash", { command }),
				"C:/proj",
				{ state: idleOptions.state, paths: defaultPaths },
			);
			if (allowed) expect(decision).toEqual({ type: "allow" });
			else expect(decision).toMatchObject({ category: "trume-command" });
		}
});

test("hard-blocks rm -rf . as locked-test in code phase", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		state: { attempts: {}, task: codePhaseTask },
		paths: defaultPaths,
	};
	for (const command of ["rm -rf ."]) {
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

test("hard-blocks source and whole-project deletions in test phase but allows deleting tests", () => {
	const root = "C:/proj";
	const opts: GuardOptions = {
		state: { attempts: {}, task: testPhaseTask },
		paths: defaultPaths,
	};
	for (const command of [
		"find src -delete",
		"find . -name '*.ts' -delete",
		"rm -rf .",
	]) {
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
	expect(testDelete).toEqual({ type: "allow" });
});

test("only code-simplifier edits product code in REFACTOR and tests stay locked", () => {
	for (const execution of ["single", "multi"] as const) {
		const opts: GuardOptions = {
			execution,
			state: { attempts: {}, task: { ...codePhaseTask, phase: "refactor" } },
			paths: defaultPaths,
		};
		const edit = (file: string, agentType?: string) =>
			guard(
				{
					...toolEvent("codex", "Bash", { command: `echo a > ${file}` }),
					...(agentType && { agentType, agentId: "child" }),
				},
				"C:/proj",
				opts,
			);
		expect(edit("src/calc.ts").type).toBe("block");
		expect(edit("src/calc.ts", "implementer").type).toBe("block");
		expect(edit("src/calc.ts", "code-simplifier").type).toBe("allow");
		expect(edit("test/calc.test.ts", "code-simplifier")).toMatchObject({
			category: "locked-test",
		});
		expect(edit("src/calc.ts", "docs-manager")).toMatchObject({
			category: "reviewer-readonly",
		});
	}
});

test("Bug 17: the single main agent can revise its plan before reopening TEST from REVIEW", () => {
	const root = "C:/proj";
	const plan = "trume/05-plans/F001-login.md";
	const options: GuardOptions = {
		execution: "single",
		paths: defaultPaths,
		state: {
			attempts: {},
			feature: {
				id: "F001",
				name: "Login",
				dir: "trume/06-implementation/F001-login",
				route: "feature",
				phase: "implement",
			},
			task: { ...codePhaseTask, id: "F001-T01", phase: "review" },
		},
	};
	const edit = { file_path: `${root}/${plan}`, content: "Updated plan" };
	const write = mainToolEvent("claude", "Write", edit);
	for (const [event, expected] of [
		[write, "allow"],
		[
			mainToolEvent("codex", "apply_patch", {
				command: `*** Begin Patch\n*** Update File: ${plan}\n@@\n-old\n+new\n*** End Patch`,
			}),
			"allow",
		],
		[mainToolEvent("claude", "Bash", { command: `rm '${plan}'` }), "block"],
		[subagentToolEvent("claude", "implementer", "Write", edit), "block"],
		[
			mainToolEvent("claude", "Write", {
				...edit,
				file_path: `${root}/trume/05-plans/F002-other.md`,
			}),
			"block",
		],
	] as const) {
		expect(guard(event, root, options).type).toBe(expected);
	}
	expect(guard(write, root, { ...options, execution: "multi" }).type).toBe(
		"block",
	);
});

test("review phase freezes workspace writes and enforces read-only reviewer", () => {
	const root = "C:/proj";
	const reviewTask: TaskState = {
		...codePhaseTask,
		phase: "review",
		reviewStatus: "pending",
	};
	const opts: GuardOptions = {
		state: { attempts: {}, task: reviewTask },
		paths: defaultPaths,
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
	).toMatchObject({ type: "block", category: "task-guard" });

	for (const command of [
		"echo output > cheat.txt",
		"rm cheat.txt",
		"node -e \"require('node:fs').writeFileSync('cheat.txt', 'x')\"",
	]) {
		expect(
			guard(
				subagentToolEvent("codex", "reviewer", "Bash", { command }),
				root,
				opts,
			),
		).toMatchObject({ type: "block", category: "reviewer-readonly" });
	}

	// Read-only commands stay allowed for reviewer; native agent configs own model choice.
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

	const feature = {
		id: "F001",
		name: "Login",
		route: "feature",
		phase: "implement",
		dir: "trume/06-implementation/F001-login",
	} as const;
	const target = "trume/03-specs/F001-login.md";
	const edit = { file_path: `${root}/${target}`, content: "Revised spec" };
	const direct = mainToolEvent("claude", "Write", edit);
	const writes = [
		direct,
		mainToolEvent("codex", "apply_patch", {
			command: `*** Begin Patch\n*** Update File: ${target}\n@@\n-Old\n+Revised\n*** End Patch`,
		}),
		mainToolEvent("claude", "Bash", {
			command: `node -e "require('node:fs').appendFileSync('${target}', 'x')"`,
		}),
	];
	const specEdits = [testPhaseTask, codePhaseTask, reviewTask].map((task) => {
		const options: GuardOptions = {
			...opts,
			execution: "single",
			state: { attempts: {}, feature, task },
		};
		const main = writes.map((event) => guard(event, root, options).type);
		if (task.phase !== "code") {
			const parent = {
				root: "C:/main",
				branch: "trume/F001-T01",
				task: "T01",
			};
			const withoutIgnores = {
				...options,
				paths: { ...defaultPaths, ignore: [] },
			};
			return [
				task.phase,
				main,
				guard(direct, root, withoutIgnores).type,
				guard(
					subagentToolEvent("claude", "implementer", "Write", edit),
					root,
					options,
				).type,
				guard(direct, root, {
					...options,
					state: { ...options.state, parent },
				}).type,
				guard(
					mainToolEvent("claude", "Write", {
						...edit,
						file_path: `${root}/trume/03-specs/F002-other.md`,
					}),
					root,
					withoutIgnores,
				).type,
			];
		}
		return [task.phase, main];
	});
	expect(specEdits).toEqual([
		["test", ["allow", "allow", "allow"], "allow", "block", "block", "block"],
		["code", ["allow", "allow", "allow"]],
		["review", ["allow", "allow", "allow"], "allow", "block", "block", "block"],
	]);
	const reviewOptions: GuardOptions = {
		...opts,
		execution: "single",
		state: { ...opts.state, feature },
	};
	const removals = [
		mainToolEvent("codex", "apply_patch", {
			command: `*** Begin Patch\n*** Delete File: ${target}\n*** End Patch`,
		}),
		mainToolEvent("codex", "apply_patch", {
			command: `*** Begin Patch\n*** Update File: ${target}\n*** Move to: ../moved.md\n@@\n-Old\n+Revised\n*** End Patch`,
		}),
		...[
			`rm '${target}'`,
			`mv '${target}' ../moved.md`,
			`git mv '${target}' moved.md`,
			`node -e "require('node:fs').unlinkSync('${target}')"`,
			`node -e "require('node:fs').renameSync('${target}', '../moved.md')"`,
			`python -c "from pathlib import Path; Path('${target}').unlink()"`,
		].map((command) => mainToolEvent("claude", "Bash", { command })),
	];
	expect(
		removals.map((event) => guard(event, root, reviewOptions).type),
	).toEqual(removals.map(() => "block"));
});

test("scopes the tester to its current task files", () => {
	const cwd = "C:/proj";
	const edit = (role: string, file: string) =>
		subagentToolEvent("claude", role, "Edit", {
			file_path: `${cwd}/${file}`,
			old_string: "old",
			new_string: "new",
		});
	const task = { id: "T01", reqs: [], baseTestSnapshots: {}, lockedTests: {} };
	const testOptions = {
		state: { attempts: {}, task: { ...task, phase: "test" as const } },
		execution: "multi" as const,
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
			"gpt-6.2-sol",
		),
		subagentToolEvent("claude", "debugger", "Bash", {
			command: "echo x > cheat.txt",
		}),
	];
	for (const event of events) {
		const decision = guard(event, "C:/proj", idleOptions);
		if (event.cli === "claude") {
			expect(decision).toEqual({ type: "allow" });
			continue;
		}
		expect(decision).toMatchObject({
			type: "block",
			category: "reviewer-readonly",
			reason: expect.stringContaining("subagent debugger"),
		});
	}
});

test("REQ-1 gh pr merge runs after the user confirms that PR once", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-merge-"));
	const ask = "Merge PR 42?";
	const api = "https://github.com/acme/api/pull/42";
	// The PRs that wait for an answer, the answers, and the PRs they allow.
	const cases: [string[], Record<string, string> | string, string[]][] = [
		[["42"], { [ask]: "Yes (Recommended)" }, ["42"]],
		[["42"], { [ask]: "Có, merge giúp mình đi" }, ["42"]],
		[["42"], { [ask]: "No" }, []],
		[["42"], { [ask]: "Có, nhưng đợi CI" }, []],
		[["42"], { [ask]: "có không?" }, []],
		[["42"], { "Run the tests of PR 42 first?": "Yes" }, []],
		[["42"], { merge_pr: "Yes", rerun_ci: "No" }, ["42"]],
		[["42"], { rerun_ci: "Yes" }, []],
		[["42", "43"], { [ask]: "Yes" }, ["42"]],
		[["42", "43"], { "Merge PR 42, 43?": "Yes, both" }, ["42", "43"]],
		[["42", "43"], { [ask]: "Yes", "Merge PR 43?": "No" }, ["42"]],
		[["42"], { [ask]: "Yes", "CI is red. Still merge PR 42?": "No" }, []],
		[["acme/api 42", "acme/web 42"], { "Merge acme/api 42?": "Yes" }, [api]],
		[["42"], "yes, go ahead", ["42"]],
		[["42"], "merge 43", []],
		[["42", "43"], "merge 43", ["43"]],
		[["42", "43"], "merge cả 2", ["42", "43"]],
		[["2", "42"], "ok merge 2", []],
		[["42"], { [ask]: "Yes", "Which merge method?": "Squash" }, ["42"]],
		[
			["42"],
			{ [ask]: "Yes", "Delete the branch after the merge?": "No" },
			["42"],
		],
		[["42"], { "CI is red. Still merge?": "No" }, []],
		[["42"], { [ask]: "Squash and merge" }, ["42"]],
		[["42"], { "Which merge method?": "Merge commit", [ask]: "Yes" }, ["42"]],
		[["42"], { "Xóa nhánh sau khi merge?": "Không", [ask]: "Yes" }, ["42"]],
		[["42"], { "Delete the branch after merging PR 42?": "Yes" }, []],
	];
	const session = mainToolEvent("claude", "Bash", { command: "" }).sessionId;
	const allowed = (command: string) =>
		guard(mainToolEvent("claude", "Bash", { command }), root, {
			state: readState(stateFilePath(root)),
		}).type === "allow";
	try {
		for (const [pending, reply, expected] of cases) {
			recordUserPrompt(root, session, "Fix the bug");
			expect(allowed("gh pr merge 42")).toBe(false);
			updateState(stateFilePath(root), (state) => {
				state.pendingMerges = { [session]: pending };
			});
			if (typeof reply === "string") recordUserPrompt(root, session, reply);
			else
				recordQuestionAnswer(
					root,
					session,
					{ answers: reply },
					{ questions: [{ id: "merge_pr", question: ask }] },
				);
			expect([
				reply,
				["42", "43", api, "42 -R acme/web"].filter((pr) =>
					allowed(`gh pr merge ${pr} --squash`),
				),
			]).toEqual([reply, expected]);
			// Later small talk is no answer to a merge the user turned down.
			if (typeof reply === "object" && /^No$/.test(reply[ask] ?? "")) {
				recordUserPrompt(root, session, "ok");
				expect(allowed("gh pr merge 42")).toBe(false);
			}
		}
		for (const command of ["gh pr merge", "gh pr merge $PR"])
			expect(allowed(command)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("REQ-1 finds a digested original through a relative path or a link", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-inputs-"));
	const inputs = join(root, "trume/00-inputs");
	mkdirSync(inputs, { recursive: true });
	mkdirSync(join(root, "src"));
	symlinkSync(inputs, join(root, "src/linked"), "junction");
	const read = (folder: string, command: string) =>
		guard(
			{
				...mainToolEvent("claude", "Bash", { command }),
				cwd: join(root, folder),
			},
			root,
			idleOptions,
		).type;
	try {
		for (const [folder, command, expected] of [
			["src", "cat -n linked/a.md", "block"],
			["src", "cat -n ../trume/00-inputs/a.md", "block"],
			["src", "cat -n missing/../../trume/00-inputs/a.md", "block"],
			["trume/00-inputs", "cat -n a.md", "block"],
			["src", "echo several plain words", "allow"],
		] as const)
			expect([command, read(folder, command)]).toEqual([command, expected]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("checks review before gh pr create and requires a user turn for gh pr merge", () => {
	const root = "C:/proj";
	const optsWith = (task?: TaskState): GuardOptions => ({
		state: { attempts: {}, task },
		paths: defaultPaths,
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

test("allows native Claude Agent background scheduling", () => {
	expect(
		guard(
			mainToolEvent("claude", "Agent", {
				subagent_type: "implementer",
				run_in_background: true,
				prompt: "work",
			}),
			"C:/proj",
			{ state: { attempts: {}, task: codePhaseTask }, paths: defaultPaths },
		),
	).toEqual({ type: "allow" });
});

test("review freeze covers ignored files for inline writes like direct writes", () => {
	const opts: GuardOptions = {
		state: { attempts: {}, task: { ...codePhaseTask, phase: "review" } },
		paths: defaultPaths,
	};
	for (const command of [
		"echo x > notes.md",
		`node -e "require('fs').writeFileSync('notes.md', 'x')"`,
	]) {
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", opts),
		).toMatchObject({ type: "block", category: "task-guard" });
	}
});

test("test phase lets the main thread create the test folder but not a source folder", () => {
	const opts: GuardOptions = {
		state: { attempts: {}, task: testPhaseTask },
		paths: defaultPaths,
	};
	const run = (command: string) =>
		guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", opts);
	expect(run("mkdir tests")).toEqual({ type: "allow" });
	expect(run("mkdir src")).toMatchObject({
		type: "block",
		category: "task-guard",
	});
});

test.each(["test", "code", "review"] as const)(
	"the main thread can write overlay drafts during %s with custom ignores",
	(phase) => {
		const opts: GuardOptions = {
			state: {
				attempts: {},
				task: phase === "test" ? testPhaseTask : { ...codePhaseTask, phase },
			},
			execution: "multi",
			paths: { ...defaultPaths, ignore: ["dist/**"] },
		};
		const write = (file: string) =>
			mainToolEvent("claude", "Write", {
				file_path: `C:/proj/${file}`,
				content: "x",
			});
		expect(
			guard(write(".trume/overlay-drafts/skill--review.md"), "C:/proj", opts),
		).toEqual({
			type: "allow",
		});
		expect(
			guard(
				mainToolEvent("claude", "Bash", {
					command: `node -e "require('fs').writeFileSync('.trume/overlay-drafts/skill--review.md', 'x')"`,
				}),
				"C:/proj",
				opts,
			),
		).toEqual({ type: "allow" });
		expect(
			guard(
				mainToolEvent("claude", "Bash", {
					command: `node -e "require('fs').writeFileSync('.trume/overlays/pending/skill--review.json', '{}')"`,
				}),
				"C:/proj",
				opts,
			),
		).toMatchObject({ type: "block", category: "trume-system" });
		expect(
			guard(
				write(".trume/overlays/pending/skill--review.json"),
				"C:/proj",
				opts,
			),
		).toMatchObject({ type: "block", category: "trume-system" });
		expect(
			guard(
				mainToolEvent("claude", "Bash", {
					command: "mkdir -p .trume/overlay-drafts",
				}),
				"C:/proj",
				opts,
			),
		).toEqual({ type: "allow" });
		expect(guard(write("trume/notes.md"), "C:/proj", opts)).toMatchObject({
			type: "block",
			category: "task-guard",
		});
	},
);

test("guards workflow changes while allowing status and opening new work", () => {
	for (const command of [
		"trume resume",
		"trume approve F001 design B",
		"trume override lock --for 2h",
		"node plugin/dist/trume.js override tdd --task",
		"trume init --yes --force",
	]) {
		expect(
			guard(
				mainToolEvent("claude", "Bash", { command }),
				"C:/proj",
				idleOptions,
			),
		).toMatchObject({ type: "block", category: "trume-command" });
	}
	for (const command of [
		"trume status",
		"trume doctor",
		"trume approve F001 spec",
		"trume feature Login",
		"trume fix network timeout",
	]) {
		expect(
			guard(
				mainToolEvent("claude", "Bash", { command }),
				"C:/proj",
				idleOptions,
			),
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

test("blocks inline directory deletes covering locked tests", () => {
	expect(
		guard(
			mainToolEvent("claude", "Bash", {
				command: `node -e "require('fs').rmSync('test', {recursive: true})"`,
			}),
			"C:/proj",
			{
				state: { attempts: {}, task: codePhaseTask },
				execution: "single",
				paths: defaultPaths,
			},
		),
	).toMatchObject({
		type: "block",
		category: "locked-test",
		targets: ["test/calc.test.ts"],
	});
});

test("blocks inline trume spawns and requires a user turn for trume add", () => {
	for (const command of [
		"trume add taste",
		`node -e "require('child_process').execFileSync('trume', ['override', 'lock', '--task'])"`,
		`node -e "require('child_process').execFileSync('trume', ['approve', 'F001', 'design', 'A'])"`,
		`node -e "require('child_process').execFileSync('trume', ['task', 'reopen-test', '--reason', 'x'])"`,
		`python3 -c "import subprocess; subprocess.run(['trume', 'override', 'system'])"`,
	]) {
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", {
				execution: "single",
				state: { attempts: {}, task: codePhaseTask },
			}),
		).toMatchObject({ type: "block", category: "trume-command" });
	}
	const add = mainToolEvent("claude", "Bash", { command: "trume add taste" });
	const promptState = {
		attempts: {},
		userPrompts: {
			[add.sessionId]: {
				sessionId: add.sessionId,
				at: new Date().toISOString(),
				text: "yes install taste-skill",
			},
		},
	};
	expect(guard(add, "C:/proj", { state: promptState })).toEqual({
		type: "allow",
	});
	expect(
		guard(
			subagentToolEvent("claude", "designer", "Bash", {
				command: "trume add taste",
			}),
			"C:/proj",
			{ state: promptState },
		),
	).toMatchObject({ type: "block", category: "trume-command" });
});

test("blocks worktree-mutating git commands in frozen phases and git clean on .trume", () => {
	for (const command of [
		"git stash pop",
		"git apply fix.patch",
		"git revert --no-commit HEAD",
		"git cherry-pick -n abc1234",
		"git reset --hard HEAD",
	]) {
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", {
				state: { attempts: {}, task: { ...testPhaseTask, phase: "review" } },
				execution: "single",
				paths: defaultPaths,
			}),
		).toMatchObject({ type: "block", category: "task-guard" });
		expect(
			guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", {
				state: { attempts: {}, task: testPhaseTask },
				execution: "single",
				paths: defaultPaths,
			}),
		).toMatchObject({ type: "block", category: "task-guard" });
	}
	expect(
		guard(
			mainToolEvent("claude", "Bash", {
				command: "git clean -fdx .trume/overlays",
			}),
			"C:/proj",
			idleOptions,
		),
	).toMatchObject({ type: "block", category: "trume-system" });
});

test("a Git pathspec outside a nested project does not block TEST", () => {
	const project = "C:/proj/apps/web";
	const event = mainToolEvent("claude", "Bash", {
		command: "git clean -fx -- ':(top)docs/generated.txt'",
	});
	expect(
		guard({ ...event, cwd: project }, project, {
			state: { attempts: {}, task: testPhaseTask },
			execution: "single",
			paths: defaultPaths,
		}),
	).toEqual({ type: "allow" });
});

test("whole-worktree Git writes honor hard locks when task guards are shadowed", () => {
	const gates = {
		lock: "hard",
		system: "hard",
		tdd: "shadow",
		verify: "hard",
	} as const;
	const feature = {
		id: "F001",
		name: "Calculator",
		route: "feature",
		phase: "implement",
		tasks: [
			{
				id: "T01",
				title: "Calculator tests",
				reqs: ["REQ-1"],
				files: ["test/calc.test.ts"],
				depends: [],
				done: false,
				blockedTask: {
					...codePhaseTask,
					phase: "blocked",
					blockedFrom: "code",
				},
			},
		],
	} satisfies NonNullable<GuardOptions["state"]["feature"]>;
	for (const options of [
		{ state: { attempts: {}, task: { ...codePhaseTask, phase: "review" } } },
		{ state: { attempts: {}, task: { ...testPhaseTask, id: "T02" }, feature } },
	] satisfies GuardOptions[]) {
		for (const command of [
			"git clean -fd",
			"git stash pop",
			"git apply fix.patch",
		]) {
			const decision = guard(
				mainToolEvent("claude", "Bash", { command }),
				"C:/proj",
				options,
			);
			expect(applyGateLevel(decision, gates)).toMatchObject({
				type: "block",
				category: "locked-test",
			});
		}
	}
});

test("REQ-1 R5-08: Cursor Delete cannot remove the active plan or spec during review", () => {
	const root = "C:/proj";
	const options: GuardOptions = {
		execution: "single",
		state: {
			attempts: {},
			feature: {
				id: "F001",
				name: "Login",
				dir: "trume/06-implementation/F001-login",
				route: "feature",
				phase: "implement",
			},
			task: { ...codePhaseTask, id: "F001-T01", phase: "review" },
		},
	};
	for (const folder of ["05-plans", "03-specs"]) {
		const path = `trume/${folder}/F001-login.md`;
		const event = cursorToEvent({
			hook_event_name: "preToolUse",
			conversation_id: "s1",
			cwd: root,
			tool_name: "Delete",
			tool_input: { path },
		});
		expect(guard(event, root, options)).toMatchObject({
			type: "block",
			category: "task-guard",
			targets: [path],
		});
	}
});

test("REQ-1 the guard tells reads and cleanup of locked tests from writes", () => {
	const lockedTests = {
		"test/calc.test.ts": "a".repeat(64),
		"tests/test_calc.py": "b".repeat(64),
	};
	const python = (code: string) => `python -c "${code}"`;
	for (const [command, type] of [
		[
			python("print(open('tests/test_calc.py', encoding='utf-8').read())"),
			"allow",
		],
		[python("open('tests/test_calc.py', encoding='utf-8', mode='w')"), "block"],
		[
			"node -e \"process.stdout.write(require('fs').readFileSync('test/calc.test.ts','utf8'))\"",
			"allow",
		],
		["@'\nopen('tests/test_calc.py','w').write('x')\n'@ | python -", "block"],
		["find . -type d -name __pycache__ -exec rm -rf {} +", "allow"],
		["find . -name '*.py' -delete", "block"],
		["find . -not -name '*.pyc' -delete", "block"],
		['find . -name "$X" -delete', "block"],
		['Set-Content "$PWD/test/calc.test.ts" x', "block"],
		["Remove-Item Env:FOO", "allow"],
		["git stash push -m wip -- src/calc.ts", "allow"],
		["git stash push -m wip", "block"],
	] as const)
		expect([
			command,
			guard(mainToolEvent("claude", "Bash", { command }), "C:/proj", {
				state: { attempts: {}, task: { ...codePhaseTask, lockedTests } },
				execution: "single",
				paths: defaultPaths,
			}).type,
		]).toEqual([command, type]);
});

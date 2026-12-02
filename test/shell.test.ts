import { expect, test } from "bun:test";
import {
	type DangerousAction,
	inlineWritePaths,
	isTrumeCommand,
	shellDangerousActions,
	shellGhPrActions,
	shellWriteTargets,
} from "../src/core/shell.ts";
import type { HookCli } from "../src/core/types.ts";

const cases: [string, HookCli, [string, string][]][] = [
	[
		"Get-Content .trume/state.json; cat .claude/settings.json; hep board",
		"codex",
		[],
	],
	['rg "trume approve" src', "claude", []],
	['grep -r ".trume/state.json" .', "claude", []],
	["ls .trume && cat trume/project.yaml", "claude", []],
	["cat src/approve.ts", "claude", []],
	["git status && git diff", "codex", []],
	["echo hi > notes.txt", "claude", [["notes.txt", "redirect"]]],
	[
		"bun test 2>&1 | tee test-output.txt",
		"claude",
		[["test-output.txt", "tee"]],
	],
	["echo x > /dev/null", "claude", [["/dev/null", "redirect"]]],
	["git status 2> $null", "codex", [["$null", "redirect"]]],
	["echo x > $OUT", "claude", [["$OUT", "redirect"]]],
	["Set-Content $env:F x", "codex", [["$env:F", "set-content"]]],
	[
		'Set-Content -Value "C:\\folder\\" -Path "output\\report.json"',
		"codex",
		[["output\\report.json", "set-content"]],
	],
	[
		'Copy-Item "C:\\folder\\" "output\\report.json"',
		"codex",
		[["output\\report.json", "copy-item"]],
	],
	[
		"git -C test restore -- calc.test.ts",
		"claude",
		[["test/calc.test.ts", "git"]],
	],
	[
		"git -C test checkout -- calc.test.ts",
		"claude",
		[["test/calc.test.ts", "git"]],
	],
	[
		"git mv test/calc.test.ts test/moved.test.ts",
		"claude",
		[
			["test/calc.test.ts", "git"],
			["test/moved.test.ts", "git"],
		],
	],
	[
		'echo {"x":1} > .trume/evidence.json',
		"claude",
		[[".trume/evidence.json", "redirect"]],
	],
	["echo x >.trume/a", "claude", [[".trume/a", "redirect"]]],
	[
		"echo x 1>one 2>>two &>both *>all",
		"codex",
		[
			["one", "redirect"],
			["two", "redirect"],
			["both", "redirect"],
			["all", "redirect"],
		],
	],
	[
		"cp source > output destination",
		"claude",
		[
			["output", "redirect"],
			["destination", "cp"],
		],
	],
	["cp a.json .trume/state.json", "claude", [[".trume/state.json", "cp"]]],
	["copy .trume/state.json x", "codex", [["x", "copy"]]],
	[
		"Copy-Item -Destination x -LiteralPath .trume/state.json",
		"codex",
		[["x", "copy-item"]],
	],
	[
		"mv .trume/state.json x",
		"claude",
		[
			[".trume/state.json", "mv"],
			["x", "mv"],
		],
	],
	[
		"Move-Item a .trume/b",
		"codex",
		[
			["a", "move-item"],
			[".trume/b", "move-item"],
		],
	],
	[
		"Move-Item -Destination x -PATH .trume/a -Force",
		"codex",
		[
			[".trume/a", "move-item"],
			["x", "move-item"],
		],
	],
	["rm -rf .trume", "claude", [[".trume", "rm"]]],
	["rm -rf .", "claude", [[".", "rm"]]],
	["Remove-Item -Recurse .trume", "codex", [[".trume", "remove-item"]]],
	[
		"del a; rmdir b; ri c; touch d; mkdir e; md f",
		"codex",
		[
			["a", "del"],
			["b", "rmdir"],
			["c", "ri"],
			["d", "touch"],
			["e", "mkdir"],
			["f", "md"],
		],
	],
	[
		"New-Item -Path .trume -Name x -ItemType File",
		"codex",
		[[".trume/x", "new-item"]],
	],
	[
		"sed -i 's/1/2/' trume/project.yaml",
		"claude",
		[["trume/project.yaml", "sed"]],
	],
	[
		"sed -i.bak -e 's/1/2/' -e 's/3/4/' a b",
		"claude",
		[
			["a", "sed"],
			["b", "sed"],
		],
	],
	["sed 's/1/2/' trume/project.yaml", "claude", []],
	[
		"Set-Content .trume/evidence.json '{\"x\":1}'",
		"codex",
		[[".trume/evidence.json", "set-content"]],
	],
	[
		"Set-Content -Path .trume\\state.json -Value x",
		"codex",
		[[".trume\\state.json", "set-content"]],
	],
	['"x" | Out-File .trume/a.txt', "codex", [[".trume/a.txt", "out-file"]]],
	[
		"Add-Content -LiteralPath a x; sc b x; ac c x",
		"codex",
		[
			["a", "add-content"],
			["b", "sc"],
			["c", "ac"],
		],
	],
	[
		"echo x | tee -a .claude/settings.local.json",
		"claude",
		[[".claude/settings.local.json", "tee"]],
	],
	[
		'bash -c "echo x > .trume/s.json"',
		"claude",
		[[".trume/s.json", "redirect"]],
	],
	[
		'pwsh -Command "Set-Content .trume/s x"',
		"codex",
		[[".trume/s", "set-content"]],
	],
	[
		"powershell -c Set-Content .trume/s x",
		"codex",
		[[".trume/s", "set-content"]],
	],
	[
		'sh -c "echo x > .trume/s"; cmd /c "echo x > .trume/t"',
		"codex",
		[
			[".trume/s", "redirect"],
			[".trume/t", "redirect"],
		],
	],
	[
		"Get-Content a; Set-Content .trume\\state.json 'x'",
		"codex",
		[[".trume\\state.json", "set-content"]],
	],
	[
		"git checkout -- a b; git restore --source HEAD c",
		"claude",
		[
			["a", "git"],
			["b", "git"],
			["c", "git"],
		],
	],
	["git checkout main; git status .trume/a", "claude", []],
	[
		"pwsh -c Set-Content '.trume/a b' x",
		"codex",
		[[".trume/a b", "set-content"]],
	],
	['cmd /c echo "x > .trume/a"', "codex", []],
	[
		"git restore --staged .trume/a; git restore --pathspec-from-file .trume/a",
		"claude",
		[],
	],
	[
		'FOO="a b" "C:\\Program Files\\PowerShell\\pwsh.EXE" -c "sET-cONTENT -lITERALpATH:\'.trume/a b\' x"',
		"codex",
		[[".trume/a b", "set-content"]],
	],
	[
		"echo 'a;b && c || d | e > f'\ntee a || tee b && tee c",
		"claude",
		[
			["a", "tee"],
			["b", "tee"],
			["c", "tee"],
		],
	],
	['rg "Set-Content \\"x\\"; echo > .trume/a" src', "claude", []],
	[
		'echo x > $(Join-Path ".trume" "a b")',
		"codex",
		[['$(Join-Path ".trume" "a b")', "redirect"]],
	],
	['node -e "console.log(1)"', "claude", [["console.log(1)", "node"]]],
	["node scripts/build.js", "claude", []],
	['node scripts/build.js -e ".trume/a"', "claude", []],
	['bash test.sh -c "echo x > .trume/a"', "claude", []],
	['node --eval="console.log(1)"', "claude", [["console.log(1)", "node"]]],
];

test("finds inline write paths after interpreter options with values", () => {
	const commands = [
		[
			`node --input-type module -e "writeFileSync('summary.txt', 'ok')"`,
			"node",
		],
		[`python3 -W ignore -c "open('summary.txt', 'w')"`, "python3"],
		[`python3 -W ignore <<'EOF'\nopen('summary.txt', 'w')\nEOF`, "python3"],
	] as const;
	for (const [command, via] of commands) {
		expect(shellWriteTargets(command, true)).toEqual([
			{ target: "summary.txt", via },
		]);
	}
	expect(
		inlineWritePaths("import os; os.replace('temp.txt', 'summary.txt')"),
	).toEqual(["summary.txt", "temp.txt"]);
});

test.each(cases)(
	"%s (%s) extracts write targets",
	(command, _cli, expected) => {
		expect(shellWriteTargets(command)).toEqual(
			expected.map(([target, via]) => ({ target, via })),
		);
	},
);

const dangerousCases: [string, Partial<DangerousAction>[]][] = [
	// Delete files/directories
	["rm a.ts", [{ category: "delete", via: "rm", targets: ["a.ts"] }]],
	["rm -rf src/old", [{ category: "delete", via: "rm", targets: ["src/old"] }]],
	["rmdir dir", [{ category: "delete", via: "rmdir", targets: ["dir"] }]],
	["del a.txt", [{ category: "delete", via: "del", targets: ["a.txt"] }]],
	["del /f /q a.txt", [{ category: "delete", via: "del", targets: ["a.txt"] }]],
	[
		"Remove-Item -Recurse -Force build",
		[{ category: "delete", via: "remove-item", targets: ["build"] }],
	],
	[
		"Remove-Item -LiteralPath 'a b.txt'",
		[{ category: "delete", via: "remove-item", targets: ["a b.txt"] }],
	],
	["ri a.txt", [{ category: "delete", via: "ri", targets: ["a.txt"] }]],
	["git rm a.ts", [{ category: "delete", via: "git rm", targets: ["a.ts"] }]],
	[
		"cd src && rm a.ts",
		[{ category: "delete", via: "rm", targets: ["src/a.ts"] }],
	],
	[
		'bash -c "rm -rf a"',
		[{ category: "delete", via: "rm", targets: ["a"], nested: true }],
	],
	[
		'pwsh -c "Remove-Item a"',
		[{ category: "delete", via: "remove-item", targets: ["a"], nested: true }],
	],
	[
		'powershell -c "Remove-Item seed-c.txt"',
		[
			{
				category: "delete",
				via: "remove-item",
				targets: ["seed-c.txt"],
				nested: true,
			},
		],
	],
	[
		'cmd /c "del seed-d.txt"',
		[{ category: "delete", via: "del", targets: ["seed-d.txt"], nested: true }],
	],

	// Git destructive
	[
		"git reset --hard",
		[{ category: "git-destructive", via: "git", detail: "git reset --hard" }],
	],
	[
		"git reset --hard HEAD~1",
		[
			{
				category: "git-destructive",
				via: "git",
				detail: "git reset --hard HEAD~1",
			},
		],
	],
	[
		"git -C sub reset --hard",
		[{ category: "git-destructive", via: "git", detail: "git reset --hard" }],
	],
	[
		"git push --force",
		[{ category: "git-destructive", via: "git", detail: "git push --force" }],
	],
	[
		"git push -f origin main",
		[
			{
				category: "git-destructive",
				via: "git",
				detail: "git push -f origin main",
			},
		],
	],
	[
		"git push origin main --force",
		[
			{
				category: "git-destructive",
				via: "git",
				detail: "git push origin main --force",
			},
		],
	],
	[
		"git push --force-with-lease",
		[
			{
				category: "git-destructive",
				via: "git",
				detail: "git push --force-with-lease",
			},
		],
	],
	[
		"git branch -D feat/x",
		[
			{
				category: "git-destructive",
				via: "git",
				detail: "git branch -D feat/x",
			},
		],
	],
	[
		"git checkout -- .",
		[{ category: "git-destructive", via: "git", detail: "git checkout -- ." }],
	],
	[
		"git restore .",
		[{ category: "git-destructive", via: "git", detail: "git restore ." }],
	],
	[
		"git clean -fd",
		[{ category: "git-destructive", via: "git", detail: "git clean -fd" }],
	],
	[
		"git clean -fdx",
		[{ category: "git-destructive", via: "git", detail: "git clean -fdx" }],
	],

	// DB destructive
	[
		'psql -c "DROP TABLE users;"',
		[{ category: "db-destructive", via: "psql" }],
	],
	[
		'sqlite3 app.db "TRUNCATE TABLE logs"',
		[{ category: "db-destructive", via: "sqlite3" }],
	],
	["npx prisma migrate reset", [{ category: "db-destructive", via: "prisma" }]],
	[
		"bunx prisma db push --force-reset",
		[{ category: "db-destructive", via: "prisma" }],
	],
	["npx supabase db reset", [{ category: "db-destructive", via: "supabase" }]],
	[
		"bunx drizzle-kit drop",
		[{ category: "db-destructive", via: "drizzle-kit" }],
	],
	[
		"npx knex migrate:rollback --all",
		[{ category: "db-destructive", via: "knex" }],
	],
	["rails db:drop", [{ category: "db-destructive", via: "rails" }]],
	[
		"bundle exec rails db:reset",
		[{ category: "db-destructive", via: "rails" }],
	],

	// Inline script delete
	[
		"node -e \"require('fs').rmSync('src/a.ts')\"",
		[{ category: "inline-delete", via: "node" }],
	],
	[
		"node -e \"require('node:fs').rmSync('seed-e.txt')\"",
		[{ category: "inline-delete", via: "node" }],
	],
	[
		"node -e \"fs.unlinkSync('a')\"",
		[{ category: "inline-delete", via: "node" }],
	],
	["bun -e \"fs.rmdirSync('x')\"", [{ category: "inline-delete", via: "bun" }]],
	[
		"python -c \"import os; os.remove('a.py')\"",
		[{ category: "inline-delete", via: "python" }],
	],
	[
		"python3 -c \"import shutil; shutil.rmtree('dir')\"",
		[{ category: "inline-delete", via: "python3" }],
	],
	[
		"python3 -c \"from pathlib import Path; Path('a.txt').unlink()\"",
		[{ category: "inline-delete", via: "python3" }],
	],
];

test.each(dangerousCases)(
	"%s detects dangerous actions",
	(command, expected) => {
		const actions = shellDangerousActions(command);
		expect(actions).toHaveLength(expected.length);
		for (const [index, partial] of expected.entries()) {
			expect(actions[index]).toMatchObject(partial);
		}
	},
);

const safeCases = [
	"git status",
	"git diff",
	"git reset --soft HEAD~1",
	"git reset HEAD file.ts",
	"git branch -d merged-branch",
	"git push origin feat/x",
	"git push -u origin feat/x",
	"git push --follow-tags",
	"git restore --staged a.ts",
	"git restore --staged .",
	"git checkout main",
	"git checkout -b feat/new",
	"git clean -n",
	"git clean --dry-run -fd",
	'rg "rm -rf" src',
	'rg "DROP TABLE" migrations/',
	'echo "git reset --hard"',
	"cat src/delete.ts",
	"node -e \"console.log('rmSync')\"",
	"node -e \"console.log('fs.rmSync(\\'a\\')')\"",
	"python -c \"print('shutil.rmtree(x)')\"",
	"ls && cat package.json",
	"bun test",
	'psql -c "SELECT * FROM users"',
	"npx prisma migrate deploy",
	"npx prisma db push",
	"rm --help",
];

test.each(safeCases)("%s is allowed (no dangerous actions)", (command) => {
	expect(shellDangerousActions(command)).toEqual([]);
});

test.each([
	["trume task reopen-test --reason fix", true],
	["trume task start T01 --req REQ-1", true],
	["echo ok && trume task status", true],
	['bash -c "trume task reopen-test --reason x"', true],
	['pwsh -c "trume.exe task start T02"', true],
	["node plugin/dist/trume.js task reopen-test --reason x", true],
	["bun src/cli.ts task start T01", true],
	['rg "trume task" src', false],
	['echo "trume task reopen-test"', false],
	["cat src/core/task.ts", false],
	["bun test test/task.test.ts", false],
] as const)("isTrumeTaskCommand(%p) === %s", (command, expected) => {
	expect(isTrumeCommand(command, "task")).toBe(expected);
});

test.each([
	["trume agents sync", true],
	["echo ok && trume agents sync", true],
	['bash -c "trume agents sync"', true],
	["node plugin/dist/trume.js agents sync", true],
	['rg "trume agents" src', false],
	['echo "trume agents sync"', false],
	["echo $(trume agents sync)", true],
	["echo `trume agents sync`", true],
] as const)("isTrumeAgentsCommand(%p) === %s", (command, expected) => {
	expect(isTrumeCommand(command, "agents")).toBe(expected);
});

test.each([
	["gh pr create --title x --body y", [{ subcommand: "create" }]],
	["gh pr merge 42 --squash", [{ subcommand: "merge" }]],
	["git push && gh pr create", [{ subcommand: "create" }]],
	['bash -c "gh pr merge 1"', [{ subcommand: "merge" }]],
	['pwsh -c "gh -R owner/repo pr create --fill"', [{ subcommand: "create" }]],
	["gh pr --repo owner/repo merge 7", [{ subcommand: "merge" }]],
	["gh pr create --help", []],
	["gh pr view 1", []],
	['rg "gh pr create" src', []],
	['echo "gh pr merge"', []],
	["echo $(gh pr merge 1)", [{ subcommand: "merge" }]],
	['echo "$(gh pr create --fill)"', [{ subcommand: "create" }]],
] as const)("shellGhPrActions(%p)", (command, expected) => {
	const actions = shellGhPrActions(command);
	expect(actions).toHaveLength(expected.length);
	for (const [index, partial] of expected.entries()) {
		expect(actions[index]).toMatchObject(partial);
	}
});

test("inline writes keep the r+ mode and collapse escaped backslashes", () => {
	expect(inlineWritePaths("open('test/calc.test.ts', 'r+')")).toEqual([
		"test/calc.test.ts",
	]);
	expect(inlineWritePaths("Path('test/calc.test.ts').open('r+')")).toEqual([
		"test/calc.test.ts",
	]);
	expect(
		inlineWritePaths(String.raw`writeFileSync("C:\\proj\\a.ts", "x")`),
	).toEqual([String.raw`C:\proj\a.ts`]);
});

test.each([
	["bash <<'EOF'\nrm -rf src\nEOF", "src"],
	["bash <<< 'rm -rf src'", "src"],
	["python3 <<'EOF'\nopen('.trume/x', 'w')\nEOF", ".trume/x"],
	["cat <<A; bash <<B\nkeep\nA\nrm -rf src\nB", "src"],
	["bash -o pipefail -c 'rm -rf src'", "src"],
	["powershell -ExecutionPolicy Bypass -Command 'Remove-Item src'", "src"],
	["zsh -c 'rm -rf src'", "src"],
	["dash -c 'rm -rf src'", "src"],
	["sudo -u root rm -rf src", "src"],
	["deno eval \"Deno.writeTextFileSync('src', 'x')\"", "src"],
	['Set-Content "C:\\dir\\" x; rm -rf src', "src"],
	["echo $'it\\'s' ; rm -rf src", "src"],
	["git checkout test/a.test.ts", "test/a.test.ts"],
	["git checkout HEAD test/a.test.ts", "test/a.test.ts"],
	["git -c core.x=1 checkout test/a.test.ts", "test/a.test.ts"],
])("%s writes %s", (command, target) => {
	expect(
		shellWriteTargets(command, true).map((write) => write.target),
	).toContain(target);
});

test("PowerShell here-strings keep their body and trume.ps1 counts as trume", () => {
	expect(
		shellWriteTargets("powershell -Command @'\nRemove-Item src\n'@", true).map(
			(write) => write.target,
		),
	).toContain("src");
	expect(isTrumeCommand("trume.ps1 task reopen-test", "task")).toBe(true);
	expect(shellWriteTargets("git checkout -b feature", true)).toEqual([
		{ target: ".git", via: "git" },
	]);
});

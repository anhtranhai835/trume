import { expect, test } from "bun:test";
import {
	type DeleteAction,
	inlineWritePaths,
	shellDeleteActions,
	shellGhPrActions,
	shellWriteTargets,
	trumeInvocations,
} from "../src/hooks/shell.ts";
import type { HookCli } from "../src/hooks/types.ts";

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
		"sed -i '' 's/old/new/' test/auth.test.ts",
		"claude",
		[["test/auth.test.ts", "sed"]],
	],
	[
		"sed -i .bak -e 's/old/new/' test/auth.test.ts",
		"claude",
		[["test/auth.test.ts", "sed"]],
	],
	[
		"sed -e 's/old/new/' -i .hidden test/auth.test.ts",
		"claude",
		[
			[".hidden", "sed"],
			["test/auth.test.ts", "sed"],
		],
	],
	[
		"sed -ri 's/old/new/' test/auth.test.ts",
		"claude",
		[["test/auth.test.ts", "sed"]],
	],
	[
		"sed -Ei 's/old/new/' test/auth.test.ts",
		"claude",
		[["test/auth.test.ts", "sed"]],
	],
	[
		"sed -ni '1,5p' test/auth.test.ts",
		"claude",
		[["test/auth.test.ts", "sed"]],
	],
	[
		"sed -Ei '' 's/old/new/' .trume/state.json",
		"claude",
		[[".trume/state.json", "sed"]],
	],
	["sed -e 's/old/new/' -ri .env", "claude", [[".env", "sed"]]],
	["sed -finit.sed test/auth.test.ts", "claude", []],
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
	['bash -ce "echo x > out"', "claude", [["out", "redirect"]]],
	['sh -cu "echo x > out"', "claude", [["out", "redirect"]]],
	['bash +e -c "echo x > out"', "claude", [["out", "redirect"]]],
	["cd src && cd - && touch out", "claude", [["out", "touch"]]],
	["pushd test && popd && touch out", "claude", [["out", "touch"]]],
	[
		"pushd src && (pushd sandbox) && popd && touch out",
		"claude",
		[["out", "touch"]],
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
	['node -p "1"', "claude", [["1", "node"]]],
	['node -pe "1"', "claude", [["1", "node"]]],
	['node --print "1"', "claude", [["1", "node"]]],
	['python3 -uc "print(1)"', "claude", [["print(1)", "python3"]]],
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

const deleteCases: [string, DeleteAction[]][] = [
	["rm a.ts", [{ via: "rm", targets: ["a.ts"] }]],
	["rm -rf src/old", [{ via: "rm", targets: ["src/old"] }]],
	["rmdir dir", [{ via: "rmdir", targets: ["dir"] }]],
	["del a.txt", [{ via: "del", targets: ["a.txt"] }]],
	["del /f /q a.txt", [{ via: "del", targets: ["a.txt"] }]],
	[
		"Remove-Item -Recurse -Force build",
		[{ via: "remove-item", targets: ["build"] }],
	],
	[
		"Remove-Item -LiteralPath 'a b.txt'",
		[{ via: "remove-item", targets: ["a b.txt"] }],
	],
	["ri a.txt", [{ via: "ri", targets: ["a.txt"] }]],
	["cd src && rm a.ts", [{ via: "rm", targets: ["src/a.ts"] }]],
	[
		"find . -name '*.tmp' -delete",
		[{ via: "find", targets: ["."], names: ["*.tmp"] }],
	],
	['bash -c "rm -rf a"', [{ via: "rm", targets: ["a"] }]],
	['pwsh -c "Remove-Item a"', [{ via: "remove-item", targets: ["a"] }]],
	['cmd /c "del seed-d.txt"', [{ via: "del", targets: ["seed-d.txt"] }]],
];

test("REQ-1: PowerShell blocks do not hide the commands inside them", () => {
	const remove = "Remove-Item trume/project.yaml";
	for (const command of [
		`try { ${remove} } catch {}`,
		`try{${remove}}catch{}`,
		`try { x } catch { y } finally { ${remove} }`,
		`if ($true) {${remove}}`,
		`If ($a) { x } Else { ${remove} }`,
		`Get-Item x | ForEach-Object { ${remove} }`,
		`{ echo \${x}; ${remove}; }`,
	])
		expect(shellDeleteActions(command)).toEqual([
			{ via: "remove-item", targets: ["trume/project.yaml"] },
		]);
	expect(shellDeleteActions("rm {a,b}.ts")).toEqual([
		{ via: "rm", targets: ["{a,b}.ts"] },
	]);
	expect(
		shellWriteTargets("Set-Content -Value { x } -Path trume/project.yaml"),
	).toEqual([{ target: "trume/project.yaml", via: "set-content" }]);
});

test.each([
	["echo trume/project.yaml | xargs rm", ["trume/project.yaml"]],
	["echo -e 'a\\nb' |\n sudo xargs -n 1 rm -f", ["a", "b"]],
	["printf '%s\\0' 'a b' c | xargs -0 rm", ["a b", "c"]],
	["printf 'src/%s ' a b | xargs rm", ["src/a", "src/b"]],
	["echo a,b | xargs -d , rm", ["a", "b"]],
	["xargs rm <<< '\"a\" b'", ["a", "b"]],
	["cat <<EOF | sort | xargs rm\na\nb\nEOF", ["a", "b"]],
	["find -L trume -name '*.yaml' | xargs rm", ["trume"]],
	["find a b | xargs rm", ["a", "b"]],
	["ls trume/*.yaml | xargs rm", ["trume/*.yaml"]],
	["git -C src ls-files a.ts | xargs rm", ["src/a.ts"]],
	["Get-ChildItem -Path a,b -Recurse | Remove-Item -Force", ["a", "b"]],
	["'a b','c' | Remove-Item", ["a b", "c"]],
	["echo 'rm a' | bash", ["a"]],
	["grep -rl foo src | xargs rm", ["src"]],
	["rg -l foo src -g '!a.ts' | xargs rm", []],
	["find . -name '*.tmp' | xargs rm", []],
	["git status | xargs rm", []],
	["echo a; xargs rm", []],
	["echo rm a | xargs echo", []],
])("REQ-1: %s deletes the paths it reads from the pipe", (command, targets) => {
	expect(shellDeleteActions(command).flatMap((a) => a.targets)).toEqual(
		targets,
	);
});

test.each([
	["echo a.ts | xargs -I {} rm src/{}", ["src/a.ts"]],
	["echo a.ts | xargs -i sh -c 'rm {}'", ["a.ts"]],
	["printf 'a\\nb\\n' | xargs -I% rm %", ["a", "b"]],
	["Get-Item a | ForEach-Object { Remove-Item $_ }", ["a"]],
	["'a','b' | % { Remove-Item \"$($_.FullName)\" }", ["a", "b"]],
	['ls a b | while IFS= read -r f; do rm "$f"; done', ["a", "b"]],
	["while read x y; do rm $y; done <<< 'a b'", ["a", "b"]],
	["read f; rm $f", ["$f"]],
	['for f in a b; do rm "src/${f}"; done', ["src/a", "src/b"]],
	["for f in $(find trume -type f); do rm $f; done", ["trume"]],
	["foreach ($f in 'a','b') { Remove-Item $f.FullName }", ["a", "b"]],
	["foreach ($f in (Get-ChildItem a)) { Remove-Item $f }", ["a"]],
	["$f = 'a'; $f = 'b c'; Remove-Item \"$f\"", ["b c"]],
	["$f='a'; $f | Remove-Item", ["a"]],
	['f=a; g="$f/b"; rm $g', ["a/b"]],
	["export f='a b'; rm $f", ["a", "b"]],
	["f=a; echo $(rm $f)", ["a"]],
	["rm `echo a`", ["a"]],
	["f=a; rm '$f'", ["$f"]],
	["f=a rm $f", ["$f"]],
	["f=a; f=$(git status); rm $f", ["$f"]],
	["echo $(rm $f)", ["$f"]],
	["f=a; false && f=b; rm $f", ["a", "b"]],
	["f=a; true &&\n f=b && rm $f", ["b"]],
	["test -e x && f=a || f=b; rm $f", ["a", "b"]],
	["if x; then f=a; elif y; then f=b; else f=c; fi; rm $f", ["a", "b", "c"]],
	["case $x in 1) f=a;; *) f=b;; esac; rm $f", ["a", "b"]],
	["f=a; (f=b); rm $f", ["a", "b"]],
	["f=a; if x; then f=$(git status); fi; rm $f", ["a"]],
	["if ($x) { $f='a' } else { $f='b' }; Remove-Item $f", ["a", "b"]],
	["$f = Join-Path a 'b.ts'; Remove-Item $f", ["$f"]],
	["$f = @('a.ts', 'b.ts'); Remove-Item $f", ["a.ts", "b.ts"]],
	['f="/tmp/$(date +%s).log"; rm $f', ["/tmp/$(date +%s).log"]],
	["$f = 'my dir/a.ts'; Remove-Item $f", ["my dir/a.ts"]],
	["$null = Remove-Item a.ts", ["a.ts"]],
	["Remove-Item 'a.ts', b.ts", ["a.ts", "b.ts"]],
])("REQ-1: %s deletes each replaced path", (command, targets) => {
	expect(shellDeleteActions(command).flatMap((a) => a.targets)).toEqual(
		targets,
	);
});

test("REQ-1: writes through a variable name the real path", () => {
	expect(shellWriteTargets("f=.trume/s; echo x > $f")).toEqual([
		{ target: ".trume/s", via: "redirect" },
	]);
});

test.each([
	["for f in a b; do cp x $f; done", ["a", "b"]],
	["foreach ($f in 'a','b') { Set-Content -Path $f x }", ["a", "b"]],
	["for f in a b; do sed -i s/$f/x/ c; done", ["c", "c"]],
	["Set-Content 'a','b' x", ["a", "b"]],
	["perl -pi -e 's/a/b/' a", ["a"]],
	["perl -ne 'print' a", []],
	["Clear-Content a", ["a"]],
	["Rename-Item a b", ["a"]],
	["x | Tee-Object -FilePath a", ["a"]],
	["[IO.File]::WriteAllText('a', $text)", ["a"]],
	["[IO.File]::ReadAllText('a')", []],
])("REQ-1: %s writes only the files it names", (command, targets) => {
	expect(shellWriteTargets(command).map(({ target }) => target)).toEqual(
		targets,
	);
});

test.each([
	"for ((i=3;i>0;i--)); do x; done",
	"if (( n > 2 )); then x; fi",
	'echo $(( 5 > 3 )) "$((5 > 3))"',
	'git commit -m "a`n- b -> c`n"',
])("REQ-1: the > in %s writes no file", (command) => {
	expect(shellWriteTargets(command)).toEqual([]);
});

test.each(deleteCases)("%s finds the delete targets", (command, expected) => {
	expect(shellDeleteActions(command)).toEqual(expected);
});

// Destructive Git and database commands are left to the CLI's own rules.
const noDeleteCases = [
	"find . -exec echo {} \\;",
	"git status",
	"git reset --hard",
	"git push --force",
	"git clean -fd",
	'psql -c "DROP TABLE users;"',
	"npx prisma migrate reset",
	'rg "rm -rf" src',
	'echo "git reset --hard"',
	"cat src/delete.ts",
	"node -e \"require('fs').rmSync('src/a.ts')\"",
	"bun test",
	"rm --help",
];

test.each(noDeleteCases)("%s has no shell delete", (command) => {
	expect(shellDeleteActions(command)).toEqual([]);
});

test.each([
	["trume task reopen-test --reason fix", "task", true],
	["trume task start T01 --req REQ-1", "task", true],
	["echo ok && trume task status", "task", true],
	['bash -c "trume task reopen-test --reason x"', "task", true],
	['pwsh -c "trume.exe task start T02"', "task", true],
	["node plugin/dist/trume.js task reopen-test --reason x", "task", true],
	["bun src/cli.ts task start T01", "task", true],
	['rg "trume task" src', "task", false],
	['echo "trume task reopen-test"', "task", false],
	["cat src/core/task.ts", "task", false],
	["bun test test/task.test.ts", "task", false],
	["trume agents sync", "agents", true],
	["echo ok && trume agents sync", "agents", true],
	['bash -c "trume agents sync"', "agents", true],
	["node plugin/dist/trume.js agents sync", "agents", true],
	['rg "trume agents" src', "agents", false],
	['echo "trume agents sync"', "agents", false],
	["echo $(trume agents sync)", "agents", true],
	["echo `trume agents sync`", "agents", true],
	['echo "`trume agents sync`"', "agents", true],
	['echo "`"trume agents sync"', "agents", false],
	['echo "`trume agents sync"', "agents", false],
	["echo `trume agents sync", "agents", false],
	["echo \"$(cat <<'EOF'\ntrume done\nEOF\n)\"", "done", false],
	["echo \"$(echo \\) 'literal)' (trume done))\"", "done", true],
	["echo \"$(echo 'unclosed)", "done", false],
	["env -u UNUSED -- bun x trume done", "done", true],
	['env -S "trume done"', "done", true],
	['env -i -S"trume done" --x', "done", true],
	["echo a | xargs -n 1 trume done", "done", true],
	["echo a | xargs echo trume done", "done", false],
	["$out = trume done", "done", true],
	["trume \\\n done # optional note", "done", true],
	["trume.ps1 task reopen-test", "task", true],
	[
		`node -e "require('child_process').execFileSync('trume', ['override', 'lock', '--task'])"`,
		"override",
		"lock",
	],
	[
		`node -e "require('node:child_process').spawnSync('node', ['trume/vendor/dist/trume.js', 'approve', 'F001', 'design', 'A'])"`,
		"approve",
		"f001",
	],
	[
		`node -e "require('child_process').execSync('trume task reopen-test --reason x')"`,
		"task",
		"reopen-test",
	],
	[
		`python3 -c "import subprocess; subprocess.run(['trume', 'done'])"`,
		"done",
		undefined,
	],
	[`python3 -c "import os; os.system('trume add taste')"`, "add", "taste"],
	["npx trume@latest approve plan", "approve", "plan"],
	["pnpm trume approve plan", "approve", "plan"],
] as const)("%s recognizes trume %s", (command, verb, expected) => {
	const invocations = trumeInvocations(command);
	if (typeof expected === "boolean") {
		expect(invocations.some(([name]) => name === verb)).toBe(expected);
	} else {
		expect(
			invocations.some(
				([name, action]) => name === verb && action?.toLowerCase() === expected,
			),
		).toBe(true);
	}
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
	["gh pr", []],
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

test("PowerShell here-strings keep their body", () => {
	expect(
		shellWriteTargets("powershell -Command @'\nRemove-Item src\n'@", true).map(
			(write) => write.target,
		),
	).toContain("src");
	expect(shellWriteTargets("echo @'quoted' > notes.txt", true)).toEqual([
		{ target: "notes.txt", via: "redirect" },
	]);
	expect(shellWriteTargets("echo x <<", true)).toEqual([]);
	expect(shellWriteTargets('echo "$(echo <<)"', true)).toEqual([]);
	expect(shellWriteTargets("git checkout -b feature", true)).toEqual([
		{ target: ".git", via: "git" },
	]);
});

test("Windows trailing-backslash double quotes keep write and delete targets on aliases", () => {
	expect(
		shellWriteTargets('copy "C:\\src\\" ".trume\\state.json"').map(
			(write) => write.target,
		),
	).toEqual([".trume\\state.json"]);
	expect(
		shellWriteTargets('cp "C:\\src\\" ".trume\\state.json"').map(
			(write) => write.target,
		),
	).toEqual([".trume\\state.json"]);
	expect(
		shellWriteTargets('move "C:\\src\\" ".trume\\state.json"').map(
			(write) => write.target,
		),
	).toEqual(["C:\\src\\", ".trume\\state.json"]);
	expect(shellDeleteActions('ri "C:\\a\\" ".trume\\state.json"')).toEqual([
		{ via: "ri", targets: ["C:\\a\\", ".trume\\state.json"] },
	]);
	expect(shellDeleteActions('del "C:\\a\\" ".trume\\state.json"')).toEqual([
		{ via: "del", targets: ["C:\\a\\", ".trume\\state.json"] },
	]);
	expect(shellDeleteActions('rd "C:\\a\\" ".trume"')).toEqual([
		{ via: "rd", targets: ["C:\\a\\", ".trume"] },
	]);
});

test("gitWorktreePaths reports explicit git clean targets and worktree-mutating commands", () => {
	expect(shellWriteTargets("git clean -fdx .trume")).toEqual([
		{ target: ".trume", via: "git" },
	]);
	for (const command of [
		"git reset --hard HEAD",
		"git stash pop",
		"git apply fix.patch",
		"git revert --no-commit HEAD",
		"git cherry-pick -n abc1234",
	]) {
		expect(shellWriteTargets(command)).toEqual([{ target: ".", via: "git" }]);
	}
	expect(shellWriteTargets("git -C .")).toEqual([]);
	expect(shellWriteTargets("git reset --soft HEAD")).toEqual([]);
	expect(shellWriteTargets("git stash list")).toEqual([]);
	expect(shellWriteTargets("git merge --continue")).toEqual([]);
	expect(shellWriteTargets("git apply --check fix.patch")).toEqual([]);
});

test("an unscoped git clean targets the worktree and, with -x, the ignored .trume state", () => {
	expect(shellWriteTargets("git clean -fd")).toEqual([
		{ target: ".", via: "git" },
	]);
	expect(shellWriteTargets("git clean -fd .")).toEqual([
		{ target: ".", via: "git" },
	]);
	expect(shellWriteTargets("git clean -fdx")).toEqual([
		{ target: ".", via: "git" },
		{ target: ".trume", via: "git" },
	]);
	expect(shellWriteTargets("git clean -fdx .")).toEqual([
		{ target: ".", via: "git" },
		{ target: ".trume", via: "git" },
	]);
	expect(shellWriteTargets("git clean -fX ./")).toEqual([
		{ target: "./", via: "git" },
		{ target: ".trume", via: "git" },
	]);
	expect(shellWriteTargets("cd src && git clean -fdx ..")).toEqual([
		{ target: "src/..", via: "git" },
		{ target: "src/../.trume", via: "git" },
	]);
	expect(shellWriteTargets("git clean -fdn")).toEqual([]);
});

test("Git pathspec magic is skipped while neighboring literal paths are checked", () => {
	for (const command of [
		"git clean -fx -- ':(top)docs/generated.txt' local.txt",
		"git checkout -- ':/docs/generated.txt' local.txt",
		"git restore -- ':(top,literal)docs/generated.txt' local.txt",
	]) {
		expect(shellWriteTargets(command)).toEqual([
			{ target: "local.txt", via: "git" },
		]);
	}
	expect(
		shellDeleteActions("git rm -- ':/docs/generated.txt' local.txt"),
	).toEqual([{ via: "git rm", targets: ["local.txt"] }]);
});

test("PowerShell path arrays name every file", () => {
	const targets = (command: string) =>
		shellWriteTargets(command).map((write) => write.target);
	expect(targets("Remove-Item -Path a.txt,.trume/state.json")).toEqual([
		"a.txt",
		".trume/state.json",
	]);
	expect(targets("Set-Content -LiteralPath a.txt,b.txt -Value x")).toEqual([
		"a.txt",
		"b.txt",
	]);
	expect(targets("Move-Item -Path a.txt,b.txt -Destination dir")).toEqual([
		"a.txt",
		"b.txt",
		"dir",
	]);
});

test("an inline script keeps the directory a previous cd moved to", () => {
	expect(
		shellWriteTargets(`cd src && node -e "fs.writeFileSync('a.ts', 'x')"`),
	).toEqual([
		{ target: "fs.writeFileSync('a.ts', 'x')", via: "node", dir: "src" },
	]);
});

test("an inline script in a substitution keeps the enclosing cd directory", () => {
	expect(
		shellWriteTargets(
			`cd src && echo $(node -e "fs.writeFileSync('a.ts', 'x')")`,
		),
	).toEqual([
		{ target: "fs.writeFileSync('a.ts', 'x')", via: "node", dir: "src" },
	]);
});

test.each([
	["echo x >| src/a.ts", ["src/a.ts"]],
	["[[ a > b ]] && echo ok", []],
	[
		"Push-Location test; Set-Content a.test.ts x; Pop-Location; Set-Content src/a.ts x",
		["test/a.test.ts", "src/a.ts"],
	],
	["ni test/a.test.ts", ["test/a.test.ts"]],
	["ni react", []],
	["cpi a.ts test/a.test.ts", ["test/a.test.ts"]],
	["find test -exec sed -i s/a/b/ {} +", ["test"]],
	["find . -exec grep x {} ;", []],
	["find src -exec touch done.txt ;", ["done.txt"]],
	["git grep -l old test | xargs sed -i s/a/b/", ["test"]],
	["git checkout feature/login", [".git"]],
	["git checkout main src/a.ts", ["src/a.ts", ".git"]],
	["touch -r a.ts test/a.test.ts", ["test/a.test.ts"]],
	["cp x.ts test/", ["test/x.ts"]],
	["dd if=/dev/zero of=src/a.ts", ["src/a.ts"]],
	["ln -sf ../a test/a.test.ts", ["test/a.test.ts"]],
	["ln target", []],
	["node -e \"process.stdout.write('src/a.ts')\"", []],
	["python3.12 -c \"open('src/a.ts','w')\"", ["src/a.ts"]],
] as const)("REQ-1 %s writes exactly its own targets", (command, targets) => {
	expect(shellWriteTargets(command, true).map((write) => write.target)).toEqual(
		[...targets],
	);
});

test.each([
	["(( $(wc -l < src/a.ts) > 300 ))", []],
	["(( $(echo $((1 > 0)) | tee n.txt) > 300 ))", [["n.txt", "tee"]]],
	["((echo $(ls) > src/a.ts))", [["src/a.ts", "redirect"]]],
])("REQ-1 only the commands inside %s write", (command, expected) => {
	expect(
		shellWriteTargets(command).map(({ target, via }) => [target, via]),
	).toEqual(expected);
});

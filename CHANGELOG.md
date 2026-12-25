# Changelog

Each section lists what changed in one release, newest first. `trume upgrade` prints the sections between the project's old version and the new one.

## 1.0.8

### Fixed

- When the spec changes between two tasks, `trume next` asks for its review before the next task starts. Before, tasks went on from the unreviewed spec and only EVALUATE reported it, after all of them were done.
- When you add a requirement and the plan has no task for it, EVALUATE says to give it a task in the plan. Before, trume said to revert the edit, close the feature and run `trume revise`.
- When the spec changed but the plan still fits, trume says to add a line to the plan that says so. Before, `trume next` only repeated that the plan predates the spec.
- When an edited spec lost an approved Changelog row, trume names that row. Before, it asked for a new row even after one was added. This happened most with the row that trume adds for the chosen design.
- When tests are reopened and nobody edits them, the stop says that they are unchanged. Before, it said that no test file matches `paths.tests`.
- In a task worktree, the merge of the feature branch that trume asks for may use `git -C <path>`, `--no-edit` or `--quiet`, and `git merge --continue` works after a conflict. When trume refuses a longer command with this merge, it says to run the merge on its own. Before, trume refused all of these as edits of locked tests and said to fix the product code.
- When a parallel task takes in a changed spec or merged code after its review, trume says to call the implementer. Before, it said to stop again, and three such stops blocked the task.
- When somebody deletes the folder of a parallel task, the task can start again after ten minutes. Before, trume reported it as running for ever, and it held its files, a parallel slot and any plan change.
- When the plan changes while parallel tasks run, trume starts no further task until the new plan is approved. Before, it said to finish the running tasks and offered the next task of the old plan in the same message.

## 1.0.7

### Fixed

- While a task waits after two failed reviews, the next task can edit test files that existed before. Before, trume kept every test file locked for the waiting task, so a next task that extends an existing test file could not get through TEST. The tests that the waiting task wrote stay locked.
- When one of those tests changes while the next task is in TEST, the stop asks for the locked version and the guard lets it be put back. Before, the changed version was locked without a word.
- When the last open task is blocked and you add a task to the plan or change another one, `trume next` takes the plan back to PLAN for approval. Before, it went on asking about the blocked task and never mentioned the new plan.
- `trume resume` for a blocked task says that a changed plan needs approval first. Before, it reported the task as back in CODE while every edit was still refused.
- A requirement written as `- **REQ-1**: …` gets the message to write it as `- REQ-1: …`. Before, trume asked to give it an ID that it already had.

## 1.0.6

### Fixed

- In a repository with more than about 100,000 files, or one where `git status` takes longer than five seconds, a stop no longer fails with "Git could not list the checkout's files".
- A Git warning no longer counts as output. Before, a line-ending warning showed up in the list of conflicting files, and a tag with the name of a task branch made its commit look changed. File names with accents are readable in that list.
- A hook killed right after it took the lock, or whose process ID went to another program, no longer blocks every later prompt with `could not lock .trume/state.json`.
- A command that Codex 0.180 runs in a folder outside the project, or that Antigravity runs in a subfolder, is checked against the right project files. Before, such a command could change locked tests.
- The Delivery section accepts a sentence that contains `|`, and the Decisions section accepts text above its table.
- The reviewer, debugger and docs-manager agents may run `trume docs read <file>` and `trume inputs changed`, which only read.
- A feature that goes on after `.trume` was lost can pass Evaluate again. Before, Evaluate reported every planned TC of the reviewed tasks as an unknown ID.
- A locked test file that changed can be put back. Before, the stop asked the agent to restore it and the guard refused the write.
- After a failed review, a stop with unchanged product code says so once. Before, the next review ran on the same code, failed again and blocked the task.
- When the checks fail three times, the agent is told to report it and ask for direction. Before, the third stop went through without a word, so the agent could report failing work as done.
- A stop no longer sends the agent back without end when Evaluate has a problem and a merged worktree keeps files, or when a workspace repository cannot switch to the feature branch. Each is reported once.
- On Cursor, a feature no longer stands still after five stops. Cursor drops a stop hook's follow-up message after five in one conversation unless the hook says otherwise. Run `trume upgrade` to update `.cursor/hooks.json`.
- `trume next` says what the open work needs when nothing new can start: the step of the open task or feature (also in a task worktree), a missing baseline, or a stuck file. Before, it only pointed to `trume status`, which named the step of a task and not what to do. `trume status` says it too.
- When `trume/project.yaml` or `.trume/state.json` is broken, the agent is told to ask the user to run `trume doctor`. Before, it was told to fix the file or to run `trume status`, and trume blocked both.
- A wrong `mode`, `mainBranch`, `language` or `paths.source` in `trume/project.yaml` gets an error that lists what is allowed, not "must be a YAML map".
- In Migration mode, opening a feature before the baseline is approved asks for the baseline. Before, it offered an empty list of features.
- When you change the tasks of a plan while a task worktree is open, `trume next` says that the new plan waits for the open worktrees. Before, it went on with the old tasks without a word.
- A task that cannot merge because the spec, the test command or a file changed in the main checkout is told how to take that change.
- After you pause a feature, its red tests no longer block the next stop. The pause message names them and says how to keep them away from other work.
- When the tests of a task fail and its spec changed after the approval, the stop says how to open the tests again.
- A new session shows a blocked task and the feature to go on with. `trume next` shows the task a paused feature resumes in and, in a fresh clone, the features that are not finished.
- Messages about `trume/architecture.md`, a digest path, `commands.characterize` and a parity test say what exactly to change.

## 1.0.5

### Fixed

- After `.trume` is lost, or in a fresh clone, a feature that was renamed in the backlog goes on from its documents. Before, trume opened an empty spec under the new name.

## 1.0.4

### Fixed

- A finished task whose Files or checklist grew while it ran stays done when you add a task to the plan. Before, it started again and got blocked.
- A new requirement and its task can be added while the feature is in Evaluate. The feature goes back to SPEC for review, then to PLAN.
- "Squash and merge" counts as a yes to "Merge PR 42?", and questions about the merge method or the branch no longer cancel a yes.
- Cursor 3.22 and later: a reviewer's verdict is read from its transcript, because Cursor sends no summary. Before, every review failed and the task got blocked.
- Cursor: trume's own follow-up message no longer counts as the user's answer, and a window with several folders finds the project when it is not the first one.
- Antigravity: a background task that wakes the agent no longer counts as a new answer from the user, and an error in a prompt hook reaches the user.
- A hook that was killed no longer blocks every later prompt with `could not lock .trume/state.json`, and a second session waits for the first one.
- With `execution: multi`, a task that is last in the plan merges after you add another task behind it.
- With `tdd: shadow`, a workspace repo without a test command no longer blocks every stop, CODE moves on in `execution: multi`, and a task with code but no test file leaves TEST.
- After `.trume` is lost, or in a fresh clone, `trume feature Login` goes on with F001 instead of opening F002, and its reviewed tasks stay done. `trume revise F001` also works there, and for features that trume 1.0.2 closed.
- With `repos:` and `execution: multi`, two tasks can add to the same root test file, and a task that edits a document its merge does not deliver, such as `trume/glossary.md`, is told so before the merge.
- A task that restarts after a replan keeps its uncommitted red tests, and files that came with the feature branch no longer count as outside its scope.
- In `mode: inherit`, a characterization test file that two parallel tasks extended can verify its source again.
- A snapshot file that trume 1.0.2 locked no longer blocks a task when a passing run extends it.
- A review that is running while you upgrade is asked for once more, because the way trume fingerprints the code changed.

## 1.0.3

### Changed

- trume no longer guesses from the wording of a message whether the user wants a merge. The first `gh pr merge` of a pull request makes the agent ask "Merge PR 42?" once. On Yes it merges, and any other answer leaves the pull request open. Each pull request needs its own yes, and a workspace names the repo with `-R`.
- Jest and Vitest snapshot files (`*.snap`) are no longer locked with the tests, because a passing run adds new entries to them. Their changes show in the review diff.

### Fixed

- A plan that you change between tasks goes back to PLAN for approval, so added and changed tasks run. Finished tasks stay done.
- `trume revise` works after a quick fix, and `trume revise F001` reopens a feature that was closed earlier.
- With `tdd: shadow` or `trume override tdd`, a task moves on through its steps instead of staying in TEST. It needs no failing run first.
- In `mode: inherit`, trume says how to accept an inherited file that changed without a verified test, and the guard allows stack files such as `package.json` while the test runner is being set up.
- Ticking the plan's checklist or running `trume feedback` during a review no longer discards the verdict.
- The delivery table accepts `passing`, links and emoji in its CI and PR cells, text around the table, and origins that use an SSH alias or `ssh.github.com`. A wrong row gets an answer each time it changes.
- The evaluation report lists assumptions whose source is written as `Assumed` or `assumed (default)`.
- A document review whose `Reviewed:` line has extra words asks for the plain path instead of being dropped.
- `trume status` names the baseline step that is still open.
- Resolving a task's merge conflict keeps the tests that a parallel task added to a shared file, and the guard allows `git merge <feature branch>` in the task's worktree.
- A task merge no longer overwrites or deletes a file that the main checkout ignores.
- A task merge that was interrupted after its commit can be completed. A task that copied a changed workspace root file from the main checkout can merge.
- Merged worktrees are removed in projects that ignore `.claude/`.
- Stopping the agent, or sending a message while it works, no longer counts as a failed attempt or drops the new message in Cursor and Antigravity. A subagent that was stopped finishes no step.
- A vendored install runs its Claude Code hooks on Windows without Git Bash. Run `trume upgrade` to update the hook commands.
- Input files whose accented names come from a Mac can be marked digested.
- The guard sees PowerShell here-strings piped to an interpreter and paths that start with `$PWD`. It allows reading a locked test with `encoding=`, deleting by name with `find`, stashing named files, and PowerShell drives such as `Env:`.
- TEST rejects a file in which Jest or Vitest finds no tests, and PHP and `node --test` files that cannot be parsed. It accepts a Maven failure that names only the class.
- Cursor on Windows: hooks accept a payload that starts with a byte order mark, and find the project when Cursor writes its folder as `/c:/project`.
- Cursor subagents can edit the files of their role, so `execution: multi` and the REFACTOR step work there.
- Approved baselines, designs and plans survive a checkout that only changes line endings, and an outdated plan stays outdated.
- The guard allows `mkdir -p` on a folder with locked tests, inline scripts that only read a locked test, and `(( $(wc -l < file) > 300 ))`.
- TEST accepts a syntax error that product code throws under Vitest and Jest, reads the output of monorepo runners that prefix each line, and rejects more test files that cannot be parsed.
- A reviewer's verdict counts when the subject names the task as `T01`, `F001-T01` or with its title.
- Git commands may take ten minutes and print 64 MB, so large checkouts, slow pre-commit hooks and merges of thousands of files work.
- Cleaning up a merged worktree finishes when a program on Windows had a file in it open.
- `trume docs read` no longer cuts a long document when its output goes to a pipe on Linux or macOS.
- The input index and source map accept paths as `trume inputs changed` prints them, plain text for escaped Word headings, and numbered lists. Nested headings in a digest must be mapped too.
- A spec may write `- None.` under a requirements heading.
- `trume init` skips folders it may not read when it looks for workspace repos.
- `install.ps1` works under the Restricted execution policy.

## 1.0.2

### Changed

- New projects count `*.spec.*`, `__tests__/`, `*_test.*`, `test_*.py` and `*.Tests/` as test files. Existing projects keep the `paths.tests` in their `project.yaml`.
- `gh pr merge` needs a request to merge. A message that only mentions a merge does not allow it, and a message that names a pull request allows only that one.
- A workspace task that edits a shared root file outside its Files is refused at merge, because the edit would be lost.

### Fixed

- Independent workspace tasks merge in any order when one of them adds or changes a file at the workspace root.
- Task merges keep planned parity evidence, feedback lines from both checkouts and agent files the user wrote.
- A task merge stops when the task's part of the plan also changed in the main checkout. A workspace merge that fails restores the parent's reports, plan, catalog and feedback.
- Restarting a task whose worktree was merged by an older trume no longer discards commits that never reached the feature branch.
- A paused feature keeps its ID after its documents are deleted.
- In a workspace, a commit made on the main branch after the feature started moves to the feature branch, and a reset is reported.
- A repo's saved test pass ends when a shared script at the workspace root changes.
- A test case ID that an earlier feature wrote in the same file no longer counts for the current task.
- TEST accepts a syntax error that product code throws at run time, and no longer takes a skipped test, a subtest heading or a pytest warning as a failure.
- Plans report tasks and requirement lists that trume cannot read. Notes such as `(new)` after a path in Files are ignored.
- A Stop that trume sends back keeps the user's request for the rest of the turn on every host.
- The guard follows `>|`, `Push-Location`, `ni`, `cpi`, `mi`, `dd`, `ln`, `find -exec` and `git grep -l | xargs`, and Cursor's Delete tool. It no longer reads a branch name as a file.
- `trume init` records the repository's main branch when it runs on a feature branch, and accepts repo folders with spaces.
- Relative remotes are cloned from the project root, also when init runs in a subfolder.
- Removing a host restores your `CLAUDE.md` or `AGENTS.md` as it was, and removes every copy of the trume block.
- A hook entry in the settings file that trume cannot read stops the install with the file's name.
- Switching to the plugin removes unchanged linked skills when `.trume/` is missing.
- An agy reviewer's report sent with `send_message` counts.
- Pull request links in the Delivery table may end with `/files` or an anchor.
- `gh pr merge` follows the whole message and the latest answer. It stays blocked when the user declines, keeps the merge or wants to be asked first.
- Design choices and migration cutover need an answer given after trume asked, as plan approval does. An answer to a question asked after the plan was presented can approve it.
- An agy Stop that continues the work and a Claude Code background task notification no longer count as a user turn.
- Cursor reviewer and implementer results are matched to the run that gave them, so a Cursor project can approve a spec.
- A reviewer's unreadable verdict line no longer lets a verdict quoted from an earlier review count. Document reviews count when the path is written with `./`, backslashes, an absolute path or a final period.
- TEST accepts a test that fails because an existing module does not export the new function yet, or because product code throws a JSON syntax error.
- TEST recognizes failing tests in the TAP output that `node --test` writes on Windows, and in folders with spaces, brackets or parentheses, such as `app/[id]/`.
- TEST no longer locks a test file that cannot be parsed, and no longer takes a pytest progress line or a vitest or jest log label as proof that a new test failed.
- Test locks, approved specs, plans, input digests and legacy evidence survive a line-ending change made by Git, for example after switching branches with `core.autocrlf`.
- A resumed feature accepts older tests that other work changed and committed during the pause, and leaves that work out of its review diff and scope warning.
- Returning to the last green code resets the count of failed stops.
- A green run counts when the project contains an untracked Git repository. A test command that leaves a background process running is judged by its exit code.
- The failure preview starts at the failing test, not at a passing test with "error" in its name.
- A task merge stops when a submodule or nested repository holds commits that exist only in the task worktree, and cleanup keeps such a worktree.
- Restarting a workspace task no longer overwrites documents edited in its workspace; trume names the files to move first.
- Files ignored by the workspace root's `.gitignore` are no longer reviewed, merged or reported as conflicts in task workspaces.
- A workspace task can merge after a repo it did not change catches up with the feature branch.
- A task can restart after its worktree folder was deleted by hand. Cleanup removes a workspace whose only difference is a document changed in the main checkout.
- On Windows, task workspaces accept a different casing of the drive letter or a repo path, cleanup recovers from a worktree folder that was still open, and state updates wait for a lock file that is being deleted.
- `install.sh` and `install.ps1` no longer report a missing `trume` command after a successful install.
- `trume init` and `trume upgrade` stop before writing when `CLAUDE.md` or `AGENTS.md` has an unpaired trume marker line, or when a file they rewrite is not UTF-8. Settings files with a BOM work.
- Changing the mode with `trume init --force --mode` replaces the baseline and keeps your other documents.
- Running `trume init` again offers the project's saved CLIs first and applies the one you pick. It ignores the placeholder test script that `npm init` writes.
- `trume upgrade` refreshes agent files from older releases that were never edited, and dropping a host removes them. Edited agent files stay. Dropping a host leaves hook files without a trume hook alone.
- `trume add taste` fails with a clear message when the project uses neither Claude Code nor Codex, and `trume status` names a damaged skill overlay and shows the rest.
- Features opened before layered plans use their own plan and spec templates even when the project has an overlay for them.
- The spec check reports requirements that are not bullets and `[NEEDS CLARIFICATION: …]` markers, and no longer calls an indented bullet that mentions a requirement, such as `- REQ-1 applies here too`, a duplicate.
- Input digests with CRLF line endings have every source heading checked, and system files such as `.DS_Store` no longer count as inputs.
- Migration parity accepts the pass marker when the test runner indents it.
- The guard no longer blocks a command because it misread the output of another command stored in a variable, such as `$p = Join-Path ...`, or because it deletes a temporary file through a variable or `~`.
- The guard checks every file a loop writes, globs and braces that match locked tests or protected files, PowerShell path lists without `-Path`, commands whose result is assigned to a variable, and the paths named to `grep -l` and `rg -l` when their output is a file list.
- The guard covers `perl -i`, `Rename-Item`, `Clear-Content`, `Tee-Object` and `[IO.File]::WriteAllText`.
- A `>` in shell arithmetic, or in most PowerShell strings that use `` `n ``, no longer counts as a file write. PowerShell variables that hold a path with spaces are read as one path.
- The guard is much faster on commands with long text.
- A command that an interrupted session authorized more than five minutes ago no longer blocks the same command in another session.
- Guard checks commands inside PowerShell blocks such as `try { }`, `Else { }` and `ForEach-Object { }`.
- Vietnamese refusals, "can't merge", "should we merge?" and refusals after the request ("merge #42? Not yet") no longer authorize `gh pr merge`.
- Guard checks commands run through `env -S` and `xargs`, including paths piped into `xargs`, `Remove-Item` or a shell.
- Guard follows paths held in variables, loops and `$_` when the same command line shows their value, including values set in a branch that may not run.
- agy-only projects record independent reviews and subagent runs. Run `trume upgrade` to install the updated agy hooks.
- agy tool calls that report an empty error count as successful, so answers to `ask_question` are recorded.
- RED ignores lines a test prints that look like a Bun file heading, such as `config.json:`.
- Reassigned migrations return revised tasks to TEST and keep evidence only for completed tasks whose scope still matches.
- Restarting a workspace task stops before overwriting unmerged component catalog edits.
- Single execution includes unplanned workspace-root code in review and scope warnings.
- Shell conditionals and loops respect operator-only trume commands.
- PowerShell writes and deletes check every named path even when spaces follow the commas.
- Reopening a task from an older feature preserves sibling evidence in shared test files.
- Reopening TEST rejects changes to planned files or dependencies that require replanning.
- Older worktrees can merge unchanged executable root files when both copies agree on content and executable bits.
- Changing execution mode cannot start a reserved task twice. Worktree merges require multi execution in both checkouts.
- agy file reads and direct searches of digested originals require a digest refresh.
- Guard resolves wrapped commands from the directory selected by `env -C` or `--chdir`.
- Recursive `rg` and `grep` searches can mention input paths in patterns and filters without triggering a digest refresh.
- Workspace review includes root files in single execution and rejects a pass if shared code changed after the diff was prepared.
- Resuming a parked task keeps its unplanned commits in the review diff and scope warning.
- RED checks the result under each Bun test heading, including filenames with spaces.
- Migration worktrees must match the current implementation plan and unit assignment. A return to PLAN releases the old reservations.
- Changing workspace-root product files invalidates migration cutover approval.
- Reopening a task from Evaluate preserves other tasks' test evidence, accepts assertion edits with unchanged IDs and picks up revised Test Plan outcomes.
- Workspace merges preserve executable permissions on new scripts and mode-only changes.
- Inherit accepts LF and CRLF checkouts of the same unchanged source for first-time characterization.
- `trume config test` shows help and rejects unsupported flags without saving them as test commands.
- Evaluate can reopen a named completed task to record fresh TEST evidence.
- Workspace review lists changed, added and deleted root files. Planned root product files merge back when each repository runs its own tests, and rollback restores a deleted script's permissions.
- RED accepts test names with spaces or brackets. `git checkout HEAD <path>` checks only the paths after the revision.
- Setting a root test command over per-repository commands needs a user turn, like replacing an existing command.
- Review invalidation clears the implementer's CODE evidence, so changed code needs a fresh implementer run.
- Recursive `rg` and `grep` over digested inputs need a digest refresh.
- Dropping a host keeps and reports customized agent files.
- A changed approved Test Plan outcome reminds once per version instead of on every Stop.
- Workspace review covers root scripts and test inputs. Merges carry planned architecture changes and root file deletions back to the parent, with conflict detection and rollback.
- Single execution refuses task worktrees before reserving files. Worktree merges and TEST revisions accept LF and CRLF copies of the same spec and supporting documents.
- Task completion, merges and Evaluate compare planned test cases with the approved outcomes, including edits that keep the same TC IDs.
- RED matches whole test filenames and stems. Task verification and Evaluate require a root test command or a command for every workspace repository.
- Merge requests that name a PR apply only to that target. Git checkout checks the first path for protected files and locked tests.
- Delivery requires a verifiable GitHub pull request and green CI for every row, including links with a trailing slash.
- Layered tasks list and check their TC IDs before locking tests. Evaluate recognizes separate TC files only when the task recorded them as evidence.
- Workspace merges compare parent test inputs with their original copies so task edits no longer look like parent changes.
- Workspace merges bring new and edited root test inputs back to the parent and preserve conflicting parent edits.
- Task workspaces include shared root files and DESIGN.md even when each repository runs its own tests.
- In single execution, the main agent can update the active plan alongside the spec during REVIEW before reopening TEST.
- Resuming a blocked task keeps its test locks separate from those of another blocked task.
- Resumed tasks keep their own commits and pending edits in review while excluding intervening work from other tasks.
- Cleanup removes numbered replacement workspaces, their child worktrees, task branches and locks.
- Reopened task branches can follow a squash or rebase merge. New locks record the delivered commits so later work stays protected.
- Workspace commits made on a default branch between Stops move onto the feature branch or produce a warning if switching would leave them behind.
- TEST and migration evaluation explain how to run workspace tests outside the configured repositories.
- Literal `- changed:` and `- skipped:` fields in checklist descriptions no longer truncate edge cases or complete unticked items.
- Plans approved in Claude Code keep a single trume frontmatter block.
- Claude Code plan approval checks the same foundation, input mapping and migration evidence as Stop.
- Specs accept numbered, bold, ID-headed and multiline user stories and distinguish malformed sentences from missing acceptance criteria.
- Characterization markers recognize relative paths, backslashes, backticks and Windows casing while preserving the inventory path.
- Pausing an unfinished feature preserves its task, test locks and worktrees even without a backlog entry. Resume by name or with “continue”.
- Delivery checks recognize GitHub origins with credentials or SSH ports and Markdown code spans in the delivery table.
- Single-repository task merges reconcile shared catalogs and checklists and roll back if recording the merge fails.
- Reopening TEST refreshes revised checklists and test cases even when REQ IDs stay the same, and merging preserves them in the parent.
- Plan and branch reviews can finish without approving a pending spec, baseline or overlay.
- RED accepts a Bun module-load error that names the new test, even under a file heading.

### Tests

- The unlisted-feature resume scenario keeps its test command so PLAN can create the plan directory.
- Delivery and resume scenarios cover invalid repository paths, paused-feature discovery and the status hint.

## 1.0.1

### New

- trume supports Cursor and the Antigravity CLI (`agy`). Choose them with `trume init --cli`, which now takes `both` or a comma-separated list such as `claude,cursor,agy`. Cursor gets `.cursor/hooks.json` and `.cursor/agents/`. agy gets a `trume` group in `.agents/hooks.json` and `.agents/agents/`. Both read the shared `.agents/skills/` and `AGENTS.md`. The marketplace plugin stays for Claude Code and Codex only. See `docs/hosts.md` for what each host enforces.

### Changed

- When Cursor runs the Claude Code hooks it imports from `.claude/settings.json`, `trume hook claude` now exits without a decision, so Cursor's own trume hooks decide.
- Dropping Codex, Cursor or agy keeps the shared `.agents/skills/` copies and `AGENTS.md` block while another selected host reads them.
- The README is shorter and links to the guides in `docs/`. NOTICE states the mattpocock/skills MIT License in its own section.

## 1.0.0

### New

- trume is published on npm as `@anhtranhai835/trume`. Install it with `npm install -g @anhtranhai835/trume`. Pushing a version tag such as `v1.1.1` publishes that version to npm and creates its GitHub release. Commits without a tag publish nothing.
- Plan requires an edge test case for each REQ. TEST and REVIEW use the same checklist.
- New features need user approval of the current plan before implementation. Claude Code validates and saves the plan through its native Plan mode. Codex and Claude Code sessions using chat record the decision with `trume approve plan` in the user's answer turn.
- Feature specs include Problem and Examples. Plans add Product Review, Architecture, Program Design and a Test Plan with literal expectations. Tasks link the cases they own, and Evaluate checks those IDs in the feature's locked test files.
- Tasks that change components or data models schedule an update to `trume/architecture.md`. Task checklists record verified results and reasons for changed or skipped items.
- Green CODE opens REFACTOR for `code-simplifier`. Stop verifies the full suite and locked tests again before REVIEW.
- Ship and Release use `docs-manager` to identify documentation gaps after a feature merge.
- Added `domain-modeling` for glossary and ADR decisions, `prototype` for runnable design questions, and `wizard` for operator-only setup and cutover steps.

### Changed

- Updated the bundled guidance to mattpocock/skills 1.3.2. Plans agree on public test seams and verifiable slices. TDD traces the assigned REQs and TCs through locked tests. Debug starts with a failing reproduction, and Review checks the spec and repository standards against the same diff.

## 0.5.0-beta.5

### New

- New features go through Brainstorm between Research and Grill. Record two approaches, a recommendation and the decisions still open under `trume/01a-brainstorm/`.
- Brainstorm ends its Recommendation with the strongest objection to the chosen option. Grill states that objection when you pick the option and changes a recommendation only for new facts. Spec review flags a missing or token objection.
- When a REQ proves wrong during a task, the agent stops and asks you. After you agree, it updates the spec with a Changelog row and gets it reviewed and approved. If the tests are locked, the agent asks you to run `trume task reopen-test` in your terminal. It then makes the tests red before it changes code.
- Code review reports shallow modules in the diff as a smell, using the deletion test from `codebase-design`. It does not fail the review.
- TDD and code review load only the task's REQs, plan entry, glossary and touched code unless a REQ or finding needs more.

### Changed

- The bundled `brainstorm`, `plan`, `tdd` and `debug` skills now draw on mattpocock/skills and Andrej Karpathy's coding principles. The `tdd` skill traces tests both ways: each requirement gets a test, and each test cites its requirement with expected values taken from the spec. It also asks for the fewest tests that keep coverage at 100%.
- The unused `guard` gate and `trume override guard` are gone. Existing `gates.guard` settings are ignored, and the agent still waits for you to ask before merging a PR.
- Commit approved overlays under `trume/overlays/`. View history with `git log -p trume/overlays/<file>` and restore an older version with `git checkout <rev> -- trume/overlays/<file>`. `trume overlay rollback` restores the bundled version. Accessing an overlay or running `trume upgrade` migrates legacy files. The repository copy takes precedence when both exist, and `trume doctor` reports the legacy path to delete. Drafts, pending proposals, locks, skill signals and new skill lessons live in `.trume/`.
- `trume feedback` records a skill lesson only when its evidence starts with the path to an existing review report, escalation file or `.trume/last-test.log`. After a failed code review, the main agent's next prompt asks it to record a reusable rule as a skill lesson, or to fix the glossary, component catalog or an ADR when the issue is specific to the project.
- TEST and feature evaluation check the `REQ-n` mentions added by the feature's tasks. The evaluation report lists the locked test files that still contain those mentions. Features started before the upgrade keep their repository-wide scan.
- Older CLI versions cannot read runtime state written by this version.
- Trume no longer tracks context tokens or writes handoff files.
- The `trume approve` CLI checks the independent review against the current version of the spec, baseline or overlay draft when it records the approval.
- The Design step builds its three HTML options with taste-skill (`trume add taste`). The bundled `ui-craft` skill is gone. Another UI skill is used only when you name it in a prompt.
- The SIMPLIFY step and its `simplify:` setting are gone: a green CODE goes straight to REVIEW.
- Claude Code and Codex handle general filesystem and command permissions. Trume continues to protect workflow state, test locks, and task phases.
- Subagent models are configured in the host's agent files. Init and upgrade create missing role files and preserve existing ones. The project YAML model settings and the `trume agents sync` command have been retired.
- Drive the workflow with plain prompts. The CLI records the user turn when the agent records a decision. Use `init`, `upgrade`, and `doctor` directly. Task status is included in `trume status`, and `trume docs read --markdown` writes document copies.
- Sessions start with a compact workflow status. Stop shows a bounded test preview and saves the complete captured output in `.trume/last-test.log`. Skill listings and the first input-digest guidance use less context.
- `trume init` records the checked-out branch as `mainBranch` in `trume/project.yaml` (or per child repo in a workspace). That branch is protected alongside `main`, `master` and `origin/HEAD` so task worktrees do not merge into it.
- The user and agent now manage host configuration files and shell syntax outside trume's recognized path checks.
- Hooks no longer copy their payloads to `.trume/raw.jsonl`; Claude Code and Codex keep the full transcripts. Init and upgrade no longer migrate projects set up by 0.5.0-beta.3 or beta.4: run `trume init` again, and remove any trume permission rules left in `.claude/settings.json` or `.codex/rules/trume.rules` yourself.

### Fixed

- Plan checks source mappings for Docs and refreshed inputs in every feature. Convert PDFs and Word files to Markdown or list their headings in a digest. Map each page or heading in `source-map.md` using the original filename or its Markdown copy. Use `Whole document` for unheaded Markdown. Fenced examples and HTML comments do not count. Existing converted copies refresh from source bytes on the next `trume docs read --markdown`.
- Workspace task worktrees copy regular root test files for a root `commands.test` and keep edited copies during cleanup. Retargeting a shared test fixture symlink invalidates cached Stop results.
- Inherit records staged source additions. The backlog reads evaluation reports without opening artifact directories, and moving a directory respects file globs owned by other tasks.
- TEST ties failures to the current tests and configuration. Sync the revised spec and plan to a task worktree before reopening TEST, then make a fresh test edit. Files newly included by `paths.tests` need a baseline before edits can count as RED evidence. CODE runs every configured workspace suite before review. A changed spec or test configuration invalidates an earlier review.
- Resumed tasks respect parallel limits. Approve the updated baseline before revising a migration so it uses the current unit map. Feature revisions reopen tasks whose plan scope changed. Reopened worktrees preserve files left behind after a merge.
- Evaluate verifies the current test configuration and migration parity runs. Migration parity tests must print `TRUME_PARITY_PASS <project-relative test path>` after their assertions pass.
- Evaluate verifies Delivery rows with a GitHub PR using the `gh` CLI. Other PR links still require a commit that matches the current code.
- Task worktrees check the current spec and test configuration before merging and preserve edits made after a merge.
- Upgrades from v0.5.0-beta.2 resume SIMPLIFY and REVIEW without a saved fingerprint at CODE to prepare a fresh review diff. Matching Inherit baseline approvals stay valid and keep the baseline out of active feature reviews. Overlay drafts without a base hash need a fresh proposal.
- Revising a feature clears its completion markers in both backlog documents and preserves a valid Inherit or Migration baseline approval. The feature can resume by any listed name, and `trume done` confirms a pause after saving it. Migration baseline backlogs accept an optional final Status column.
- `trume doctor` names corrupt task lock and worktree state files and identifies stale task reservations without changing project files. It shows the resume command for blocked tasks in either execution mode, even when their escalation files are missing.
- Spec approvals that recorded only the spec hash in `v0.5.0-beta.2` remain valid while that hash matches.
- Paused backlog features can resume by name with their original task state and worktrees.
- When a feature resumes in TEST, trume refreshes the test baseline from disk and keeps the original baseline for files the task changed before pausing.
- In single execution, the main agent can edit the open feature's spec during TEST and REVIEW. Edits to an approved spec require fresh review and approval.
- Backlog entries with the same feature ID share completion status and dependencies, in the order the IDs first appear.
- An approved spec stays out of ship review in Evaluate. Editing the spec after approval makes it eligible for review again.
- TEST accepts in-place edits to a test file that the current feature already recorded for the requirement. Features started before v0.5.0-beta.2 upgrades can reuse a task's existing requirement marker in a changed test file. The edited tests still need a red run.
- `trume revise` keeps completed tasks whose checklist items are all ticked or have a `changed` or `skipped` reason. New tasks and tasks with unfinished checklist items enter TEST.
- When code changes after a task passes review, the task returns to CODE with a fresh review attempt counter.
- Closing a task or resuming a parked CODE or REVIEW task carries forward only the test locks for files the completed task changed.
- Tasks parked in TEST pick up completed test changes and their requirement counts before they resume.
- Pausing a feature relocks tests edited under a lock override and expires task-scoped overrides.
- `trume next` accepts locked-test edits made under an open or recently expired lock override.
- Inherit worktrees carry characterization proofs across Git's LF and CRLF checkout conversions.
- Parallel Inherit worktrees keep their verified characterization when a sibling merges a newer test.
- Migration baselines accept braces in completed prose and table cells, such as route parameters and JSON examples.
- The Plan skill points to the generated Migration parity files and the required legacy run entry.
- Inherit features can verify characterization tests during Evaluate.
- Migration asks for cutover approval after delivery records the shipped commit and green CI.
- Reopening TEST preserves characterization first verified during CODE.
- Migration baseline review rejects numerically duplicate backlog IDs such as `F001` and `F0001`.
- `trume doctor` shows how to recover when the runtime state file is unreadable or invalid.
- Starting the next task expires a task-scoped test lock override, records the expiry and locks the current versions of tests held by parked tasks.
- The workflow guide sends open quick fixes to the ship skill for closing after a merge. Features close through Evaluate.
- Evaluation reports stay delivery-pending until delivery checks pass and the feature closes.
- Starting a task preserves any current task that has locked tests or advanced past TEST.
- Reopening a workspace task reuses retained child worktrees and branches. Resuming a blocked task respects the parallel limit from either checkout.
- When startup status is unavailable, the session continues with a prompt to run `trume status`. Prompt records require a session ID.
- `gh pr merge` requires the current user message to ask for that merge, ignores phrases such as "merge conflict" or "merge commit", checks every merge in a command and rejects a PR number other than the one named.
- Hard workflow blocks (locked tests, read-only roles, task and phase freezes, blocked commands and PR gates) override confirmation prompts for `trume` files in the same command. Codex denial text for protected `trume` edits no longer suggests approving by reply.
- Agents cannot run `trume task start` while a feature is open, and `trume task reopen-test` refuses to reopen a finished task.
- Shell and write checks count unscoped `git clean` (including `.trume/` under `-x`/`-X`), PowerShell comma-separated `-Path`/`-LiteralPath` arrays, folder moves or deletes that touch another task's files, and reads or inline writes after `cd`. Inline writes follow the same REVIEW freeze as direct edits, allowing main-agent overlay drafts while keeping pending proposals blocked, and TEST allows creating the default test folder.
- Claude Code hooks load policy from the project directory even when a tool runs from another checkout, and a main session started with `--agent` keeps its user prompts instead of being treated as a child subagent while read-only roles stay enforced. Stack and foundation files stay writable through Plan while foundation checks still fail.
- Reviewer verdicts count only from a reviewer registered for the current review and task, implementer checks require a subagent started in the current CODE step, and reviewer reports are also read from handback tool calls.
- A passing review records a content snapshot of the reviewed code before the final check (including in projects nested below a Git root): edits made after review return the task to CODE, while staging, committing or retrying a merge conflict keeps the approval. Concurrent sessions no longer overwrite a newly started task.
- Stop binds a green test run and its review diff to the same checkout snapshot, rejects deleting an existing baseline test during TEST, drops a stale TEST failure if the task moved on, and counts repeated unstable Stops toward the retry limit.
- Workspace test caching keys each child repo on its own files and shared root test inputs, including declared ignored fixtures matching custom `paths.tests` globs while excluding built-in discovery globs so runner scratch output and environment folders do not invalidate runs. Sequential repo or package runs in Stop share one timeout.
- Pausing an open backlog feature keeps its active task, completed tasks, requirement evidence and any blocked Design escalation, and restores them when you resume the feature.
- Withdrawing an undigested original input file no longer blocks Plan, while remaining undigested originals still do.
- Editing Research, Brainstorm or Grill after spec approval requires a fresh spec review before Implement, while automatic design annotations in the spec keep the approval valid. A slower evaluation Stop no longer overwrites a closed feature's passing report.
- Revised specs can be reviewed in any open feature phase, and `trume approve` rejects a closed feature's spec. Blank feature or fix names are refused, a refused start keeps the existing task and advice, and `trume revise` refuses to run while a task is open.
- Migration cutover approval is bound to the evaluated target code in each repo, advancing a feature step clears any pending approval prompt so it does not leak into Evaluate, and an explicit `trume next` repeats unchanged Design, checklist and evaluation problems.
- `trume resume` rechecks task state under the lock, keeps every completed task's locked tests when resuming a parked task, and strips `F<n>-` prefixes regardless of case. Skill lessons recorded after a feature closes omit the closed feature ID.
- Task worktrees work for projects in a subdirectory of a Git repository. Workspace task merges copy every review report for the task and ignore another feature's merged lock.
- Merged worktree cleanup keeps user-owned agent files and unmerged task-local files under `trume/`, and checks ancestry against the recorded merge target before removing a checkout. When workspace task setup fails mid-way, every child repo already switched rolls back to its original branch or detached commit.
- Inherit mode keeps staged file deletions in the inventory on re-init and drops characterization proofs for removed files.
- Folder globs accept Windows backslash paths, `trume docs` keeps document names that differ only in case separate, and CRLF-only edits no longer reset overlay approvals or skill signals. Comment stripping and backlog closure skip fenced and inline code, `## Tasks` headings with trailing comments parse, and backlog bullets containing `|` are preserved.
- `install.sh` and `install.ps1` verify that the installed package provides a `trume` command instead of succeeding via an older shim on `PATH`.
- Switching to `link` through `trume init --install link` retires the vendored runtime and manifest, and switching away from `link` drops link-skill ignore lines.
- `trume init` keeps the recorded version when retaining an older vendored runtime, tolerates unreadable vendored `package.json` files, stops reporting an unchanged version file in dry runs, skips creating an empty `.claude/settings.json` in plugin mode, and exits with code 1 when plugin setup fails (exiting 0 when declined). `trume upgrade` writes the vendored `package.json` together with its manifest.
- Shell and write checks now follow `cd -`, `pushd` and `popd`, more shell and interpreter flags (`bash -ce`, `node -pe`/`--print`, `python3 -uc`), BSD `sed -i` backup suffixes, `git reset --hard`, project-root targets (`.`) and symlinked paths. Inline scripts after `cd` check locked tests, original inputs and `trume/FEEDBACK.md` from the tracked directory, and `trume config test --package` resolves package folder aliases consistently for authorization and config updates.
- Whole-worktree Git commands such as `git stash` are now blocked while hard test locks apply, including during REVIEW and when another task is parked. Main-agent overlay drafts stay writable through TEST, CODE and REVIEW, generated writable Claude agent files include `Skill`, and guards and docs now direct the agent to ask you to run `trume task reopen-test` in your terminal when locked tests must reopen.
- `trume approve spec` in Evaluate now refuses requirements that no test in the feature covers, directing you to revert the edit, close the feature and run `trume revise`. Inherit and Migration baselines can be re-approved while a feature is open, Design schedules `DESIGN.md` for the first UI task's CODE step and keeps pre-upgrade spec approvals in Plan, and an explicit `trume next` repeats the migration cutover approval prompt.
- Reopening a closed feature with `trume revise` marks it open in the backlog and audit log so pausing it keeps it resumable, and backlog status updates handle GFM tables without outer pipes. Initial input digest guidance appears only while undigested initial inputs remain in Research, Brainstorm or Grill, while edits to digested originals still show the refresh notice.
- Question answers keep the turn's prompt context, timestamp, allowed commands and digest session through the end of the turn, capping the prompt and answer separately so a long prompt does not drop the answer. Recording a document review in a fresh checkout creates `.trume/` before writing state.
- Entering CODE verifies both baseline and changed test hashes under the state lock, and stale CODE runs recheck the task, reopen count and lock hashes so they cannot overwrite a reopened TEST attempt. Implementer subagents stay tracked past the one-turn grace period (counting only for their own CODE run), and expiring a gate override relocks tests in the same state update so concurrently renewed overrides are kept.
- Monorepo package test selection includes Git-ignored declared test inputs in the session baseline so changing a shared ignored fixture runs the full suite, and broken symlinks are fingerprinted by their link target. Plan overlap checks match brace and character-class globs against concrete files by literal prefix so conflicting tasks do not run in parallel.
- Single-repo task worktree start and cleanup share the worktree lock, and nested-project cleanup inspects the full Git checkout with quoted path exclusions. Workspace cleanup checks each child branch against its recorded receiving branch (falling back safely if renamed or unreadable) before removing checkouts or branches, and workspace merges record each repo's feature branch tip even when another branch is checked out.
- Repo branch tracking follows detached `HEAD`, switches off the default branch before Stop and pre-existing feature branches without losing commits or raising false rewrite warnings. Characterizing inherited files sequentially in one shared test file refreshes earlier valid proofs so they stay intact.
- `trume feedback` saves and reads skill lessons in the parent checkout when run from a task worktree, and `trume status` and `trume doctor` ignore skill signals recorded before an approved skill overlay was applied. `trume upgrade` skips non-semver changelog headings such as `Unreleased`, and `trume init` still reports an earlier plugin install failure if you cancel a later host prompt.
- `trume approve spec` now refuses to run inside a task worktree (revise and approve the spec in the main checkout while affected worktree work pauses). In Evaluate, editing supporting documents (Research, Brainstorm or Grill) after approval keeps the feature open until they are restored or re-reviewed, and `trume approve spec` also refuses revisions that drop a requirement still referenced by the feature's scoped tests.
- Workspace evaluation reconciles repo branches in both Stop and `trume next`, rerunning evaluation if reconciliation moves a repo to different code and keeping rewritten-history warnings even when reading a delivery report fails. Moving local edits onto an existing feature branch keeps the repo's watched baseline so Delivery still counts commits on that branch.
- Shell checks now catch combined `sed` in-place flags (such as `-ri`, `-Ei` and `-ni`, including BSD backup suffixes) and `git clean` with `-x` or `-X` using ordinary paths to a worktree root (`.`, `./` or `..`) so ignored `.trume/` state stays protected.
- Glob patterns now support brace alternation (`{a,b}`) and character classes (`[...]`, `[!...]`), while literal paths containing brackets (such as `[id]` or `[user-id]` routes) still match themselves.
- Entering CODE compares the full test file set against the pre-run snapshot so tests added, edited or deleted mid-run are caught, and stale Stop runs in REVIEW or closing tasks recheck the task and phase under the state lock. Clearing a `lock` gate override now relocks tests inside the same state update.
- Single-repo worktree cleanup now checks merge ancestry against the recorded receiving branch before removing the checkout or branch and reports removal failures, matching workspace cleanup. Cleanup also skips ignored trume install folders alongside `.trume/` while continuing to keep user-owned ignored files and folders.
- `trume upgrade` and `trume init` add `Skill` only to unedited generated Claude role files, preserving edited files and printing a notice on how to add `Skill` when their `tools:` list omits it.
- In a multi-repo workspace, Design inspects and schedules `<ui-repo>/DESIGN.md` inside the repo that owns the UI. Answering multiple questions in one turn now replaces the previous answer while keeping the original user prompt.
- Stop reruns tests when a declared Git-ignored fixture changes, including fixtures matched by brace patterns or route folders such as `[id]`. Workspace test runs honor `paths.ignore`, so excluded reports can change without invalidating a passing run.
- With separate workspace test commands, TEST looks for the changed test in the failing output from its own repo. Tests removed from the configured scope leave the lock if the files still exist, and deleting a baseline test still blocks TEST.
- A Stop that began with no task open discards its result if a task or feature changes while tests run, so old output, retries and cached passes cannot carry into the new work.
- Merged worktree cleanup can skip generated folders whose paths Git would quote.
- Pausing a backlog feature keeps running task worktrees intact. Resuming restores their reservations and lets you restart tasks whose worktrees were removed.
- Resuming a task blocked in TEST preserves its original test and requirement baseline and refreshes only the locked tests added or edited by the task that just finished. Resuming from CODE or REVIEW keeps current test locks and leaves deleted tests unlocked.
- Workspace Delivery counts existing feature-branch commits from the point before the repo switched branches and includes repos with uncommitted code. A failed switch or rewritten-history warning keeps Evaluate from closing the feature on that check.
- Inherit baselines accept `DESIGN.md` in a child repo. Baseline approval happens in the main checkout, and agents in task worktrees hand off requirement revisions there and wait for the revised spec before asking you to reopen tests.
- The ship skill uses `trume done` for quick fixes, closes features through Evaluate and points agents to existing files for feedback evidence. Running `trume done` after a feature closes leaves it available for revision.
- Merge authorization and trume's protected file checks still apply when task and test-lock gates are lowered. An active hard workflow block can still stop a tool before a confirmation prompt.
- CODE tells the agent who can edit in the current execution mode. Grep checks the search location and uses its working directory when the tool omits a path.
- Task review retries ask for the task and verdict. A follow-up verdict counts after the reviewer identifies the task, and the hook uses only the latest handback turn.
- Plan keeps brace globs intact in task Files, and scope warnings recognize the same planned paths. Copying a task checklist keeps the next heading on its own line.
- An approved spec that drops Screens returns to Spec before Plan. An edited original with a mapped digest can wait for the user to request a refresh.
- Characterization reports remaining tests when a shared timeout ends and picks up where it left off. Quick-fix guidance directs the agent to run `trume done` after verification.
- Link and vendor skill copies point to the installed sibling skills. Switching to or from the plugin refreshes unedited generated agent files.
- Init and upgrade recognize incomplete vendor installs. When init replaces a vendored runtime, it retires obsolete managed files.
- Docs Research points to the input digests, backlog and source map. Research and init handle workspace repos that have yet to be cloned.
- Help for `trume init` and `trume add` works when workflow state is unreadable. Init lists an updated `.gitignore` once in dry-run output.
- Workspace tasks can open after a repo moves to its feature branch when trume was watching the default branch or detached `HEAD`.
- Task worktrees direct you back to the main checkout to close work, open a feature or start a fix.
- Windows can prune merged worktrees for nested projects with brackets in their folder names.
- A system gate override keeps user authorization, hard test locks and task phase checks in force throughout a tool call.
- Removing Screens from the approved spec clears the Design escalation when the feature returns to Spec.
- The agent can read undigested initial inputs during Plan when trume asks it to digest them.
- Re-running `trume init` after removing a host from `trume/project.yaml` retires that host's generated files and keeps user-owned files. Re-init also keeps an older vendored runtime when the installed hosts are unchanged.

## 0.5.0-beta.4

### New

- The Grill asks in rounds: every open decision whose prerequisites are settled goes out together, numbered, each with a recommended answer. A CLI with a question tool shows them as choices; others get numbered questions in chat.
- The Grill keeps a project glossary in `trume/glossary.md` and records hard-to-reverse decisions as ADRs in `trume/adr/`. Research, Spec, Plan, TDD and Review use the glossary terms, and Review flags names that conflict with it.
- New bundled skills: `codebase-design` (deep modules, seams, testable interfaces; Spec and Plan point to it), `writing-for-agents` (how to write skills, overlays and agent docs; `trume improve` uses it) and `to-questionnaire` (turns a question only someone else can answer into a document saved under `trume/questionnaires/`).

### Fixed

- Install scripts fail clearly when no `trume` command was installed, find the right binary on PowerShell for macOS and Linux, and compare folders without case or trailing-slash mistakes. `TRUME_REF` must be the `release` branch or a commit on it.
- `init` in an inherit workspace writes the inventory after cloning missing repos, strips credentials from recorded remotes, and keeps link or vendor installs it finds. `upgrade` prints only the versions between the old and new one.
- `trume approve` must run as its own command, so a document cannot change between review and approval in one shell line.
- A failing SIMPLIFY step counts as a retry and blocks after three Stops instead of looping. A rejected multi-mode simplification shows its reason.
- A closing task's tests cannot be unlocked with `trume task`. Reviewer and debugger runs may only use read-only trume commands.
- The shell parser reads heredoc and here-string bodies, `$'...'` strings, PowerShell paths ending in `\`, shell options that take a value, `sudo`, `doas`, `zsh`, `dash`, `deno eval` and `.ps1` wrappers. `git checkout` and `git restore` report the files they change.
- A document review never closes a code task, and it frees the task's subagent slot.
- An empty map in `project.yaml` (such as `commands:` with no lines) is treated as missing. `mode` must be idea, docs, inherit or migration.
- A task that went back to CODE after a failed review no longer resumes as review-blocked.
- Closing or expiring the `lock` gate relocks the tests first, including tests of parked tasks.
- Inherit: adding a red test to a characterization test file keeps its proof, a new inherited file can be characterized during CODE, and projects in a monorepo subfolder see their changed files.
- Codex events with `null` fields and Claude failure events with any tool input are accepted. Bedrock, Vertex and `[1m]` Claude model names match their configured model.
- Commands that Codex will not ask about (bypass mode, redirects, quoted names, subshells) are checked by the guard. Git Bash paths such as `/c/project` and `/tmp` resolve on Windows, and feature folder checks ignore case there.
- Reviewer and debugger subagents get the project's review overlay text instead of a command they cannot run. Review sessions count for skill signals.
- Repos record their base commit, merged tasks update `lastCommit`, and an untracked symlink no longer looks unstable.
- A red run whose assertion mentions `SyntaxError` or `Unexpected token` is not read as a syntax error.
- `trume revise` asks again about problems it already reminded the agent of. Outside migration mode, a named feature takes its own backlog number or skips the numbers the backlog reserves.
- The plan parser reads `- **Depends**: T01` and `* Depends:`. A story line such as `- As a result` stays inside its story. Parity records accept `None` and `N/A`.
- `trume docs read --heading "1. Scope"` finds escaped headings. An overlay of the ship skill no longer differs from its base in plugin installs.
- `status` and `doctor` show the escalation of a parked task. `trume resume` rejects a task ID from another feature.
- A `!trume` line inside a fenced code block in chat does not run.
- `trume -h` prints help. `trume feedback --help` prints usage instead of writing a note. `trume next foo` and `trume done foo` say they take no argument.

## 0.5.0-beta.3

### New

- One-line install: `install.sh` (macOS, Linux) and `install.ps1` (Windows) install the CLI from the `release` branch. They stop with a message when Node.js 22+ or Git is missing, warn when another `trume` comes first on `PATH`, and take `TRUME_REF` to pin a branch, tag or commit.
- `trume upgrade` prints this changelog for the versions the project skipped.
- Workspace teammates: `init` records each repo's `origin` URL as `remote` in `trume/project.yaml` and lists the repo folders in the workspace root's `.gitignore`, so the root can be its own Git repo. In a clone of that root, `trume init` clones each missing repo; a failed clone is reported, init exits with code 1, and a re-run retries only the missing repos.

### Changed

- Re-running `trume init` applies `--mode`, `--lang`, `--install` and `--execution` when you pass them. Settings you do not pass stay as saved. `trume upgrade --install plugin` points to `trume init --install plugin`.
- The next backlog feature also comes from `## Feature Backlog` in `baseline.md`. A feature with a passing evaluation report counts as closed, also on a fresh clone. The input digest asks for a Status column in `backlog.md`.

### Fixed

- Guard follows `$(...)`, backticks and `cd` (also inside subshells), and catches `unlink`, pathlib writes and `cpSync`. Folder and glob owners match planned files. Grep in the inputs folder is guarded. NotebookEdit writes are checked.
- Closing, replacing or revising a feature drops its old task, escalation and advice. `resume` keeps the finished task's test locks. The layout migration moves parked tasks. `approvals.migrationCutover: false` is honored unless a deviation is cited.
- Code review diffs start at the task's base commit, so committed work stays in the review. Verdicts ignore fenced and quoted lines. Reverting a simplification restores a deleted folder. Snapshots skip git-ignored files.
- SubagentStart context reaches Claude Code subagents. An interrupted or failed turn ends the user turn. `improve` and `reject` are routed. Options without a value are rejected. `trume docs` rejects unknown flags and files that are not .docx or .pdf.
- New work never inherits an old task, and replacing an open fix drops its task.
- `init` rejects missing, flag-shaped and repeated option values.
- The workspace suite fingerprint is recorded at SessionStart.
- A closed task's test locks are released at Stop. A kept worktree from a closed feature no longer blocks new work.
- A document review stays apart from the task's code review.
- The shell parser sees commands inside subshells, groups and wrappers.
- Test snapshots include child repos that a workspace root repo ignores.

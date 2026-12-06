# Changelog

Each section lists what changed in one release, newest first. `trume upgrade` prints the sections between the project's old version and the new one.

## Unreleased

### New

- New features go through Brainstorm between Research and Grill. Record two approaches, a recommendation and the decisions still open under `trume/01a-brainstorm/`.
- Brainstorm ends its Recommendation with the strongest objection to the chosen option. Grill states that objection when you pick the option and changes a recommendation only for new facts. Spec review flags a missing or token objection.
- When a REQ proves wrong during a task, the agent stops and asks you. After you agree, it updates the spec with a Changelog row, gets it reviewed and approved, reopens the tests and makes them red before it changes code.
- Code review reports shallow modules in the diff as a smell, using the deletion test from `codebase-design`. It does not fail the review.
- TDD and code review load only the task's REQs, plan entry, glossary and touched code unless a REQ or finding needs more.

### Changed

- Commit approved overlays under `trume/overlays/`. View history with `git log -p trume/overlays/<file>` and restore an older version with `git checkout <rev> -- trume/overlays/<file>`. `trume overlay rollback` restores the bundled version. Accessing an overlay or running `trume upgrade` migrates legacy files. The repository copy takes precedence when both exist, and `trume doctor` reports the legacy path to delete. Drafts, pending proposals, locks, skill signals and new skill lessons live in `.trume/`.
- TEST and feature evaluation check the `REQ-n` mentions added by the feature's tasks. The evaluation report lists the locked test files that still contain those mentions. Features started before the upgrade keep their repository-wide scan.
- Older CLI versions cannot read runtime state written by this version.
- Trume no longer tracks context tokens or writes handoff files. Generated `CLAUDE.md` and `AGENTS.md` ask the agent to suggest a new chat once near 150,000 context tokens.
- The `trume approve` CLI checks the independent review against the current version of the spec, baseline or overlay draft when it records the approval.
- The Design step builds its three HTML options with taste-skill (`trume add taste`). The bundled `ui-craft` skill is gone. Another UI skill is used only when you name it in a prompt.
- The SIMPLIFY step and its `simplify:` setting are gone: a green CODE goes straight to REVIEW. A task saved at SIMPLIFY resumes at CODE.
- Claude Code and Codex handle general filesystem and command permissions. Init and upgrade retire trume's previously installed permission rules and preserve user-owned rules. Trume continues to protect workflow state, test locks, and task phases.
- Subagent models are configured in the host's agent files. Init and upgrade create missing role files and preserve existing ones. The project YAML model settings and the `trume agents sync` command have been retired.
- Drive the workflow with plain prompts. The CLI records the user turn when the agent records a decision. Use `init`, `upgrade`, and `doctor` directly. Task status is included in `trume status`, and `trume docs read --markdown` writes document copies.
- Sessions start with a compact workflow status. Stop shows a bounded test preview and saves the complete captured output in `.trume/last-test.log`. Skill listings and the first input-digest guidance use less context.

### Fixed

- Evaluation reports stay delivery-pending until delivery checks pass and the feature closes.
- Starting a task preserves any current task that has locked tests or advanced past TEST.
- Reopening a workspace task reuses retained child worktrees and branches. Resuming a blocked task respects the parallel limit from either checkout.
- When startup status is unavailable, the session continues with a prompt to run `trume status`. Prompt records require a session ID.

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

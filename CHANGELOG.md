# Changelog

Each section lists what changed in one release, newest first. `trume upgrade` prints the sections between the project's old version and the new one.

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

---
name: ship
description: "Ship finished trume changes to GitHub with review, tests, a PR and green CI. Use during evaluation or when asked to ship. Merge only when the user explicitly asks."
argument-hint: "[--base <branch>] [--skip-tests] [--skip-review] [--no-watch] [--dry-run]"
---

# ship (trume)

Run `git` and `gh` yourself; keep only the lines you need from their output. `<base>` is `--base` or the remote default branch (`gh repo view --json defaultBranchRef -q .defaultBranchRef.name`). **Workspace** (`repos:` in `trume/project.yaml`): do steps 2–11 once per child repo that has uncommitted changes or commits not on `origin/<base>`, with `git -C <repo path>` / `gh` run in that folder; one PR per repo, each body naming the feature and the repo.

`--dry-run`: print exactly `trume ship dry-run` first, run only step 7, then list what each other step would do and stop.

1. **Preconditions**: `gh auth status` works, `origin` is a GitHub remote, and `trume status` shows no escalation or open task. Any of these fails → investigate the failure before shipping.
2. **Branch**: on `<base>`, create `trume/<feature folder>` (or `trume/ship-<YYYY-MM-DD>` with no feature); in a workspace keep the repo's `feat/<feature>` branch. Otherwise stay on the current branch.
3. **Sync**: `git fetch origin <base>`, then `git merge origin/<base> --no-edit`. A conflict → `git merge --abort`, list the files, STOP.
4. **Review the whole diff** (skip with `--skip-review`): a read-only, fresh-context `reviewer` subagent on `git diff origin/<base>...HEAD` plus uncommitted changes. Critical (wrong logic, data loss, security, races, broken contract, tests edited to pass) → fix and review again once; still there → ask the user per issue. Informational → PR body.
5. **Stage**: `git add` the changed files, but hold `.env*`, `*.pem`, `*.key` and files over 5 MB and ask the user about each. Scan `git diff --cached` for secrets (private keys, tokens like `ghp_`, `sk-`, `AKIA`, `xox`, passwords in URLs); a hit → STOP.
6. **Commit** with Conventional Commits (`type(scope): description`, no mention of AI): write the message to `<os temp>/trume-ship-commit.txt` and `git commit -F` it. Nothing to commit → go on.
7. **Checks**: run `commands.test`, `typecheck`, `lint`, `build` from `trume/project.yaml` (workspace: the repo's `commands.test` in its folder). `--skip-tests` skips only the test and adds "Tests: skipped by user." to the PR body. ✗ → fix with `trume:debug`, rerun.
8. **Version**: if `package.json`, `pyproject.toml` or `Cargo.toml` has a version, bump it from the commits since `origin/<base>`: fixes bump patch, features bump minor, and breaking changes bump major. Follow documented project policy when it specifies a different scheme. Add a `CHANGELOG.md`/`CHANGES.md` entry grouped Added/Changed/Fixed/Removed when that file exists. Commit `chore(release): <version>`, then rerun step 7 if code changed.
9. Check the branch, base, change scope, review findings and check results. Ask the user only if a genuine product or risk decision blocks delivery. An explicit user restriction on commit or push takes precedence.
10. **Push and PR**: `git push -u origin <branch>` (never force; if rejected, one `git pull --rebase origin <branch>`, rerun step 7, push again). Write the body from `references/pr-body.md`, then `gh pr create --base <base> --title "<title>" --body-file <file>`, or `gh pr edit` when the branch already has a PR. Link an issue named in the commits or branch (`Closes #n`).
11. **CI** (skip with `--no-watch`): `gh pr checks --watch --fail-fast`. ✗ → `gh run view <id> --log-failed`, find the root cause (`trume:debug`); a CI environment problem is reported, not fixed in code. Fix → steps 5–7, commit `fix: …`, push. At most 3 fix rounds, then STOP with the check name, what was tried and the log link.

For feature evaluation, summarize the implemented behavior under ## What Was Built and fill ## Delivery in `trume/07-evaluation/<Fxxx-slug>.md`. Add a Repository | Commit | Branch | PR | CI row for each shipped repo, using the exact commit with green CI and its PR URL. Stop for trume to close the feature, then give the user the report with its backlog line. For stand-alone shipping, give check results and PR URLs.

If this feature hit a workflow problem that is likely to repeat, record it with `trume feedback "skill:<skill> | cue: <what to notice> | lesson: <what to do instead> | evidence: <where it happened>"`. Otherwise record nothing.

### After the user asks to merge

Leave the PR open with green CI after shipping. When the user explicitly says to merge, such as “merge đi”, do the following yourself in that user turn.

1. Confirm the PR and its green CI. Run `gh pr merge <PR> --delete-branch` using the repository's default merge method. If gh requires a strategy flag, use the repository's configured method. Wait for the PR to be merged if it enters a merge queue.
2. Verify the PR branch is deleted. Switch to the default branch and pull it. In a workspace complete these steps in each shipped repo.
3. From the project root, run `trume done` if the feature is still open. Report the merge commit from `gh pr view <PR> --json mergeCommit -q .mergeCommit.oid` in one line.

Never approve PRs, enable auto-merge, force-push, close PRs, edit tests to make CI green, or directly edit `trume/project.yaml` or `.trume/`.

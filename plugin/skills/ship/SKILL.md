---
name: ship
description: "Ship trume changes to GitHub with review, tests, a PR, and green CI. Merge only when the user asks."
argument-hint: "[--base <branch>] [--skip-tests] [--skip-review] [--no-watch] [--dry-run]"
---

# ship (trume)

Run `git` and `gh` yourself; keep only the lines you need from their output. `<base>` is `--base` or the remote default branch (`gh repo view --json defaultBranchRef -q .defaultBranchRef.name`). **Workspace** (`repos:` in `trume/project.yaml`): do steps 2–11 once per child repo that has uncommitted changes or commits not on `origin/<base>`, with `git -C <repo path>` / `gh` run in that folder; one PR per repo, each body naming the feature and the repo.

`--dry-run`: print `Ship preview` first, run only step 7, then list what each other step would do and stop.

1. **Preconditions**: `gh auth status` works, `origin` is a GitHub remote, and `trume status` shows no escalation or open task. Any of these fails → investigate the failure before shipping.
2. **Branch**: on `<base>`, create `trume/<feature folder>` (or `trume/ship-<YYYY-MM-DD>` with no feature); in a workspace keep the repo's `feat/<feature>` branch. Otherwise stay on the current branch.
3. **Sync**: `git fetch origin <base>`, then `git merge origin/<base> --no-edit`. A conflict → `git merge --abort`, list the files, STOP.
4. **Review the whole diff** (skip with `--skip-review`): a read-only, fresh-context `reviewer` subagent on `git diff origin/<base>...HEAD` plus uncommitted changes. Critical (wrong logic, data loss, security, races, broken contract, tests edited to pass) → fix and review again once; still there → ask the user per issue. Informational → PR body.
5. **Stage**: `git add` the changed files, but hold `.env*`, `*.pem`, `*.key` and files over 5 MB and ask the user about each. Scan `git diff --cached` for secrets (private keys, tokens like `ghp_`, `sk-`, `AKIA`, `xox`, passwords in URLs); a hit → STOP.
6. **Commit** with Conventional Commits (`type(scope): description`, no mention of AI): write the message to `<os temp>/trume-ship-commit.txt` and `git commit -F` it. Nothing to commit → go on.
7. **Checks**: run `commands.test`, `typecheck`, `lint`, `build` from `trume/project.yaml` (workspace: the repo's `commands.test` in its folder). `--skip-tests` skips only the test and adds "Tests: skipped by user." to the PR body. ✗ → fix with `trume:debug`, rerun.
8. **Version**: if `package.json`, `pyproject.toml` or `Cargo.toml` has a version, bump it from the commits since `origin/<base>`: fixes bump patch, features bump minor, and breaking changes bump major. Follow documented project policy when it specifies a different scheme. Add a `CHANGELOG.md`/`CHANGES.md` entry grouped Added/Changed/Fixed/Removed when that file exists. Commit `chore(release): <version>`, then rerun step 7 if code changed.
9. Check the branch, base, change scope, review findings and check results. Ask the user only if a genuine product or risk decision blocks delivery. An explicit user restriction on commit or push takes precedence.
10. **Publish and verify.** Follow [the PR and CI procedure](references/publish-and-check-ci.md). Wait for green CI on the shipped commit unless the user requests otherwise.

For feature evaluation, summarize the implemented behavior under ## What Was Built and fill ## Delivery in `trume/07-evaluation/<Fxxx-slug>.md`. Add a Repository | Commit | Branch | PR | CI row for each shipped repo. Use the PR from that repository, its head branch, and the exact head commit with passing checks. Evaluate verifies the recorded values through `gh`. Stop to continue evaluation. If trume asks for migration cutover approval, get the user's decision before the feature closes. After closure, give the user the report with its backlog line. For stand-alone shipping, give check results and PR URLs.

If this feature hit a workflow problem that is likely to repeat, record it with `trume feedback "skill:<skill> | cue: <what to notice> | lesson: <what to do instead> | evidence: <project-relative path to a review report, escalation file, or .trume/last-test.log>"`. The evidence path must point to an existing file.

### After the user asks to merge

Leave the PR open with green CI after shipping. When the user explicitly says to merge, such as “merge đi”, do the following yourself in that user turn.

1. Confirm the PR and its green CI. Run `gh pr merge <PR> --delete-branch` using the repository's default merge method. If gh requires a strategy flag, use the repository's configured method. Wait for the PR to be merged if it enters a merge queue.
2. Verify the PR branch is deleted. Switch to the default branch and pull it. In a workspace complete these steps in each shipped repo.
3. From the project root, run `trume done` only for an open quick fix. Features close through Evaluate. Get the merge SHA with `gh pr view <PR> --json mergeCommit -q .mergeCommit.oid`.
4. **Audit merged documentation.** For each confirmed feature merge, give a fresh read-only `docs-manager` the repo, merge SHA, merged changes (including the PR diff), feature spec and delivery record. Compare docs, README variants and CHANGELOG against the merged behavior. Check for existing release entries before proposing changes. Report the SHA and gaps with paths, evidence and suggested text, or the checked files and why no updates are needed. Leave the default branch untouched. Use a separate PR for authorized fixes.

Never approve PRs, enable auto-merge, force-push, close PRs, edit tests to make CI green, or directly edit `trume/project.yaml` or `.trume/`.

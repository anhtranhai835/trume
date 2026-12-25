# Workflow guide

## Work across two repositories

**1. Clone both repos into one folder.** Use an ordinary parent directory without its own `.git`. Replace `<api-url>` and `<web-url>` with your repository URLs.

```sh
mkdir workspace
cd workspace
git clone <api-url> api
git clone <web-url> web
```

**2. Initialize trume from the parent.**

```sh
trume init --mode idea --yes
```

Init shows the detected repo names in its preview and final output, including with `--yes`. Open `trume/project.yaml` and look for both paths under `repos`. Init discovers test commands from `package.json` scripts. For a repo whose command is missing, tell the agent its name and the command it should run in that folder, such as “Use `go test ./...` for the api repo.” The foundation requires either a top-level `commands.test` for the workspace or a test command for every repo.

```yaml
repos:
  api:
    path: api
    remote: https://github.com/acme/api.git
    commands:
      test: npm run test
  web:
    path: web
    remote: https://github.com/acme/web.git
    commands:
      test: npm run test
```

Init records each repo's `origin` URL as `remote` and lists the repo folders in the workspace root's `.gitignore`. To share the workspace, run `git init` in `workspace` after the first init and push it. A teammate clones it and runs `trume init` there: init clones each missing repo from its `remote`. If a clone fails, init reports it, continues and exits with code 1. Running `trume init` again retries only the missing repos.

**3. Check Stop behavior.** Start Claude Code or Codex in `workspace` and finish a read-only turn. Stop skips tests if the workspace still matches its session baseline. Change a tracked file in `api` and finish another turn. Stop runs the API tests and reuses the Web repo's last green result if its fingerprint still matches. If a fingerprint is unavailable, Stop runs the affected check. Evaluate runs the full workspace suite.

You can also place the clones one level deeper, such as `code/api` and `code/web`. Workspaces support `idea`, `docs`, `inherit`, and `migration` with `execution: single` or `execution: multi`. In multi mode, the orchestrator creates a workspace for each ready task and delegates it to an agent session there. When the task passes review, trume merges its changes into the affected feature branches. The `trume:ship` skill ships each changed child repo with git and gh, one PR per repo.

### Monorepo

Initialize trume at the root of the Git checkout and keep the full suite in `commands.test`. During the stack Grill, tell the agent each package path and test command, for example “Use `npm test` in `packages/web`.” The agent records it in `trume/project.yaml`.

```yaml
commands:
  test: npm test
packages:
  packages-web:
    path: packages/web
    commands:
      test: npm test
```

Package paths are relative to the root and cannot overlap. Use `packages` in a single checkout, or `repos` in a workspace. On a normal Stop, trume runs the selected tests from their package folders when every file changed in the session belongs to a package with a test. A change to a shared file or a package without a test triggers the full suite, as does an unavailable session baseline. Feature evaluation and task verification also use the full suite.

To include Git-ignored fixtures in the Stop fingerprint, add their paths or a fixture glob to `paths.tests` in `trume/project.yaml`. The built-in globs are used for test discovery. Use `paths.ignore` to exclude generated output that also matches a custom glob.

## Inherit an existing project

Run `trume init --mode inherit` from a Git checkout or workspace root with the existing source tracked. The agent maps the modules, commands, test results, and risks in `trume/00-baseline/baseline.md`. If the project has a UI, the agent also documents it in `DESIGN.md`. The agent has a separate reviewer check the baseline and backlog, approves them after a pass, and relays the notice. Changes to the approved documents require a new approval before opening the next feature.

Add a focused test command under `commands` in `trume/project.yaml`. The runner must execute the supplied file and fail when its tests fail. `paths.source` selects the inherited source paths. Test paths come from `paths.tests`.

```yaml
commands:
  characterize: node --test {test}
```

Before editing an inherited file, add a characterization test that asserts the behavior it has today and names the source in a comment such as `// trume-characterizes: lib/legacy.cjs`. trume runs the linked test on the pre-edit source when the agent stops. Once the test passes, the gate opens for that file in Feature and Quick Fix. In a Feature task, list inherited files explicitly in the plan and finish characterization before the normal red requirement-test step. If a linked test changes after an earlier verified edit, run it again against the committed source before making further edits. After pulling new commits, run `trume init --mode inherit` again: files that are clean at HEAD take their committed version as the new baseline, and files with uncommitted edits keep the old one.

In a workspace, use workspace-relative paths in `paths.source` and characterization comments, for example `// trume-characterizes: api/src/legacy.cjs`. You can add `characterize: node --test {test}` under a repo's `commands` to run its linked tests from that repo with repo-relative paths. Repos without their own command use the top-level `commands.characterize` from the workspace root with workspace-relative paths. Rerunning init checks each repo against its own HEAD.

## Migrate a legacy system in stages

Run `trume init --mode migration` in the target project. In `trume/project.yaml`, list legacy repositories the agent can inspect under the top-level `readOnly` key. Relative paths start at the project root. For example, `readOnly: ["../legacy-app"]` protects a sibling checkout from recognized write operations in both hosts.

1. Fill in the baseline and unit map under `trume/00-baseline/`. Assign each legacy unit to one backlog feature and record the legacy behavior in `legacy-semantics.md`. The agent has an independent reviewer check the inventory and approves the baseline after a pass.
2. Say which mapped feature to build. In `trume/06-implementation/<Fxxx-slug>/`, trume creates a parity evidence document for each unit. Run the legacy behavior and record its environment, steps and result before leaving Plan.
3. Run the same case against the target. Record the target result, automated test, cutover discussion and rollback procedure. After the parity assertions pass, have the test emit `TRUME_PARITY_PASS <project-relative test path>` in the configured suite's output. Use the same path in the evidence document, including the child repository folder in a workspace. For an intentional difference, cite an approved entry for that unit in `deviation-log.md`.
4. After evaluation passes, the agent ships the target and records the commit, PR and green CI. By default, the agent then explains the evidence and rollback for that delivered version and asks for your production cutover approval. With `approvals.migrationCutover: false`, trume can close the feature after delivery when no unit cites a deviation. Any cited deviation still requires your approval.

## Choose a UI design

An approved spec with `## Screens` enters Design before Plan. The workflow records the UI questions and uses the taste-skill plugin to create three HTML previews in `trume/04-design/<Fxxx-slug>/`. Set `ui.mockups` in `trume/project.yaml` to `browser` (default), `ascii`, `artifact`, or `ask`. Each mode keeps the same three HTML files. Artifact previews use local HTML links when the host lacks artifact support. Name another UI skill in your prompt if you want the agent to use it.

The agent shows the three options and asks you to choose in plain words. Reply with your choice, for example “I pick B,” or say that you reject all three. The agent records the choice in your answer turn and relays the notice. The selected HTML is the reference for UI tasks. If the reviewed spec or previews change before Plan finishes, the agent asks you to choose again.

After three rejections, trume records an escalation. Give the agent direction in a plain prompt to start a new round.

## Approve the plan

The spec records the problem and examples with concrete outcomes. After Spec and any Design choice, the agent drafts Product Review, Architecture, Program Design and Tasks, with a Test Plan that assigns cases to each requirement and task. Product Review links the spec and the chosen mock-up or spec examples. Architecture identifies existing code to reuse and schedules changes to `trume/architecture.md` when components or data models change.

In Claude Code, trume validates the draft before the native approval dialog and saves the approved text under `trume/05-plans/` when you accept it. In chat, the agent presents the current validated plan and records approval by running `trume approve plan` in your answer turn. You can give feedback and review a revised plan. Implementation starts once the plan matches the approved version.

In TEST, the agent writes the planned cases as locked tests with names such as `REQ-1 TC-1: returns the existing confirmation`. Review checks the literal outcomes, and Evaluate checks that every planned TC appears in the feature's locked tests. During implementation, the agent ticks checklist items as it verifies them and records reasons as `— changed:` or `— skipped:` when they apply. Features opened before the upgrade keep their original plan format and workflow.

## Verification on stop

Declare `commands.test` in `trume/project.yaml` so the `Stop` hook can run the tests. A workspace can use a test command for each repo instead. Remove the configured test commands to turn off ordinary Stop tests. `commands.timeout` is in seconds and defaults to 300. Both CLIs cap every hook at 600 seconds.

On an ordinary Stop, the hook skips the run when the Git fingerprint matches the session baseline or a cached green run. It runs checks after edits take the project to a fingerprint without a green result, or when it cannot read a fingerprint. Evaluate runs the full suite even when Stop can skip it.

The first two failures of each session block the stop and return up to 20 lines of failure output, with up to 200 characters per line. The complete captured output is saved to `.trume/last-test.log`. After the second failed Stop or a failed review, the main agent can call a read-only debugger. Its diagnosis goes to `.trume/advice.md`. The third failed Stop writes an escalation and has the agent tell you what fails. After that the session can stop. For feature tasks, look in `trume/06-implementation/<Fxxx-slug>/` for `<Txx>-escalation.md`. Standalone checks use `.trume/escalation.md`. Give the agent direction in a plain prompt and it resumes work. A code review blocks the task after two failures. The agent explains the failing requirements and continues independent tasks when available.

## Skill feedback

`trume status` and `trume doctor` flag a skill for review after 3 signals across at least 2 sessions. Set `skillSignals.minSignals` and `skillSignals.minSessions` in `trume/project.yaml` to change those thresholds. The counts come from trume's audit events for the current checkout. A terminal action without a session ID can add to the signal count.

Ask the agent to record where the workflow got stuck. It adds the entry to `trume/FEEDBACK.md`. Commit the file with your project so the team can review the feedback.

To record a skill lesson, use `trume feedback "skill:<id> | cue: <what to notice> | lesson: <what to do next time> | evidence: <project-relative path>"`. Start the evidence with the path to an existing review report under `.trume/reviews/` or the feature's implementation folder, a task or runtime escalation file, or `.trume/last-test.log`. You can add a note after the path. trume records the time and open feature and rejects an unknown skill, a missing field, or invalid evidence.

`trume status` and `trume doctor` flag a skill after 2 lessons from 2 different features, counting only lessons recorded since the skill's overlay was last approved. Lessons recorded outside a feature are not counted. Ask the agent to show the lessons and signals for a skill.

### Project overlays

Ask the agent to customize a skill or workflow template for this project. To undo it, ask the agent to restore the bundled version. The feature template IDs are `feature/research`, `feature/brainstorm`, `feature/grill`, `feature/spec`, `feature/plan`, `feature/design`, and `feature/grill-ui`. Project templates also include `architecture`, `workspace-readme`, `baseline/inherit`, `baseline/migration`, and `migration/unit-map`, `migration/legacy-semantics`, `migration/deviation-log`, and `migration/parity-evidence`.

Commit approved overlays in `trume/overlays/` so the project can share them. Task worktrees use the parent checkout's overlays. View history with `git log -p trume/overlays/<file>` and restore an older version with `git checkout <rev> -- trume/overlays/<file>`. `trume overlay rollback` restores the bundled version for future uses. Generated documents keep their contents.

The first read or write of a legacy overlay moves it from `.trume/overlays/` to `trume/overlays/`. `trume upgrade` moves the remaining overlays. When both copies exist, trume uses the repository copy and `trume doctor` shows which legacy file to delete. Drafts, pending proposals, locks, skill signals and new skill lessons stay in `.trume/`.

The first use after a plugin update rebases each changed asset with Git. A clean merge saves the new base and the merged overlay. A conflict leaves the saved overlay as it was and asks for a decision. Ask the agent to show the three versions before you decide which to keep.

### Improve a skill

Ask the agent to improve the skill or template in plain words. It reads the audit evidence, drafts the improvement and runs static scoring. A separate reviewer checks the draft. The agent fixes findings and approves the current draft after a pass, then relays the notice.

After skill approval, `trume status` shows the before and after signal rates and active session counts. For example, `Overlay skill tdd: better (2.00 → 1.50 signals/session over 2 → 2 sessions).`

## Per-task test lock (L2)

Ask the agent to start the task with its requirement IDs. It can report the current test lock and guide you through reopening the tests when an approved requirement changes.

- With no task open, `trume` stays in its lightweight mode for quick fixes.
- In **PLAN**, consider 12 dimensions for each requirement, including input, state, authorization and timing. Include a Test Plan case for each REQ and record its edge coverage in an owning task, for example `- [ ] Edge REQ-1 [Input] submit an empty name => show a required-field error`. TEST turns the cases into assertions and REVIEW checks coverage.
- In the **TEST** step, the AI may only create or edit test files (per `paths.tests` in `trume/project.yaml`). New or edited test files must add mentions of the task's required `REQ-n` IDs. A feature task also blocks if it adds a mention of an ID missing from its spec. When the new tests fail as expected, `trume` takes SHA-256 fingerprints, locks the test files and pushes the AI on to the **CODE** step.
- In **CODE**, locked test edits and deletions are blocked at `PreToolUse` and checked again by hash at `Stop`. Once the suite is green, **REFACTOR** opens for `code-simplifier` in both modes. It simplifies the task's changes without changing behavior or explains why no edit helps. Stop rechecks locked tests and the full suite before independent **REVIEW** of the updated diff.
- If a REQ proves wrong during a task, the agent stops and asks you. After you agree, an agent in a task worktree hands the revision to the orchestrator in the main checkout and pauses affected work. In the main checkout, the agent updates the spec and its Changelog, gets the revision reviewed, and records approval. Once the task has the revised spec, the agent will ask you to run `trume task reopen-test --reason "REQ-n changed: <why>"` in your terminal if the tests are locked. The agent gets a valid red run for the revised REQ before changing code.

## Parallel tasks (`execution: multi`)

With `execution: multi` in `trume/project.yaml`, plan tasks run in parallel, each in its own git worktree and session. In the main checkout (on the feature branch, with everything committed), the agent opens a worktree per ready task.

The orchestrator starts a session in the printed folder for each independent ready task, up to `maxParallel` (default 3). The tester, implementer, code-simplifier and reviewer take their assigned steps in that workspace. Writing a file another running task owns is blocked (`.trume/locks.json` in the main checkout). When the independent reviewer passes the task, trume commits it and merges its `trume/<feature>-<task>` branch into the feature branch. If there is a conflict, trume aborts the merge and reports the files. The main checkout removes merged worktrees and evaluates the feature once every task is merged.

## Feature close report

Trume closes the feature after evaluation passes and the agent records delivery under `trume/07-evaluation/`. The report includes what was built, the test command and exit code, assumptions to check, input coverage, and the shipped commit, branch, PR and green CI. Its `REQ | Tests` table lists matching test files for each requirement and shows — for any gap. Evaluation checks the `REQ-n` mentions added by this feature's tasks that still exist in its locked test files. A missing test or an unknown ID in that evidence blocks evaluation. Features started before the upgrade keep their repository-wide requirement scan. The PR stays open until you say “merge”. The agent then merges it, deletes its branch and updates the default branch. After a confirmed merge, `docs-manager` checks docs, README variants and CHANGELOG and reports gaps without editing the default branch. Release covers merges made outside Ship. After closing, say “continue” to start the next unfinished feature in `trume/00-baseline/backlog.md`. To overrule a decision, say what should change. The agent revises the spec and Changelog first, then the tests and code.

Say “pause this feature” to save unfinished work, including the active task and its test locks. Its red tests stay in the checkout, so keep them in a Git stash while you do other work, and restore the stash before you resume. Use `trume feature <same name>` to resume it. “Continue” picks up the most recently paused feature outside the backlog first, then follows the open backlog entries.

In multi execution, each step has a fresh role agent and the orchestrator carries the plan and verdicts. Say “continue” in a new chat to resume open work.


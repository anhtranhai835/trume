```
████████╗██████╗ ██╗   ██╗███╗   ███╗███████╗    ╭────╮
╚══██╔══╝██╔══██╗██║   ██║████╗ ████║██╔════╝   ╱      ╲
   ██║   ██████╔╝██║   ██║██╔████╔██║█████╗     │      │
   ██║   ██╔══██╗██║   ██║██║╚██╔╝██║██╔══╝     ╲      ╱
   ██║   ██║  ██║╚██████╔╝██║ ╚═╝ ██║███████╗    ╰────╯╲
   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝     ╚═╝╚══════╝           ╲╲
hook-enforced spec + TDD for Claude Code and Codex
```

# trume

**English** · [Tiếng Việt](README.vi.md)

> A spec + TDD harness for Claude Code and Codex, kept on track by hooks. You set the direction and approve the plan. The agent implements it.

```text
research → brainstorm → grill → spec → [design] → plan → approve → implement → evaluate → close
                                                                   test → code → refactor → review
```

The trume Stop hook checks project changes when **Claude Code** or **Codex** tries to finish. It can reuse a matching green run, and a read-only turn can skip tests when trume can confirm the project is unchanged. If a test fails, the agent gets the failing output. For a feature, the agent gets an independent spec review and your plan approval, writes failing tests, and lets trume lock those tests while the implementation changes.

trume runs on **Node.js 22 or newer** and activates in projects with `trume/project.yaml`. Its Safety Guard protects trume's workflow files, runtime state and locked tests against recognized changes and logs hook events. Claude Code and Codex manage their own configuration and filesystem permissions. Configure role models in the corresponding host's agent files under `.claude/agents/` or `.codex/agents/`. Init and upgrade create missing trume agent files and preserve existing ones.

The agent can merge a pull request only when you ask in the current turn. Trume ignores the retired `gates.guard` setting in existing projects.

## Quick start

You need **Node.js 22+**, **Git**, and **Claude Code** or **Codex**.

**1. Install trume.** The package is not on npm yet, so the install script installs it from the `release` branch. It stops with a message when Node.js 22+ or Git is missing, and warns when another `trume` comes first on `PATH`.

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/anhtranhai835/trume/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/anhtranhai835/trume/main/install.ps1 | iex
```

Set `TRUME_REF` to the `release` branch (default) or a commit on it to pin a version. Or install the published package from npm:

```bash
npm install -g @anhtranhai835/trume
trume --version
```

**2. Set up the project.** Run init at the project root and pick with the arrow keys and Enter: the mode (`idea`, `docs`, `inherit` or `migration`), the language the agent talks in, the install mode (`link` or `vendor`), the CLIs, and One agent or Orchestrator. Init prints a one-line summary and asks `Set up trume here?`. You do not set the stack or test command: the agent asks about the stack in Grill and records the test command itself.

```bash
cd your-project
trume init
```

**3. Codex only: trust the hooks once.** Open Codex in the project, run `/hooks` and trust the trume hooks.

**4. Say what to build.** Open Claude Code or Codex at the project root and prompt, for example “Build outpatient reception.” If the prompt does not say what this session delivers, for whom and what is out of scope, the agent asks only the missing points. Research gathers evidence. Brainstorm compares at least two practical approaches, recommends one and records questions for Grill. The agent brings those questions to Grill in the same turn so you can settle the decisions. Brainstorm advances when its document is complete, with no separate approval.

**5. Answer the Grill and pick the UI when needed.** Design runs only when the approved spec has a `## Screens` section. Open each HTML option the agent prepares and reply with your pick.

**6. Approve the plan.** Review the product behavior, architecture changes, program design, tasks and proposed test cases together. Approve in Claude Code's Plan mode dialog or reply in chat on Codex. Claude Code also uses chat when native Plan mode is unavailable or you decline to enter it.

**7. Say “merge”.** The agent ships the feature, waits for green CI and completes the close report under `trume/07-evaluation/`. The PR stays open until you say “merge”. The agent then merges it, deletes the branch and suggests the next backlog feature. Say “continue” or “what’s next?” to pick up work in a new chat.

## Install trume

To build from a checkout of this repository instead:

```bash
bun install
bun run build
npm install -g ./plugin
```

| Project install | What the project gets | What teammates do |
| --- | --- | --- |
| **Link** (default) | Project hooks that call the global `trume` CLI and local skill copies ignored by Git | Install the CLI globally, then run `trume init` in the clone |
| **Vendor** | Project hooks, skill copies, and a bundled CLI in `trume/vendor/` | Install Node.js 22 or newer and open the clone |

## Everyday use

Say what you want in chat. For example, ask the agent to build a feature, fix a bug, continue, show the current status, or pause work. Use `trume init` for setup, `trume upgrade` for updates, and `trume doctor` in your terminal if the hooks or installation need troubleshooting.

## Start a project

Run `trume init` at the project root. Use the arrow keys and Enter to choose the workflow mode (`idea`, `docs`, `inherit`, or `migration`), conversation language, install mode, CLI and execution mode. Choose One agent or Orchestrator. Init previews the files before writing. After setup, it offers to remove any trume plugins it detects for the selected CLIs. If you keep a plugin enabled alongside a project install, update it to a release that supports install modes so it skips duplicate hook calls.

```bash
trume init --yes --install link
trume init --yes --install vendor
```

Use `--mode`, `--lang`, `--install`, `--cli claude|codex|both` and `--execution single|multi` to preset setup. Noninteractive runs default to `idea`, `English`, `link`, both CLIs and `single`. Init saves the CLI selection in `trume/project.yaml` and installs files for the chosen hosts. In a clone, init uses the saved settings and restores missing setup files. Projects without `clis` default to both.

Init creates all the stage folders and generates `trume/WORKFLOW.md` for the project's mode and execution setting. The session starts with the current step and the next action. If startup status is unavailable, the hook tells the agent to run `trume status`. The agent reads the workflow guide as needed. Features use the same ID and slug in every stage, for example `trume/01-research/F001-login.md`, `trume/03-specs/F001-login.md`, and `trume/05-plans/F001-login.md`. Feature task reviews and escalations are under `trume/06-implementation/<Fxxx-slug>/`.

For vendor mode, commit `trume/vendor/` and the files for each selected host with the project configuration. Commit `.claude/` and `CLAUDE.md` for Claude Code, or `.codex/`, `.agents/` and `AGENTS.md` for Codex. If an existing Git ignore rule covers the vendor bundle, add the bundled files explicitly with `git add -f trume/vendor/`. To run a CLI command in a vendor clone, use `node trume/vendor/dist/trume.js <command>` from the project root.

Open Claude Code or Codex and say what you want to build, for example “Start a feature: outpatient reception.” Say “continue” or “what’s next?” in your language to pick up existing work. The agent runs the workflow and uses a separate reviewer. Answer hard questions, pick a UI when needed and approve the plan before implementation. In Codex, trust the project, then run `/hooks` once and trust the trume hooks.

In Docs mode, put the baseline documents in `trume/00-baseline/sources/`. The agent can convert them to Markdown with page and heading citations.

In any mode, add requirements, designs and research documents to `trume/00-inputs/`. The agent digests them once at the start of the first feature, then uses the digests, backlog and source map under `trume/00-baseline/`. Status reports new and changed originals. Ask the agent in plain words to refresh them. The source map links every input heading to a backlog feature or records why it is out of scope. Feature specs cite the applicable rows.

New features go from Research through Brainstorm to Grill in the same turn. Idea projects and projects without source keep Research short. Brainstorm is saved as `trume/01a-brainstorm/Fxxx-slug.md`, using the same ID and slug as Research and the later phases. After an upgrade, features already at Grill or later can continue with their existing documents. If the architecture or test command is missing, the agent asks about the stack in Grill and configures the test runner before Plan.

### Upgrade a project

```bash
trume upgrade --dry-run
trume upgrade
trume upgrade --install vendor
trume upgrade --install link
trume upgrade --cli both
```

Run upgrade with the trume version you want the project to use. It refreshes trume's workflow manual, hooks, skills and agents, and updates the bundled runtime in vendor mode. When switching from vendor to link, stage the deleted runtime and skill files before opening a new session. The next session start or `trume init` recreates the now-ignored skill copies. After a global CLI update, link projects refresh their local skills on the next session start. Upgrade then prints the `CHANGELOG.md` sections for the versions the project skipped.

Commit `trume/version` with the project so clean checkouts know which version was last applied. For older projects without a version record, upgrade can show the available change history.

Use `trume upgrade --cli claude|codex|both` to change the saved selection. Upgrade also applies CLI selections edited directly in `trume/project.yaml`. Add `--dry-run` to see the files trume will write or remove. Dropping a CLI removes trume's generated files and leaves user-owned files in place.

### Install the marketplace plugin manually

Choose `trume init --install plugin` to use the marketplace plugin. Existing projects without an `install` field use this mode. In an interactive init, trume offers to install the plugin for the CLIs you choose. GitHub Actions publishes the built plugin to the `release` branch.

#### Claude Code

```bash
claude plugin marketplace add anhtranhai835/trume#release
claude plugin install trume@trume
```

Update to a new version:

```bash
claude plugin marketplace update trume
claude plugin update trume@trume
```

#### Codex

```bash
codex plugin marketplace add anhtranhai835/trume --ref release
codex plugin add trume@trume
```

Update to a new version:

```bash
codex plugin marketplace upgrade trume
codex plugin add trume@trume
```

> **Hook trust on Codex:**
> - After the first install, the plugin's hooks do not run until you open `codex` and approve them with `/hooks`.
> - Codex stores both `trusted_hash` (per hook command) and `trusted_content_hash` (per plugin folder content). So **every update that changes `dist/trume.js`**, even when `hooks-codex.json` stays the same, makes Codex refuse to run the hooks (`Failed`) until you open `/hooks` and trust them again.
> - For automated/headless runs (`codex exec`) in a controlled environment, you can pass `--dangerously-bypass-hook-trust`.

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

The first two failures of each session block the stop and return up to 20 lines of failure output, with up to 200 characters per line. The complete captured output is saved to `.trume/last-test.log`. After the second failed Stop or a failed review, the main agent can call a read-only debugger. Its diagnosis goes to `.trume/advice.md`. The third failed Stop lets the session stop and writes an escalation. For feature tasks, look in `trume/06-implementation/<Fxxx-slug>/` for `<Txx>-escalation.md`. Standalone checks use `.trume/escalation.md`. Give the agent direction in a plain prompt and it resumes work. A code review blocks the task after two failures. The agent explains the failing requirements and continues independent tasks when available.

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

Say “pause this feature” to pause unfinished work. Its backlog entry stays open and “continue” can pick it up again.

In multi execution, each step has a fresh role agent and the orchestrator carries the plan and verdicts. Say “continue” in a new chat to resume open work.

## Development and CI

The CLI entry point is `src/cli.ts`. Command handling lives in `src/cli/` and hook dispatch and guard target collection live in `src/hooks/`. Project setup and native agent files live in `src/install/`. Core workflow modules cover feature approvals and evaluation, task changes and locks, and worktree merging and cleanup. Skill and template overlay code lives in `src/overlays/`.

Run all automated verification on GitHub-hosted Actions runners. Push your working branch and wait for every check on the exact pushed commit SHA to pass. Development branches use `ci.yml` on Ubuntu by default. A push to `main` uses `release.yml` to run the same checks before publishing the plugin. You can follow a branch run from your terminal.

```bash
git push -u origin HEAD
gh run list --commit "$(git rev-parse HEAD)" --workflow ci.yml
gh run watch <run-id> --exit-status
```

CI typechecks, lints, and builds the plugin. It then runs the Bun test suite with two workers and checks the built plugin. A Node 22 smoke test checks the bundle inside and outside a trume project. For Windows coverage, open **Actions → CI → Run workflow** and select `windows-latest`.

### Releasing to npm

Set the new version in `plugin/package.json`, `plugin/.claude-plugin/plugin.json`, `plugin/.claude-plugin/marketplace.json` and `plugin/.codex-plugin/plugin.json`, rename `## Unreleased` in `CHANGELOG.md` to that version, and merge to `main`. Then push a matching tag from `main`:

```bash
git tag v1.1.1 && git push origin v1.1.1
```

`publish.yml` checks that the tag is on `main` and matches every version field, runs the full checks, publishes `@anhtranhai835/trume` to npm and creates the GitHub release. A version with a pre-release suffix such as `1.2.0-beta.1` goes to the `next` dist-tag. A push without a tag publishes nothing to npm.

---

## Credits

The bundled `brainstorm`, `codebase-design`, `debug`, `domain-modeling`, `grill`, `plan`, `prototype`, `research`, `review`, `ship`, `spec`, `tdd`, `to-questionnaire`, `wizard`, and `writing-for-agents` skills adapt mattpocock/skills 1.3.2 under the MIT License. [mattpocock/skills](https://github.com/mattpocock/skills) · [NOTICE](./NOTICE)

The coding rules in trume's agent guidance (think before coding, keep it simple, make surgical changes, define verifiable goals) follow **[Andrej Karpathy](https://x.com/karpathy)**'s observations on common LLM coding mistakes, restated in trume's own words.

---

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

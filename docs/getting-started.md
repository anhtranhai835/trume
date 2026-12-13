# Getting started

## Quick start

You need **Node.js 22+**, **Git**, and one of the supported hosts: **Claude Code**, **Codex**, **Cursor** or the **Antigravity CLI** (`agy`). See [Hosts](hosts.md) for what each one gets.

**1. Install trume.** Install the published package from npm, or use the install script, which installs it from the `release` branch. It stops with a message when Node.js 22+ or Git is missing, and warns when another `trume` comes first on `PATH`.

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/anhtranhai835/trume/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/anhtranhai835/trume/main/install.ps1 | iex
```

Set `TRUME_REF` to the `release` branch (default) or a commit on it to pin a version. Or install from npm:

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

**4. Say what to build.** Open your host at the project root and prompt, for example “Build outpatient reception.” If the prompt does not say what this session delivers, for whom and what is out of scope, the agent asks only the missing points. Research gathers evidence. Brainstorm compares at least two practical approaches, recommends one and records questions for Grill. The agent brings those questions to Grill in the same turn so you can settle the decisions. Brainstorm advances when its document is complete, with no separate approval.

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

Use `--mode`, `--lang`, `--install`, `--cli` and `--execution single|multi` to preset setup. `--cli` takes `both` (Claude Code and Codex) or a comma-separated list of `claude`, `codex`, `cursor` and `agy`, for example `--cli claude,cursor`. Noninteractive runs default to `idea`, `English`, `link`, both CLIs and `single`. Init saves the CLI selection in `trume/project.yaml` and installs files for the chosen hosts. In a clone, init uses the saved settings and restores missing setup files. Projects without `clis` default to both.

Init creates all the stage folders and generates `trume/WORKFLOW.md` for the project's mode and execution setting. The session starts with the current step and the next action. If startup status is unavailable, the hook tells the agent to run `trume status`. The agent reads the workflow guide as needed. Features use the same ID and slug in every stage, for example `trume/01-research/F001-login.md`, `trume/03-specs/F001-login.md`, and `trume/05-plans/F001-login.md`. Feature task reviews and escalations are under `trume/06-implementation/<Fxxx-slug>/`.

For vendor mode, commit `trume/vendor/` and the files for each selected host with the project configuration. Commit `.claude/` and `CLAUDE.md` for Claude Code, `.codex/`, `.agents/` and `AGENTS.md` for Codex, `.cursor/`, `.agents/` and `AGENTS.md` for Cursor, or `.agents/` and `AGENTS.md` for agy. If an existing Git ignore rule covers the vendor bundle, add the bundled files explicitly with `git add -f trume/vendor/`. To run a CLI command in a vendor clone, use `node trume/vendor/dist/trume.js <command>` from the project root.

Open your host and say what you want to build, for example “Start a feature: outpatient reception.” Say “continue” or “what’s next?” in your language to pick up existing work. The agent runs the workflow and uses a separate reviewer. Answer hard questions, pick a UI when needed and approve the plan before implementation. In Codex, trust the project, then run `/hooks` once and trust the trume hooks.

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

Use `trume upgrade --cli <hosts>` to change the saved selection. Upgrade also applies CLI selections edited directly in `trume/project.yaml`. Add `--dry-run` to see the files trume will write or remove. Dropping a CLI removes trume's generated files and leaves user-owned files in place.

### Install the marketplace plugin manually

Choose `trume init --install plugin` to use the marketplace plugin. The plugin is for Claude Code and Codex only; Cursor and agy use a link or vendor install. Existing projects without an `install` field use this mode. In an interactive init, trume offers to install the plugin for the CLIs you choose. GitHub Actions publishes the built plugin to the `release` branch.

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


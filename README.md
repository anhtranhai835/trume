```
████████╗██████╗ ██╗   ██╗███╗   ███╗███████╗    ╭────╮
╚══██╔══╝██╔══██╗██║   ██║████╗ ████║██╔════╝   ╱      ╲
   ██║   ██████╔╝██║   ██║██╔████╔██║█████╗     │      │
   ██║   ██╔══██╗██║   ██║██║╚██╔╝██║██╔══╝     ╲      ╱
   ██║   ██║  ██║╚██████╔╝██║ ╚═╝ ██║███████╗    ╰────╯╲
   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝     ╚═╝╚══════╝           ╲╲
hook-enforced spec + TDD for coding agents
```

# trume

[![npm](https://img.shields.io/npm/v/%40anhtranhai835%2Ftrume)](https://www.npmjs.com/package/@anhtranhai835/trume)

**English** · [Tiếng Việt](https://github.com/anhtranhai835/trume/blob/main/README.vi.md)

> A spec + TDD harness for coding agents, kept on track by hooks. You set the direction and approve the plan. The agent implements it.

```text
research → brainstorm → grill → spec → [design] → plan → approve → implement → evaluate → close
                                                                   test → code → refactor → review
```

trume works with **Claude Code**, **Codex**, **Cursor** and the **Antigravity CLI** (`agy`). Its hooks protect trume's workflow files and locked tests, and its Stop hook runs the tests before the agent finishes. Permission prompts, sandboxing and models stay with the host.

## Quick start

You need Node.js 22+ and Git.

```bash
npm install -g @anhtranhai835/trume
cd your-project
trume init                 # or: trume init --yes --cli claude,cursor
```

Open your host at the project root and say what to build, for example “Start a feature: outpatient reception.” In Codex, run `/hooks` once and trust the trume hooks.

## Documentation

| Guide | Covers |
| --- | --- |
| [Getting started](https://github.com/anhtranhai835/trume/blob/main/docs/getting-started.md) | Install, `trume init`, install modes, upgrade, marketplace plugin |
| [Hosts](https://github.com/anhtranhai835/trume/blob/main/docs/hosts.md) | Files per host, what each host enforces, Cursor and agy notes |
| [Workflow](https://github.com/anhtranhai835/trume/blob/main/docs/workflow.md) | Multi-repo, inherit, migration, UI design, plan approval, Stop checks, overlays, test lock, parallel tasks |
| [Development](https://github.com/anhtranhai835/trume/blob/main/docs/development.md) | Code layout, CI, releases to npm and GitHub Packages |
| [Changelog](https://github.com/anhtranhai835/trume/blob/main/CHANGELOG.md) | Changes per version |

## Third-party material

trume bundles skills adapted from **[mattpocock/skills](https://github.com/mattpocock/skills) 1.3.2**, Copyright (c) 2026 Matt Pocock, used under the **MIT License**. The adapted skills are `brainstorm`, `codebase-design`, `debug`, `domain-modeling`, `grill`, `plan`, `prototype`, `research`, `review`, `ship`, `spec`, `tdd`, `to-questionnaire`, `wizard` and `writing-for-agents`. The full MIT license text is in [NOTICE](https://github.com/anhtranhai835/trume/blob/main/NOTICE).

The coding rules in trume's agent guidance follow [Andrej Karpathy](https://x.com/karpathy)'s observations on common LLM coding mistakes, restated in trume's own words.

## License

trume is licensed under Apache-2.0. See [LICENSE](https://github.com/anhtranhai835/trume/blob/main/LICENSE) and [NOTICE](https://github.com/anhtranhai835/trume/blob/main/NOTICE). The MIT License above applies to the adapted mattpocock/skills material.

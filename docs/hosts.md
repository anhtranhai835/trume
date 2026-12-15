# Hosts

trume runs as hooks inside the agent host. Pick the hosts with `trume init --cli` (`both` means Claude Code and Codex, or give a comma-separated list such as `claude,cursor,agy`). Each host gets its own hook file, agent files and guide.

| Host | `--cli` | Hooks | Role agents | Skills | Guide |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `claude` | `.claude/settings.json` | `.claude/agents/*.md` | `.claude/skills/` | `CLAUDE.md` |
| Codex | `codex` | `.codex/hooks.json` | `.codex/agents/*.toml` | `.agents/skills/` | `AGENTS.md` |
| Cursor | `cursor` | `.cursor/hooks.json` | `.cursor/agents/*.md` | `.agents/skills/` | `AGENTS.md` |
| Antigravity CLI | `agy` | `.agents/hooks.json` (group `trume`) | `.agents/agents/*.md` | `.agents/skills/` | `AGENTS.md` |

Codex, Cursor and agy read the same `.agents/skills/` folder and `AGENTS.md`, so trume writes one copy. Dropping one of them keeps the shared files while another selected host still reads them.

The marketplace plugin (`--install plugin`) exists for Claude Code and Codex only. Use a link or vendor install for Cursor and agy.

## What each host enforces

trume adds only its own workflow checks: protected trume files, locked tests, task phases and review requirements. Permission prompts, sandboxing and model settings stay with the host.

| trume decision | Claude Code | Codex | Cursor | agy |
| --- | --- | --- | --- | --- |
| Ask before a tool call | asks | blocks with the reason | blocks with the reason | asks |
| Block a tool call | denies | denies | denies | denies |
| Session context | yes | yes | `sessionStart` | `SessionStart` |
| Context with each prompt | yes | yes | not available | before the first model call of a turn |
| Context after a tool call | yes | no | not available | not available |
| Keep working at Stop | yes | yes | follow-up message | `continue` |
| Subagent start and stop | yes | yes | yes | from `invoke_subagent` |
| Read-only roles | tool allowlist | trume blocks writes | `readonly: true` | tool allowlist |

Codex and Cursor do not honour "ask" from a pre-tool hook, so trume blocks and tells the agent to bring the question to you. Where a row says "not available", the host has no hook output for it and trume sends nothing there.

## Host notes

- **Cursor** also loads the Claude Code hooks in `.claude/settings.json`. When both hosts are selected, `trume hook claude` stays silent for Cursor's calls, and Cursor's own hooks in `.cursor/hooks.json` do the work. Cursor stops after five follow-up messages in a row by default (`loop_limit`).
- **agy** has no prompt hook. trume reads the last user input from `PreInvocation`, which runs before every model call, and treats the first call of a turn as the prompt. A subagent runs in its own conversation under the root one, so its Stop counts as a subagent stop. agy has no subagent start event: trume reads the agent type and the new conversation from the parent's `invoke_subagent` result, and the subagent's report from its own transcript.
- **Codex** runs hooks only after you trust them with `/hooks`. See [Getting started](getting-started.md).

## Sources

- Cursor hooks: <https://cursor.com/docs/hooks>
- Cursor subagents: <https://cursor.com/docs/subagents>
- Antigravity CLI hooks: <https://antigravity.google/docs/hooks>

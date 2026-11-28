---
name: handoff
description: "trume's session handoff: compress the current session into trume/handoff.md (at most 30 lines) so a fresh session continues the work. Use when trume asks for a handoff, a task is finished, or the context is getting long."
---

# Handoff (trume)

Write `trume/handoff.md` so a fresh agent can continue without this conversation. trume loads it into the next session automatically.

1. **At most 30 lines, in English**, with these sections:
   - `## Goal`: what the work is for, one or two lines.
   - `## Done`: what is finished and verified (tests, labs, commits).
   - `## Files`: files just edited, one line each with why.
   - `## Decisions`: settled decisions, including the user's choices.
   - `## Next`: the next concrete step, and any open question for the user.
   - `## Skills`: which trume skills the next session should use (e.g. `trume:tdd`, `trume:debug`).
2. Reference stage files by path, such as `trume/03-specs/<Fxxx-slug>.md`, `trume/05-plans/<Fxxx-slug>.md` and reviews under `trume/06-implementation/<Fxxx-slug>/`. Keep details in those files.
3. **Redact** secrets and personal data (keys, passwords, tokens, emails).
4. In single mode tell the user in one line to open a new chat and say “continue”, then stop. SessionStart and `trume:next` resume from the handoff. Carry Grill answers straight into Spec when advancing from Grill. In multi mode use fresh role agents at each step and keep the handoff with the plan and verdicts.

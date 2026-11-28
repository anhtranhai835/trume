---
name: next
description: "Resume trume work when the user says what's next, continue, or tiếp đi, or when a session opens with work in progress. Start the next backlog feature when no work is open."
---

# Continue (trume)

1. Run `trume status` from the project root.
2. Read `trume/WORKFLOW.md` and `trume/handoff.md` if there is a handoff. Follow the manual's step and skill table. Use the stage file it names.
3. Say where work stands and what you will do, in two lines.
4. Do it. Resume the open step with its skill. If no work is open, run `trume next` to open the first unfinished feature in `trume/00-baseline/backlog.md` at Research. If there is no next feature, say “Say what to build next.”

Use this project's skill names and run the commands yourself. Pause only for Grill questions, the UI pick or migration cutover. If trume asks for a handoff, use `trume:handoff`.

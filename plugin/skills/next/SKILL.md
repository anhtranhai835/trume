---
name: next
description: "Resume open trume work when the user says continue or asks what’s next. Start backlog work when nothing is open."
metadata:
  author: trume
  tags: [trume, resume]
---

# Continue (trume)

1. Use the session status. Run `trume status` from the project root when you need more detail.
2. Read `trume/WORKFLOW.md`. Follow the manual's step and skill table. Use the stage file it names.
3. Say where work stands and what you will do, in two lines.
4. Do it:
   - Resume the open step with its skill.
   - If no work is open, run `trume next` to open the first unfinished feature in `trume/00-baseline/backlog.md` at Research.
   - If there is no next feature, say “Say what to build next.”

Use this project's skill names and run the commands yourself. Pause for Grill questions, the UI pick, plan approval or migration cutover when the current step calls for it.

## Troubleshooting

- **`trume status` fails:** run it from the project root and report the error; never guess the open step.
- **`trume/WORKFLOW.md` is missing:** tell the user the project needs `trume init`; do not rebuild the manual by hand.
- **The open step waits on the user:** ask in plain words and stop until they answer.

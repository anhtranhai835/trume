---
name: prototype
description: "Use when a state, logic or UI question needs a runnable answer. Build a disposable prototype during Brainstorm, Grill or Design."
metadata:
  author: trume
  tags: [trume, prototyping]
---

# Prototype (trume)

State one question whose answer could change the design. Identify the observable result and a scenario that can distinguish the options. Read the project's glossary and relevant ADRs when present.

- For domain logic, state transitions or data shape, use [the logic demo](references/logic.md).
- For layout or interaction in context, use [the UI prototype](references/ui.md). During Design the phase still produces the three HTML previews and records the user's choice through `trume:design`.

Make the artifact clearly disposable and runnable with one command or a file open. Use in-memory synthetic data by default. If persistence is the question, use a disposable store. Focus on the observable state and skip production plumbing, abstractions and tests for the demo itself.

Keep scratch code outside the product and active task worktree. Use the feature's design folder for its governed Design previews. If the result needs a durable primary source, retain the scratch prototype on a separate `prototype/<slug>` branch and cite the commit, or cite the saved preview. Follow the host's permissions for the chosen location and publish a branch only when authorized.

Record the question, way to rerun it, observation, and decision in the current Brainstorm option, Grill decision, or Design record. Use the decision in Spec and Plan. Implement the approved behavior through `trume:tdd` with its REQ and TC coverage.

## Troubleshooting

- **The demo cannot tell the options apart:** change the scenario until each option predicts a different observable result.
- **The demo fails for reasons outside the question (setup, plumbing):** replace that part with in-memory data and rerun.
- **The answer needs real infrastructure:** say what the scratch prototype cannot show and keep the question open.
- **Scratch code landed in the task worktree:** move it out before the next phase.

<!-- Adapted from prototype in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

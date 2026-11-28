---
name: design
description: "Prepare three distinct UI options for an approved feature spec with a Screens section and help the user choose a reference for implementation."
---

# Design (trume)

In single mode prepare the options yourself. In multi mode delegate the previews to a fresh designer and present the checked results to the user.

1. Read the approved `trume/03-specs/<Fxxx-slug>.md`, especially `## Screens`, and inspect the project's existing UI, design system, and `DESIGN.md` if present.
2. Use `trume:grill` to settle the audience, devices, visual direction, references, and brand constraints. Fold unresolved details into the UI choice. Record the answers in `trume/04-design/<Fxxx-slug>/grill-ui.md`.
3. Propose three distinct approaches to layout, navigation, and hierarchy. Explain how each meets the screen requirements, and record the reasons under `## Directions`.
4. Build `option-a.html`, `option-b.html`, and `option-c.html` as standalone previews in the feature's design folder. Use synthetic content. Check responsiveness, keyboard access, and loading, empty, and error states.
5. Review each option with `references/ui-review.md` and add the findings under `## UI Review` in `trume/04-design/<Fxxx-slug>/design.md`. Fix every blocker.
6. Under `## Options`, write one bullet starting with `- A:`, `- B:`, or `- C:` for each option. Include the trade-off that would lead the user to reject it and any feedback they gave. Fill `## UI States` and record requested adjustments. Run `trume next` and present the options using the configured `ui.mockups` mode. Ask the user in plain words to pick A, B, C or reject. When they answer, run `trume approve design A|B|C|reject` yourself with their choice, relay the notice and run `trume next`.
7. If the user rejects all options, record their feedback and update the round in `grill-ui.md` before preparing three replacement previews. After the third rejection, tell the user about the escalation.

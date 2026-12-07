---
name: design
description: "At Design, ask UI questions and prepare three options for a spec with Screens. Use its modern web and UI review rules when building."
---

# Design (trume)

In single mode prepare the options yourself. In multi mode delegate the previews to a fresh designer and present the checked results to the user.

1. Read the approved `trume/03-specs/<Fxxx-slug>.md`, especially `## Screens`, and inspect the project's existing UI, design system, and `DESIGN.md` (or `<ui-repo>/DESIGN.md` in a multi-repo workspace) if present.
2. Grill the look and feel with `references/ui-grill.md` (purpose and feel, visual language, detail and limits), following `trume:grill`'s rules for asking and recording. Never start a preview from a vague brief. Record the visual brief under `## Answers` in `trume/04-design/<Fxxx-slug>/grill-ui.md`.
3. Propose three directions that differ in layout and navigation and in visual language (style family, type, color, density). Explain how each meets the screen requirements, and record them under `## Directions`.
4. Build `option-a.html`, `option-b.html`, and `option-c.html` as standalone previews in the feature's design folder. Set each option's tokens first. Build them with the taste-skill `design-taste-frontend` skill and `references/modern-web.md`. If taste-skill is missing, offer the user `trume add taste` and run it only after they agree (a newly installed plugin loads in a new chat; until then, follow `references/modern-web.md`). Use another UI skill only when the user names it in a prompt, and then use it alongside or instead of taste-skill as they say. Use realistic content of real length. Check 360px, 768px and 1440px widths, keyboard access, and loading, empty, and error states.
5. Review each option with `references/ui-review.md`, and add the findings under `## UI Review` in `trume/04-design/<Fxxx-slug>/design.md`. Fix every blocker and every generic-look finding.
6. Under `## Options`, write one bullet starting with `- A:`, `- B:`, or `- C:` for each option. Include the trade-off that would lead the user to reject it and any feedback they gave. Fill `## UI States` and record requested adjustments. Run `trume next` and present the options using the configured `ui.mockups` mode. Ask the user in plain words to pick A, B, C or reject. When they answer, run `trume approve design A|B|C|reject` yourself with their choice, relay the notice and run `trume next`.
7. If the user rejects all options, record their feedback and update the round in `grill-ui.md` before preparing three replacement previews. After the third rejection, tell the user about the escalation.

In Plan, include `DESIGN.md` (or `<ui-repo>/DESIGN.md` in the repo that owns the UI in a multi-repo workspace) in Files for the first UI task. In that task's CODE step, write the chosen option's tokens and rules into that `DESIGN.md` so later UI tasks merge and reuse the same values.

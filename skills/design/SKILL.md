---
name: design
description: "Use when a spec has Screens: at Design, ask UI questions and prepare three options. Apply its web and UI review rules when building."
metadata:
  author: trume
  tags: [trume, ui]
---

# Design (trume)

In single mode prepare the options yourself. In multi mode delegate the previews to a fresh designer and present the checked results to the user.

1. Read the approved `trume/03-specs/<Fxxx-slug>.md`, especially `## Screens`, and inspect the project's existing UI, design system, and `DESIGN.md` (or `<ui-repo>/DESIGN.md` in a multi-repo workspace) if present.
2. Grill the look and feel with `references/ui-grill.md` (purpose and feel, visual language, detail and limits), following `trume:grill`'s rules for asking and recording. Never start a preview from a vague brief. Record the visual brief under `## Answers` in `trume/04-design/<Fxxx-slug>/grill-ui.md`.
3. Propose three directions that differ in layout and navigation and in visual language (style family, type, color, density). Explain how each meets the screen requirements, and record them under `## Directions`.
4. Build `option-a.html`, `option-b.html`, and `option-c.html` as standalone previews in the feature's design folder. Set each option's tokens first. Use `references/modern-web.md` and apply `trume:prototype` if a runnable interaction could settle an open design question. Use realistic synthetic content of real length and in-memory interactions. Check 360px, 768px and 1440px widths, keyboard access, and loading, empty, and error states.
5. Review each option with `references/ui-review.md`, and add the findings under `## UI Review` in `trume/04-design/<Fxxx-slug>/design.md`. Fix every blocker and every generic-look finding.
6. Under `## Options`, write one bullet starting with `- A:`, `- B:`, or `- C:` for each option. Include the trade-off that would lead the user to reject it and any feedback they gave. Fill `## UI States` and record requested adjustments. Run `trume next` and present the options using the configured `ui.mockups` mode. Ask the user in plain words to pick A, B, C or reject. When they answer, run `trume approve design A|B|C|reject` yourself with their choice, relay the notice and run `trume next`.
7. If the user rejects all options, record their feedback and update the round in `grill-ui.md` before preparing three replacement previews. After the third rejection, tell the user about the escalation.

In Plan, include `DESIGN.md` (or `<ui-repo>/DESIGN.md` in the repo that owns the UI in a multi-repo workspace) in Files for the first UI task. In that task's CODE step, write the chosen option's tokens and rules into that `DESIGN.md` so later UI tasks merge and reuse the same values.

## Troubleshooting

- **The spec has no `## Screens`:** return to Spec to add them before preparing options.
- **The three options look alike:** vary layout, navigation and visual language, not only color, and rebuild before review.
- **A preview fails at 360px, with the keyboard, or in an empty or error state:** fix it before presenting the options.

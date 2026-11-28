---
name: ui-craft
description: "Design-director playbooks for frontend UI: plan a surface (shape), build a new visual world, and critique, audit, polish, bolder, quieter, distill, harden, onboard, animate, colorize, typeset, layout, delight, clarify, adapt or optimize an existing one, for web and native iOS/Android. Use in the trume Design step, when building or reviewing any UI, or when the user says a UI looks generic, bland, loud or unprofessional."
---

# UI craft (trume)

Work as a design director would: production-grade code, a clear point of view, a deep grasp of what the users need. Finish the job, scale ambition to the surface's mode, and verify by looking at the rendered result at the sizes it ships at.

**Inside trume:** the playbooks below come from a tool that ships its own launcher. trume does not bundle it, so skip every step that runs the `impeccable` launcher (`context`, `detect`, `signals`, `pin`, `live`, `generate`, hooks, doctor) and read `PRODUCT.md`, `DESIGN.md` and the feature's `trume/04-design/` files directly instead. Never download or install the launcher. In the Design step, `trume:design` owns the flow (grill, three options, the user's choice); use these playbooks for the content of each step.

1. **Pick the mode** from the surface, not the product: **Persuade** (landing, marketing, pricing: earn attention and action), **Operate** (app UI, dashboards, admin, tools: scanability and consistency first, brand in precise details), **Read** (docs, articles, help: structure for understanding), **Experience** (portfolios, galleries: the work leads). Details: `references/mode-persuade.md`, `references/mode-operate.md`, `references/mode-read.md`, `references/operate.md`.
2. **The brief wins.** Honor pinned aesthetics, fonts and palettes. Refinement keeps the incumbent identity; a redesign replaces the look but keeps product truth, content and function.
3. **Load the playbook** for the request:

| Need | Playbook |
| --- | --- |
| Plan UX/UI before code | `references/shape.md` |
| New surface or new visual world | `references/new-work.md` |
| Capture product context or the design system | `references/init.md`, `references/document.md`, `references/extract.md` |
| Review: UX heuristics with scores | `references/critique.md` |
| Review: a11y, performance, responsive | `references/audit.md` (native: `audit.native.md`) |
| Final pass before shipping | `references/polish.md` |
| Bland, loud or busy | `references/bolder.md`, `references/quieter.md`, `references/distill.md` |
| Type, color, spacing, motion | `references/typeset.md`, `references/colorize.md`, `references/layout.md`, `references/animate.md` |
| Personality, ambitious effects | `references/delight.md`, `references/overdrive.md` |
| Copy, edge cases, first run | `references/clarify.md`, `references/harden.md`, `references/onboard.md` |
| Devices, speed | `references/adapt.md` (native: `adapt.native.md`, `ios.md`, `android.md`), `references/optimize.md` |
| One component, data visuals | `references/component-review.md`, `references/visualize.md` |

4. **Before any UI edit**, even a small one, read `references/craft-floor.md`: the quality floor, the absolute bans and the reflexes no checker catches.
5. **Look at the result** at the shipped widths and fix what one look shows before looking again.

Playbooks adapted from impeccable (Apache-2.0, Paul Bakaus); see NOTICE.

---
name: spec
description: "Use when Grill is settled. Turn Research, Brainstorm and Grill decisions into numbered requirements for an independent spec review."
metadata:
  author: trume
  tags: [trume, requirements]
---

# Spec (trume)

Synthesize the decisions in `trume/02-grill/<Fxxx-slug>.md`. Use the project's own vocabulary: the terms of `trume/glossary.md` if it exists.

1. **Read** the matching Research, Brainstorm (when present) and Grill documents, plus the code and input digests they cite. Use the decided backlog and source map. Use the settled Grill decisions to resolve any open recommendation from Brainstorm.
2. **Seams.** Propose the highest public interface that exposes the behavior, preferring existing seams and ideally one per feature. Use `references/seams.md` and carry the proposed seams into Plan for the user's approval before TEST.
3. **Write** `trume/03-specs/<Fxxx-slug>.md` in English. Keep the template headings and their required markers.
   - `## Goal`: 1–3 sentences, from the user's point of view.
   - `## Problem` describes who is affected, what happens today and why it needs to change.
   - `## Requirements`: one line each, `- REQ-1: …`, unique ids, measurable. EARS style is recommended: read `references/ears.md`.
   - `## Examples` gives concrete inputs and literal expected results with REQ IDs. Use a CLI transcript, request and response, or the relevant screen and states. These examples supply expectations for the Test Plan.
   - `## Out of Scope`: what will not be built.
   - `## User Stories` gives the role, action and benefit. Give each story acceptance criteria that cite REQ IDs.
   - `## Interface Contracts` gives the interfaces exposed by this feature and those it requires from others.
   - `## Screens` applies to UI features. Name the affected screens and interactions. After the user selects a design, trume records the selected HTML link under `trume/04-design/<Fxxx-slug>/` and the reasons for the rejected options.
   - `## Definition of Done` is a checklist. Include matching screens to the approved design and using synthetic fixtures.
   - `## Changelog` uses Date, Change and Reason. Append a row for any change to requirements or any edit to an approved spec.
   - `## Decisions` carries the grill's ID | Decision | Choice | Alternatives | Why | Source table (user, doc, code or assumed). Cite the evidence for doc and code decisions.
   - `## Sources` cites the SRC-n rows from the source map covered by the feature, or says None.
   - `## Open Questions` must be empty (or `None.`). Resolve every `[NEEDS CLARIFICATION]` marker.
4. Make every REQ testable. The Plan will cite its ID and use its stated outcome in a test case. Scan `../tdd/references/edge-cases.md` for cases such as empty input, wrong roles and timeouts. Give each decided behavior its own REQ and put unsettled cases in `## Open Questions`.
5. Describe public interfaces and data shapes. Design them as deep modules at clear seams with `trume:codebase-design`. Keep the design link in Screens.
6. In multi mode delegate drafting to a fresh researcher. In either mode use a separate read-only reviewer with `trume:review`. Fix and re-review failures. After a pass for the current version, run `trume approve spec`, relay its notice and run `trume next`. Use `trume:design` for specs with Screens and `trume:plan` otherwise.
7. If the user overrules a closed feature decision in a plain prompt, run `trume revise` in that turn. Edit the spec first with a new Changelog row, get it reviewed again, then update the tests and code through TDD.

<!-- Synthesis and test seam guidance adapted from to-spec in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

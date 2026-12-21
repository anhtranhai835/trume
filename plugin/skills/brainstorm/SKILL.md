---
name: brainstorm
description: "Use when Research is done and a feature needs design options. Compare viable designs and hand unresolved choices to Grill."
metadata:
  author: trume
  tags: [trume, design-options]
---

# Brainstorm (trume)

Start with the matching Research document, relevant input digests, and the project's glossary and ADRs if present. In multi mode, the main agent asks a fresh researcher to draft the comparison and checks the result.

Write `trume/01a-brainstorm/<Fxxx-slug>.md` in English using the template headings.

1. In `## Outcome`, identify who needs the change, how they will recognize success, and the constraints all designs must meet.
2. Use `## Option A` and `## Option B` for two materially different designs. Sketch each from its caller's point of view. Use `trume:codebase-design` for interface alternatives and compare depth, locality, seam placement, dependencies and delivery cost. Cite evidence and label assumptions. Include a small change to the existing design when it can meet the outcome.
3. If a runnable experiment could settle a decision, use `trume:prototype`. Record the question, observed result and source with the option it informs. Carry the validated decision into Grill and Spec.
4. In `## Recommendation`, explain which trade-off you would accept and which new fact could change your choice. Treat unanswered product decisions as provisional. End with `**Strongest objection:**` and describe the concrete condition in which a reasonable opponent would choose differently. Include the strongest objection to the user's preferred option if it differs. Leave the rebuttal out of that paragraph.
5. In `## Questions for GRILL`, put each unresolved decision that could change scope, behavior or risk, with a suggested answer and reason. Use `None.` when all are settled. After checking the document, the main agent runs `trume next` and carries those questions into `trume:grill` in the same turn.

## Troubleshooting

- **No Research document:** run `trume:research` first; never compare designs without its evidence.
- **Only one design seems viable:** make Option B the smallest change to the existing design and show where it falls short of the outcome.
- **A comparison fails on a missing fact:** label the assumption and put the decision in `## Questions for GRILL` with a suggested answer.

<!-- Adapted from prototype and codebase-design in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

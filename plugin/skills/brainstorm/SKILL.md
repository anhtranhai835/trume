---
name: brainstorm
description: "Compare approaches for a feature after Research and prepare the decisions Grill needs to settle. Use in the BRAINSTORM step."
---

# Brainstorm (trume)

Read the matching Research document, relevant input digests, and any existing glossary or ADRs. Use the research to bound the options. In multi mode, the main agent delegates the comparison to a fresh researcher and checks the result. An assigned researcher writes the document and returns it for checking.

Write `trume/01a-brainstorm/<Fxxx-slug>.md` in English. For a small feature, a few sentences per option are enough.

1. Under `## Outcome`, name the users, the result they need, and the constraints any approach must satisfy.
2. Fill `## Option A` and `## Option B` with distinct, practical approaches. Compare their benefits, costs and risks on the same criteria. Cite the research evidence or mark an assumption. Use the smallest viable change or retaining existing behavior as an option when it fits. Add a third option only when it changes the decision.
3. Under `## Recommendation`, choose a direction and explain what makes it a better fit and what evidence would change your mind. Keep decisions that depend on a user answer provisional. End the section with a `**Strongest objection:**` paragraph: the best case against the recommended option, and against any option the user already favours, argued as its strongest opponent would, with the concrete condition under which the objection wins. Do not soften it or answer it away in the same paragraph.
4. Under `## Questions for GRILL`, list only the unresolved decisions that would materially change scope, behavior or risk. Give a recommended answer and reason for each. Write `None.` if the evidence settles them all.
5. The main agent runs `trume next` when checked and uses `trume:grill` to ask the questions in the same turn.

Adapted from the option-comparison guidance in [Superpowers Brainstorming](https://github.com/obra/superpowers/blob/main/skills/brainstorming/SKILL.md), see NOTICE.

---
name: domain-modeling
description: "Use when Grill or Spec uncovers conflicting terms, relationships, or decisions that need an ADR. Model the domain and record it."
metadata:
  author: trume
  tags: [trume, glossary]
---

# Domain modeling (trume)

Use `trume/glossary.md`, the relevant `trume/adr/` records and the code for the area under discussion. In a workspace, use bounded-area headings in the project glossary when the same word has different meanings. Create the glossary or ADR directory with its first entry.

1. Point out terms that conflict with the glossary and propose a precise term for each vague or overloaded one. Use concrete scenarios involving the affected relationships, including a boundary case, to check where each term applies.
2. Compare the proposed rule with the code. Surface contradictions and take unresolved behavior decisions to `trume:grill` before changing the model. The agreed language belongs in the spec and then in interface and test names.
3. Record settled terms as they emerge using [the glossary format](../grill/references/glossary-format.md). Keep it to domain definitions and relationships. Put required behavior in the spec and implementation choices in Plan or an ADR.
4. Use [the ADR format](../grill/references/adr-format.md) only when a choice is hard to reverse, surprising without context and the result of a real trade-off. When a decision changes, record the new rationale and the former approach before retiring the old ADR.

During GRILL, add the accepted decision and its source to the feature's Decisions table. If it changes an approved REQ, follow `trume:tdd`'s revision procedure through Spec before changing any locked test or product behavior.

## Troubleshooting

- **The code contradicts the agreed term:** record the contradiction and take it to `trume:grill` before changing the model or the code.
- **One word means different things in two areas:** use bounded-area headings in the glossary instead of one definition.
- **A glossary entry starts to describe behavior:** move the behavior to the spec and keep only the definition.
- **A choice fails one ADR test (hard to reverse, surprising, real trade-off):** record it in Plan instead of an ADR.

<!-- Adapted from domain-modeling in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

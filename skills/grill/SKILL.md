---
name: grill
description: "trume's GRILL step: interview the user in rounds until every decision of the feature is settled, then record it in trume/02-grill/<Fxxx-slug>.md and keep trume/glossary.md and trume/adr/ current. Use in the GRILL step or whenever a plan, spec or UI choice must be stress-tested with the user."
---

# Grill (trume)

Read the matching Research and Brainstorm documents and start with Brainstorm's Questions for GRILL. For an older feature without a Brainstorm document, use the Research handoff. Use relevant code, digests, backlog and source map under trume/00-baseline/, and `trume/glossary.md` and `trume/adr/` if they exist.

When bringing an open decision to the user, summarize the practical options and the trade-off behind the recommendation.

1. **Facts are yours, decisions are the user's.** Resolve what the evidence answers: read the code and docs, or send a fresh subagent to look. Make conventional, easy-to-reverse choices where evidence is absent. Ask only genuinely hard product, UX, data or risk trade-offs.
2. **Map a design tree.** Each decision branches into the decisions that hang off it. The **frontier** is every open decision whose prerequisites are settled. A question that depends on another question still open belongs to a later round.
3. **Ask the whole frontier in one round**, in the user's language and plain words. Number each question, give the options, your recommended answer and why, and word it so "yes" accepts the recommendation. When the CLI has a question tool with choices, ask through it with the recommended option first; otherwise write the numbered questions in chat. Wait for the answers, recompute the frontier and ask the next round. A pending lookup only holds the questions downstream of it.
4. **Push back; do not agree to please.** When the user picks or proposes an option, state Brainstorm's strongest objection to it (or your own if Brainstorm has none) in one sentence before you record the answer. When the evidence says the choice is worse, say so plainly with that evidence and keep your recommendation; the user still decides. Change a recommendation only for new facts, never because the user pushed back or sounded sure.
5. **Sharpen the language** as answers come in. Call out a term that conflicts with the glossary, propose one precise word for a vague or overloaded one, test boundaries with concrete edge-case scenarios, and surface any contradiction with the code. When a term is settled, write it into `trume/glossary.md` right away in the format of `references/glossary-format.md`. The glossary holds domain terms only: no implementation details.
6. **Record an ADR** in `trume/adr/NNNN-slug.md` (`references/adr-format.md`) only for a decision that is hard to reverse, surprising without context and the result of a real trade-off.
7. If the user cannot answer alone and someone else holds the knowledge, offer `trume:to-questionnaire` and keep the question open until its answers come back.
8. If `trume/architecture.md` is unfinished or a test command is missing, ask about language/runtime, framework, database and test runner together, each with a recommendation and reason. After the answer, finish the architecture and install the test runner. Init only discovers test commands from `package.json` scripts. In a workspace, set a test per repo with `trume config test --repo <name> "<command>"`. In a single checkout, set the full suite with `trume config test "<command>"`. For a monorepo, identify the packages during this stack Grill and register their tests with `trume config test --package <path> "<command>"`. Change existing commands only in the user's authorization turn.
9. Record the question, options and answer under ## Questions and Answers in trume/02-grill/<Fxxx-slug>.md. Write None if no questions were needed. Record scope exclusions under ## Out of Scope.
10. Record every decision under ## Decisions in English. Mark your own choices as decided by the agent and use this table.

| ID | Decision | Choice | Alternatives | Why | Source |
| --- | --- | --- | --- | --- | --- |

Use user for an answer, doc for a cited digest or baseline, code for a decision determined by the repository, and assumed for a reversible default chosen by the agent. A conflict between documents is a doc decision. Name the rejected option and cite both documents in Why.

The Grill is done when the frontier is empty: every branch visited, nothing silently assumed, and the user confirms the shared understanding. The main agent owns the conversation in both execution modes. In multi mode, delegate analysis and document preparation to a fresh researcher and ask the user yourself. When checked, run `trume next` and use `trume:spec` in the same session.

<!-- Rounds, glossary and ADR rules adapted from mattpocock/skills (MIT, Copyright (c) 2026 Matt Pocock); see NOTICE. -->

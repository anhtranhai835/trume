---
name: grill
description: "Use when feature, plan, spec or UI decisions are open. Interview the user in rounds; record answers, glossary terms and ADRs."
metadata:
  author: trume
  tags: [trume, decisions]
---

# Grill (trume)

Read the matching Research and Brainstorm documents and start with Brainstorm's Questions for GRILL. For an older feature without a Brainstorm document, use the Research handoff. Use relevant code, digests, backlog and source map under trume/00-baseline/, and `trume/glossary.md` and `trume/adr/` if they exist.

When bringing an open decision to the user, summarize the practical options and the trade-off behind the recommendation.

1. **Facts are yours, decisions are the user's.** Resolve what the evidence answers: read the code and docs, or send a fresh subagent to look. Make conventional, easy-to-reverse choices where evidence is absent. Ask only genuinely hard product, UX, data or risk trade-offs.
2. **Ask in rounds.** Use [the question-round procedure](references/question-rounds.md) to find the unsettled decisions that can be answered now, present choices and recommendations, and wait for answers.
3. **Push back.** When the user picks or proposes an option, state Brainstorm's strongest objection to it (or your own if Brainstorm has none) in one sentence before recording the answer. Keep your recommendation until new facts change it. Give the evidence for any disagreement and let the user decide.
4. **Model the domain** as answers come in. Use `trume:domain-modeling` to challenge terms and scenarios against the glossary and code, update the glossary inline, and record significant trade-offs in ADRs.
5. If the user cannot answer alone and someone else holds the knowledge, offer `trume:to-questionnaire` and keep the question open until its answers come back.
6. If `trume/architecture.md` is unfinished or a test command is missing, ask about language/runtime, framework, database and test runner together, each with a recommendation and reason. After the answer, finish the architecture and install the test runner. Init only discovers test commands from `package.json` scripts. In a workspace, set a test per repo with `trume config test --repo <name> "<command>"`. In a single checkout, set the full suite with `trume config test "<command>"`. For a monorepo, identify the packages during this stack Grill and register their tests with `trume config test --package <path> "<command>"`. Change existing commands only in the user's authorization turn.
7. Record the question, options and answer under ## Questions and Answers in trume/02-grill/<Fxxx-slug>.md. Write None if no questions were needed. Record scope exclusions under ## Out of Scope.
8. Record every decision under ## Decisions in English. Mark your own choices as decided by the agent and use this table.

| ID | Decision | Choice | Alternatives | Why | Source |
| --- | --- | --- | --- | --- | --- |

Use user for an answer, doc for a cited digest or baseline, code for a decision determined by the repository, and assumed for a reversible default chosen by the agent. A conflict between documents is a doc decision. Name the rejected option and cite both documents in Why.

The Grill is done when the frontier is empty: every branch visited, nothing silently assumed, and the user confirms the shared understanding. The main agent owns the conversation in both execution modes. In multi mode, delegate analysis and document preparation to a fresh researcher and ask the user yourself. When checked, run `trume next` and use `trume:spec` in the same session.

<!-- Adapted from grilling and grill-with-docs in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

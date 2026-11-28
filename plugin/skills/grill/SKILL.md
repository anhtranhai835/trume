---
name: grill
description: "trume's GRILL step: interview the user in rounds until every decision of the feature is settled, then record it in trume/02-grill/<Fxxx-slug>.md. Use in the GRILL step or whenever a plan, spec or UI choice must be stress-tested with the user."
---

# Grill (trume)

Read `trume/01-research/<Fxxx-slug>.md` and start with its Questions for GRILL. Use the relevant code, digests, backlog and source map under trume/00-baseline/.

1. Resolve what you can from the evidence. Make conventional, easy-to-reverse choices where evidence is absent. Ask only genuinely hard product, UX, data or risk trade-offs.
2. Ask in short rounds in the user's language and in plain words. Explain the options, your recommendation and why. Wait for the user to answer in chat only when a decision needs their judgment.
3. If `trume/architecture.md` is unfinished or a test command is missing, ask about language/runtime, framework, database and test runner together, each with a recommendation and reason. After the answer, finish the architecture and install the test runner. Init only discovers test commands from `package.json` scripts. In a workspace, set a test per repo with `trume config test --repo <name> "<command>"`. In a single checkout, set the full suite with `trume config test "<command>"`. For a monorepo, identify the packages during this stack Grill and register their tests with `trume config test --package <path> "<command>"`. Change existing commands only in the user's authorization turn.
4. Record the question, options and answer under ## Questions and Answers in trume/02-grill/<Fxxx-slug>.md. Write None if no questions were needed. Record scope exclusions under ## Out of Scope.
5. Record every decision under ## Decisions in English. Mark your own choices as decided by the agent and use this table.

| ID | Decision | Choice | Alternatives | Why | Source |
| --- | --- | --- | --- | --- | --- |

Use user for an answer, doc for a cited digest or baseline, code for a decision determined by the repository, and assumed for a reversible default chosen by the agent. A conflict between documents is a doc decision. Name the rejected option and cite both documents in Why.

The main agent owns the conversation in both execution modes. In multi mode, delegate analysis and document preparation to a fresh researcher and ask the user yourself. When checked, run `trume next` and use `trume:spec` in the same session.

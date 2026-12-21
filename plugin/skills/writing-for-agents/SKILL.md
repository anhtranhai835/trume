---
name: writing-for-agents
description: "Use when writing or revising agent-facing instructions: skills, overlays, AGENTS.md, CLAUDE.md or workflow guidance."
metadata:
  author: trume
  tags: [trume, agent-instructions]
---

# Writing for agents (trume)

Write for a repeatable process that can produce different results as the evidence changes. For skills, start with `references/skill-mechanics.md` to choose invocation and write the frontmatter.

## Context pointers

A **context pointer** is a reference held in the agent's context that names some out-of-context material and encodes the condition for reaching it. A skill's description is one; a line in `AGENTS.md` naming a doc is the same object. The pointer's _wording_, not its target, decides when and how reliably the agent reaches the material. A must-have target behind a weak pointer is a variance bug: sharpen the wording first, and inline the material only if that fails.

A pointer says what the material is and lists the **branches** that should trigger it (distinct cases, so different runs take different paths). Every word of an always-loaded pointer costs on every turn:

- **Front-load the leading word.** Prefer the existing term the agent and user already use for the work.
- **One trigger per branch.** Synonyms of one branch are one branch written twice: keep one.
- **Cut identity the body already carries.**

## The two loads

- **Context load**: the cost of always-loaded material on the agent's window (an `AGENTS.md` line, a skill description), paid every turn whether or not it fires.
- **Cognitive load**: the cost on the human of knowing which documents exist and when to reach for each. Spend it where human judgement matters; remove it where it does not.

Material reached only through a pointer escapes context load at the price of the pointer's own line.

## The rest of the reference

- Where each piece sits (steps vs reference, progressive disclosure, co-location, sprawl), completion criteria and when to split: `references/information-hierarchy.md`.
- Leading words, negation and pruning (single source of truth, caches, relevance, no-ops): `references/leading-words-and-pruning.md`.

## In trume

- A bundled `SKILL.md` stays at most 45 lines; longer material goes to `references/` behind a pointer.
- An overlay keeps the required headings, gate commands (`trume next`, `trume approve …`) and markers used by the workflow. Keep one source for each rule and point to the current artifact or command output for facts the agent can look up.
- Observe a representative run under the project's verification policy. Check that the trigger reaches the right material, each step ends on verifiable evidence, and the next action matches the phase. Prune sentences that change no action.

<!-- Adapted from writing-for-agents in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

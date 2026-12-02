---
name: writing-for-agents
description: "Writing documents an agent consumes. Use when creating or editing a skill or a project skill overlay, or changing AGENTS.md, CLAUDE.md or trume/WORKFLOW.md."
---

# Writing for agents (trume)

Reference for writing any document an agent consumes: a skill, an overlay, an `AGENTS.md` or `CLAUDE.md`, a doc reached by a pointer. The packaging differs; the writing does not. The same levers make each one predictable: the agent takes the same _process_ every run, not the same output.

## Context pointers

A **context pointer** is a reference held in the agent's context that names some out-of-context material and encodes the condition for reaching it. A skill's description is one; a line in `AGENTS.md` naming a doc is the same object. The pointer's _wording_, not its target, decides when and how reliably the agent reaches the material. A must-have target behind a weak pointer is a variance bug: sharpen the wording first, and inline the material only if that fails.

A pointer says what the material is and lists the **branches** that should trigger it (distinct cases, so different runs take different paths). Every word of an always-loaded pointer costs on every turn:

- **Front-load the leading word**: the pointer does its triggering work there.
- **One trigger per branch.** Synonyms of one branch are one branch written twice: keep one.
- **Cut identity the body already carries.**

## The two loads

- **Context load**: the cost of always-loaded material on the agent's window (an `AGENTS.md` line, a skill description), paid every turn whether or not it fires.
- **Cognitive load**: the cost on the human of knowing which documents exist and when to reach for each. Spend it where human judgement matters; remove it where it does not.

Material reached only through a pointer escapes context load at the price of the pointer's own line.

## The rest of the reference

- Where each piece sits (steps vs reference, progressive disclosure, co-location, sprawl), completion criteria and when to split: `references/information-hierarchy.md`.
- Leading words, negation and pruning (single source of truth, caches, relevance, no-ops): `references/leading-words-and-pruning.md`.
- When the document is a skill (description, invocation, router skills): `references/skill-mechanics.md`.

## In trume

- A bundled `SKILL.md` stays at most 45 lines; longer material goes to `references/` behind a pointer.
- An overlay keeps the bundled skill's headings and gate words (`trume next`, `trume approve …`, required markers) so the hooks still find them. Change the wording around them, not the commands.
- Run the result once in a real session and compare it with the default; a sentence that changes nothing is a no-op.

<!-- Adapted from mattpocock/skills (MIT, Copyright (c) 2026 Matt Pocock); see NOTICE. -->

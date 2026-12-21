---
name: plan
description: "Use when a spec is approved and needs a plan. Draft product, architecture, program design, test cases and tasks for user approval."
metadata:
  author: trume
  tags: [trume, planning]
---

# Plan (trume)

1. Check `trume/architecture.md`, the test configuration, and any unmapped or undigested inputs before planning. Use `trume:grill` to settle stack decisions. Set the full suite in `commands.test` with `trume config test "<command>"`, or configure each workspace repo with `trume config test --repo <name> "<command>"`. Register focused monorepo package checks with `trume config test --package <path> "<command>"` during stack Grill and keep full-suite coverage.
2. Read the approved `trume/03-specs/<Fxxx-slug>.md`, `trume/01-research/<Fxxx-slug>.md`, and the affected code. Check `trume/glossary.md` and `trume/component-catalog.md` if present. For UI work, use the choice in `trume/04-design/<Fxxx-slug>/design.md` and include the selected preview and UI states in the relevant checks.
3. In Migration, fill each pre-created `unit-*-parity-evidence.md` under `trume/06-implementation/<Fxxx-slug>/` before leaving Plan. Fill the Legacy row in `## Environment`, `## Steps`, `## Legacy Result` and `- Legacy run:` under `## Evidence`. Record it before entering native Plan mode if edits are needed.
4. For a feature opened before this format was introduced, fill its original `## Tasks` template. Use the task and Edge checklist guidance below and advance with `trume next` after checking the plan.
5. For the layered format, use Claude Code's native Plan mode with `EnterPlanMode`. On Codex, or if native Plan mode is unavailable or declined on Claude, draft in `trume/05-plans/<Fxxx-slug>.md` for approval in chat.
6. Write the plan in English. Complete the Existing Code inventory first. Use `references/layers.md` for Product Review, Architecture, Program Design and Test Plan. Use `references/scenarios.md` to explore 12 dimensions for every REQ and turn distinct risks into cases with concrete inputs and literal outcomes. Propose the fewest public seams that expose those outcomes and say what each catches and misses. The user approves the seams with the plan.
7. Use `references/task-format.md` to slice the work into tracer bullets. Each task delivers a path a caller can exercise and verify with its tests, code, setup and docs. Include the cases, interfaces and exact files. Build the dependency graph from genuine blockers and order tasks that write the same files. In multi mode, a planner can draft the plan, and the main agent handles the user decision.
8. Check the draft with `references/self-review.md` and have the independent read-only reviewer check the same version. Fix findings and review again before presenting it. In native Plan mode, share the host's draft with the reviewer.
9. Ask for one decision on the whole plan. In Claude's Plan mode, call `ExitPlanMode`. Fix validator feedback and submit again. trume saves the plan to `trume/05-plans/<Fxxx-slug>.md` after native approval. If the user rejects it, incorporate their feedback and submit the reviewed revision through the native flow. In chat, present the validated current plan when trume asks for approval and wait for the user's reply. If they approve, run `trume approve plan` in their answer turn. Present a revised plan for a fresh decision after changes.
10. Run `trume next` after approval and continue with `trume:tdd`. The main agent takes tasks in dependency order in single mode or opens workspaces for ready tasks up to `maxParallel` in multi mode.

Tick a checklist item once its check passes. Keep approved item text and append `— changed: <reason>` or `— skipped: <reason>` when the work differs or is dropped.

<!-- Adapted from to-tickets, implement and implement-spec in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

---
name: plan
description: "Turn an approved spec into small, verifiable tasks with REQs, file ownership and dependencies."
---

# Plan (trume)

1. Check `trume/architecture.md`, the test configuration, and any unmapped or undigested inputs before planning. Use `trume:grill` to settle stack decisions. Set the full suite in `commands.test` with `trume config test "<command>"`, or configure each workspace repo with `trume config test --repo <name> "<command>"`. Register focused monorepo package checks with `trume config test --package <path> "<command>"` during stack Grill and keep full-suite coverage.
2. Read the approved `trume/03-specs/<Fxxx-slug>.md`, `trume/01-research/<Fxxx-slug>.md`, and the affected code. Check `trume/glossary.md` and `trume/component-catalog.md` if present. For UI work, use the choice in `trume/04-design/<Fxxx-slug>/design.md` and include the selected preview and UI states in the relevant checks.
3. **Explore edge cases for every REQ.** Use `references/scenarios.md` to consider 12 dimensions and turn distinct risks into test cases with concrete triggers and observable outcomes.
4. Slice by working behavior. Each task should deliver a small path a caller can exercise, including the test and any code, setup or docs it needs. Use existing modules where they fit. Give each task an observable result and the narrowest check that proves it. List the exact files it owns and order tasks that write the same files.
5. Write `trume/05-plans/<Fxxx-slug>.md` in English with a `## Tasks` section. Follow `references/task-format.md` for the task blocks and use `references/self-review.md` to check coverage and ordering.
6. In Migration, fill each pre-created `unit-*-parity-evidence.md` file under `trume/06-implementation/<Fxxx-slug>/` before leaving Plan. Fill the Legacy row in `## Environment`, `## Steps`, `## Legacy Result` and `- Legacy run:` under `## Evidence`. In single mode, the main agent plans and takes tasks in dependency order. In multi mode, the planner drafts the plan and the orchestrator opens workspaces for ready tasks up to `maxParallel`. The main agent runs `trume next` and continues with `trume:tdd`.

Tick a checklist item once its check passes. Keep approved item text and append `— changed: <reason>` or `— skipped: <reason>` when the work differs or is dropped.

<!-- Adapted from to-tickets and implement in mattpocock/skills (MIT); see NOTICE. -->

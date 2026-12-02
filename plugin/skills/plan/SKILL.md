---
name: plan
description: "trume's PLAN step: split the approved spec into small tasks in trume/05-plans/<Fxxx-slug>.md, each with REQ ids, exact files, dependencies and a checklist. Use in the PLAN step."
---

# Plan (trume)

Write the plan for an implementer who has never seen this codebase or spec. A plan is the set of decisions the implementer cannot make alone; one longer than the code it describes has written the code instead.

1. **Check the foundation.** Complete `trume/architecture.md` and configure the full suite in `commands.test` or a test for each workspace repo with `trume config test --repo <name> "<command>"`. Init only discovers test commands from `package.json` scripts. During the stack Grill for a monorepo, keep the full suite and register package tests with `trume config test --package <path> "<command>"`. Use `trume:grill` if stack choices remain. Resolve unmapped input headings before the first plan.
2. **Read** the approved `trume/03-specs/<Fxxx-slug>.md`, `trume/01-research/<Fxxx-slug>.md` and `trume/component-catalog.md` (if it exists).
   If the feature has a `trume/04-design/<Fxxx-slug>/design.md`, read the user's choice and include the selected preview and its UI states in the relevant task checklists.
3. **Map the files** first: what each new or changed file is responsible for, named with the terms of `trume/glossary.md`. Prefer deep modules behind small interfaces (`trume:codebase-design`). One clear responsibility per file; files that change together live together; follow existing patterns.
4. **Size the tasks.** Give each task its own test cycle and verdict. Fold setup, config and docs into the task that needs them. In single mode the main agent writes the plan and runs tasks in dependency order. In multi mode the planner writes the plan. The orchestrator opens separate workspaces for independent tasks, up to maxParallel. Sequence tasks that write the same files.
5. **Write** `trume/05-plans/<Fxxx-slug>.md` (in English) under `## Tasks`, in the exact format of `references/task-format.md` (gates parse it in code).
6. **Check the plan** with `references/self-review.md`: every REQ covered, no step that decides nothing, names consistent across tasks, edge cases owned by a task.
7. In Migration, capture observed legacy behavior under `trume/06-implementation/<Fxxx-slug>/` before leaving Plan. Run `trume next` and continue with `trume:tdd` on the ready tasks.

While implementing, tick a checklist item only once it is checked in code or tests. If the work differs from the plan, keep the item and add `— changed: <reason>`; if dropped, add `— skipped: <reason>`. A tick is a claim, not evidence.

<!-- Adapted in part from obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent); see NOTICE. -->

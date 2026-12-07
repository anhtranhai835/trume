---
name: tdd
description: "Write red requirement tests in TEST. Change product code in CODE while keeping locked tests intact. Use for tasks and quick fixes."
---

# TDD (trume)

Tests verify behavior through public interfaces, never implementation details: the code may change entirely, the tests should not. Before writing or changing a test, read `references/good-tests.md`; before adding a mock, read `references/mocking.md`.

Read the REQs in `trume/03-specs/<Fxxx-slug>.md` and the task in `trume/05-plans/<Fxxx-slug>.md`. Name tests and code with the terms of `trume/glossary.md` if it exists. Load only what the task needs: its REQs, its plan entry, the glossary, the files it touches and their direct callers. Open Research, Brainstorm, Grill or other tasks only when a REQ is unclear without them. In single mode the main agent runs TEST and CODE. In multi mode delegate TEST to the tester and CODE to the implementer in the task workspace. Use `trume:review` for a separate reviewer in both modes.

## TEST step
1. Read the assigned REQs and test only at the seams the spec or plan agreed on.
2. Write tests that add the `REQ-n` ID in the test name or body. Add mentions of IDs defined in the feature spec. Expected values come from the spec as literals, never recomputed the way the code does.
3. Work in vertical slices: one behavior per test, the tests the task needs, nothing speculative. Pick the edge cases with `references/edge-cases.md`.
4. Run the test command and confirm a **valid red**: failing because the feature is missing, not because of a syntax or import error.
5. Stop so the hook locks the SHA-256 of the test files.

## CODE step
1. **Never** edit or delete locked test files.
2. Write only the minimum product code that makes the whole suite pass for the REQs: no hardcoding, no extra features.
3. After the second failed Stop or a failed review, follow `trume:debug`. If `.trume/advice.md` exists, read the debugger's diagnosis before editing.
4. Read `trume/component-catalog.md` (if it exists) and reuse what is there; when done, add any new shared piece to the catalog (name, path, one-line API).

## When the spec is wrong

If a REQ turns out wrong, contradictory or impossible while you work (not merely hard), do not bend the tests or code around it and do not edit the spec on your own. The spec is the source: fix it first, then the tests, then the code.

1. Stop and tell the user in plain words: the REQ quoted, why it is wrong, the evidence and your proposed wording. Name any other task whose REQs the change touches.
2. Wait for the user to agree. If you are in a task worktree, hand the agreed revision to the orchestrator in the main checkout and pause work affected by the revision.
3. In the main checkout, update the REQ in `trume/03-specs/<Fxxx-slug>.md` and append a Changelog row with the reason. Run `trume:review` on the spec, fix its findings until it passes, then run `trume approve spec` in the main checkout.
4. Once the task has the revised spec, ask the user to run `trume task reopen-test --reason "REQ-n changed: <why>"` in their terminal if its tests are locked. Once the task is back in TEST, change the tests to the new REQ and confirm a valid red before you return to CODE.

## REVIEW

Call the independent reviewer when Stop opens REVIEW. The first failed review returns the task to CODE. After two failures, explain the failing requirements in plain words, continue independent work, and run trume resume in the turn when the user gives direction.

## Quick fix
Reproduce the bug with a failing test first, then fix it with the smallest change.

<!-- Adapted in part from obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent); see NOTICE. -->

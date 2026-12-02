---
name: tdd
description: "trume's TDD discipline: the TEST step writes red tests that name the REQs; the CODE step only edits product code until the tests pass and never touches locked tests. Use in the TEST and CODE steps and for quick fixes."
---

# TDD (trume)

Tests verify behavior through public interfaces, never implementation details: the code may change entirely, the tests should not. Before writing or changing a test, read `references/good-tests.md`; before adding a mock, read `references/mocking.md`.

Read the REQs in `trume/03-specs/<Fxxx-slug>.md` and the task in `trume/05-plans/<Fxxx-slug>.md`. Name tests and code with the terms of `trume/glossary.md` if it exists. In single mode the main agent runs TEST, CODE and SIMPLIFY. In multi mode delegate TEST to the tester, CODE to the implementer and SIMPLIFY to the simplifier in the task workspace. Use `trume:review` for a separate reviewer in both modes.

## TEST step
1. Read the assigned REQs and test only at the seams the spec or plan agreed on.
2. Write tests that name the `REQ-n` id in the test name or body. Expected values come from the spec as literals, never recomputed the way the code does.
3. Work in vertical slices: one behavior per test, the tests the task needs, nothing speculative. Pick the edge cases with `references/edge-cases.md`.
4. Run the test command and confirm a **valid red**: failing because the feature is missing, not because of a syntax or import error.
5. Stop so the hook locks the SHA-256 of the test files.

## CODE step
1. **Never** edit or delete locked test files.
2. Write only the minimum product code that makes the whole suite pass for the REQs: no hardcoding, no extra features.
3. After the second failed Stop or a failed review, follow `trume:debug`. If `.trume/advice.md` exists, read the debugger's diagnosis before editing.
4. Read `trume/component-catalog.md` (if it exists) and reuse what is there; when done, add any new shared piece to the catalog (name, path, one-line API).

## SIMPLIFY and REVIEW

When Stop opens SIMPLIFY, refine only the listed product files and preserve behavior and locked tests. Stop runs the full suite. If it fails, trume restores the green CODE version and checks it again. `simplify: false` skips the pass.

Call the independent reviewer when Stop opens REVIEW. The first failed review returns the task to CODE. After two failures, explain the failing requirements in plain words, continue independent work, and run trume resume in the turn when the user gives direction.

## Quick fix
Reproduce the bug with a failing test first, then fix it with the smallest change.

<!-- Adapted in part from obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent); see NOTICE. -->

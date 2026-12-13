---
name: tdd
description: "Prove missing behavior in TEST, then make it work in CODE with the tests locked and simplify in REFACTOR."
---

# TDD (trume)

Read the task in `trume/05-plans/<Fxxx-slug>.md`, its assigned Test Plan rows and Program Design signatures, its REQs in `trume/03-specs/<Fxxx-slug>.md`, the glossary if present, and the affected code and callers. Read earlier decisions when they clarify a REQ. In single mode the main agent handles TEST and CODE. In multi mode the tester and implementer take those steps in the task workspace.

## TEST

- Work in vertical slices: each task gets one red–green–refactor cycle. Edit only test files under the project's test paths (`paths.tests` in `trume/project.yaml`) and keep existing test files. Check one observable behavior per test through the public interfaces agreed in the spec or plan. Use `references/good-tests.md`, `references/edge-cases.md`, and `references/mocking.md` when choosing the cases and fixtures.
- Implement each assigned TC through its agreed seam. Name the test `REQ-n TC-n: <behavior>` and assert the literal in the Expected column. When one test proves multiple cases, name each applicable ID. Use the task's `Edge REQ-n [dimension] trigger => expected result` items to check boundary coverage. For an older plan with an Edge checklist alone, take the cases from that checklist.
- Trace both ways. Every assigned `REQ-n` needs at least one test. Every new or changed test cites the `REQ-n` it proves and the TC where the plan defines one. Copy the literal expected values from the spec as recorded in the plan. Keep assertions independent of the production calculation. Resolve missing decisions in Spec.
- Fewest tests, full coverage. Add a test only for behavior or a branch no existing test reaches; otherwise add the assertion to the test that already walks that path. Delete a test once others cover every line it covers.
- Run the configured tests and confirm they fail on the missing behavior. Fix runner, setup or syntax errors first. When the tests are valid red, stop so trume can record their SHA-256 hashes and open CODE.

## CODE

- Leave locked tests unedited and in place. Use `trume/component-catalog.md` if present to find reusable code. Make the smallest product change that fulfills the REQs. Once green, stop for REFACTOR. Every product line and function you add must be reached by a test: keep coverage at 100%, and delete code no REQ needs instead of writing a test just to cover it. Add new shared pieces to the catalog with their name, path and API.
- After the second failed Stop or a failed review, follow `trume:debug` and read `.trume/advice.md` if present before the next edit.

## REFACTOR

- In both modes the main agent calls `code-simplifier` after Stop confirms green CODE. Read `.trume/review-diff.patch`, the task and its locked tests. Only simplify product code changed for this task. Prefer clear names, less nesting and removal of redundant branches. Preserve APIs, outputs, errors, ordering and side effects. Never change tests or weaken checks.
- Report the changes or why no edit helps. Rerun the full suite. On failure correct or undo only the simplification. Stop checks the locked hashes and suite again and rebuilds the diff before REVIEW.
- When Stop opens REVIEW, use `trume:review` with an independent reviewer in either mode. The first failed review returns the task to CODE. After two failed reviews, explain the failing REQs, continue independent work, and run `trume resume` when the user gives direction.

## Revising a requirement

1. Stop on a wrong or conflicting REQ. Quote it, give the evidence and proposed wording, and name the affected tasks. Once the user agrees, hand a revision from a task worktree to the main checkout and pause affected work.
2. In the main checkout, update the spec and append a Changelog row explaining the change. Get a fresh pass through `trume:review` and run `trume approve spec` there.
3. Once the task has the revised spec, ask the user to run `trume task reopen-test --reason "REQ-n changed: <why>"` in their terminal if its tests are locked. Update the tests in TEST and verify the new red before changing product code.

## Quick fix

Reproduce the bug through the affected interface with a failing test, make the smallest fix, and rerun the test and the suite.

<!-- Adapted from tdd in mattpocock/skills (MIT); see NOTICE. -->

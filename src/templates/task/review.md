---
template: task/review  # filled by trume, do not edit: gates pick the validator by this key
feature: {F001}
task: {T01}
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
attempt: {1 | 2 | 3}
verdict: {pass | fail}
---

# Review: {F001} / {T01} attempt {attempt}

<!-- The reviewer reads code using the code-review skill. trume stores feature reviews in
     06-implementation/<Fxxx-slug>/ as T01-review.md, T01-review-2.md and so on.
     A failing verdict sends the task back to Code. Three failures block the task. -->

## Summary <!-- REQUIRED -->

## Checks <!-- REQUIRED -->

| Criterion | Result | Details |
| --- | --- | --- |
| Meets the REQs in the spec | pass / fail | {…} |
| No edits outside the declared files | pass / fail | {…} |
| Handles all edge cases (the IF ... THEN REQs) | pass / fail | {…} |
| Reuses existing code, no duplicates | pass / fail | {…} |
| Minimal change, nothing unrequested (Karpathy) | pass / fail | {…} |
| UI matches the chosen option + all states (if any) | pass / fail / n.a. | {…} |

## Issues

<!-- Fill in only on fail. Each issue: file:line, the problem, the suggested fix. -->

1. `{file}:{line}`: {problem}. Fix: {…}

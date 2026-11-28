---
template: feature/05-plan  # filled by trume, do not edit: gates pick the validator by this key
feature: {F001}
task: null
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
total_tasks: {N}
---

# Plan: {feature name}

<!-- The agent splits the tasks itself; no approval needed. Gates check it in code:
     - every task has REQ and Files
     - every REQ in the spec belongs to at least 1 task
     - a file belongs to only 1 task within one parallel wave
     Gates parse the plain `- Name:` lines (no bold); Files is one comma-separated line
     of paths, globs or folders ending in /. Writing outside a task's Files and its
     tests gets a trume warning for the reviewer. -->

## Tasks <!-- REQUIRED -->

### T01 {task name}
- REQ: REQ-1, REQ-2
- Files: {path}, {test file path}
- Depends:
- Reuse: {existing code to reuse, taken from 01-research/<Fxxx-slug>.md}
- Edge cases: {errors, empty input, no permission… taken from the IF ... THEN REQs}
- [ ] {test step}
- [ ] {code step}

### T02 {task name}
- REQ: {…}
- Files: {…}
- Depends: T01
- [ ] {…}

## Coverage <!-- REQUIRED -->

<!-- Gates check this table against the spec: a REQ with no task blocks the move to Implement. -->

| REQ | Task |
| --- | --- |
| REQ-1 | T01 |

## Execution Order <!-- REQUIRED -->

<!-- Which waves can run in parallel. Tasks that share a file get a trume warning and move to a later wave. -->

| Wave | Tasks | Parallel? |
| --- | --- | --- |
| 1 | T01 | — |
| 2 | T02, T03 | yes |

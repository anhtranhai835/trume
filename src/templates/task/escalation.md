---
template: task/escalation  # filled by trume, do not edit: gates pick the validator by this key
feature: {F001}
task: {T01}
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
step: {test | code | review | design}
blocked_at: {YYYY-MM-DDTHH:MM}
---

# Escalation: {F001} / {T02} stuck in step {step}

<!-- trume writes a feature task escalation in 06-implementation/<Fxxx-slug>/ after three failures.
     The agent reads it, asks for direction in plain words if needed, then runs trume resume in the answer turn. -->

## What Was Tried <!-- REQUIRED -->

| Attempt | What the agent did | Result |
| --- | --- | --- |
| 1 | {…} | {error} |
| 2 | {…} | {error} |
| 3 | {…} | {error} |

## Last Error <!-- REQUIRED -->

```
{last error log, copied by trume from the evidence}
```

## Agent Analysis <!-- REQUIRED -->

<!-- Use the project's trume debug skill to describe the likely cause and what remains uncertain. -->

## Suggestions for Dev

- {where to look, what needs deciding}

## Dev Instructions

<!-- Write your instructions here. On resume, the agent reads this section first. -->

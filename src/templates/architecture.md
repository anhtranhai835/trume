---
template: architecture  # filled by trume, do not edit: gates pick the validator by this key
feature: null
task: null
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
project: {project name}
---

# Architecture

<!-- Decisions that apply to the whole system. Feature decisions live in 02-grill/<Fxxx-slug>.md. -->

## Stack <!-- REQUIRED -->

| Part | Choice | Reason |
| --- | --- | --- |
| Language / runtime | {e.g. TypeScript + Bun} | {reason} |
| Framework | {…} | {…} |
| Database | {…} | {…} |
| Test runner | {…} | {…} |

## Structure <!-- REQUIRED -->

<!-- How modules/folders are split. State which module may call which. -->

```
{planned folder tree}
```

## Components

| Component | Responsibility | Contract | Path |
| --- | --- | --- | --- |

## Data Model

<!-- Describe shared entities, fields and relationships, or write None. -->

## Cross-Cutting Decisions <!-- REQUIRED -->

| Concern | Decision | Details |
| --- | --- | --- |
| Error handling | {…} | {…} |
| Configuration | {…} | {…} |
| Logging | {…} | {…} |
| Auth | {…} | {…} |
| Test strategy | {unit + integration per module} | {…} |

## Constraints

- {constraint that applies to every feature}

## Changelog

<!-- Record shared architecture changes and why they were made. -->

| Date | Change | Reason |
| --- | --- | --- |

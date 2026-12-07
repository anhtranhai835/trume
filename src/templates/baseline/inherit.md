---
template: baseline/inherit  # filled by trume, do not edit: gates pick the validator by this key
feature: null
task: null
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
mode: inherit
---

# Baseline: {project name} (existing codebase)

<!-- Inherit mode. The agent scans the code and fills this in; you confirm it understood the current state. -->

## Stack and Commands

<!-- Record the runtime, frameworks, and test/build/lint commands with sources. -->

## Module Map

<!-- Record each module's purpose, test coverage, and the risks of changing it. -->

## Existing Test State

<!-- Record the current suite result and identify failures that predate the work. -->

## Legacy Rules

<!-- TDD rule for legacy code: before editing a file with no tests, the agent must write a test that pins the current behavior
     (characterization test), and that test must PASS on the old code. -->

## Tech Debt and Risks

<!-- Record existing debt and risky areas with evidence. -->

## UI Inventory

<!-- Write `- UI: present` or `- UI: none`. When present, describe the existing screens and document the observed design system in DESIGN.md at the project root, or `<ui-repo>/DESIGN.md` in a multi-repo workspace (colors, type, spacing, components, with the files they come from). -->

## Feature Backlog

<!-- List at least one agreed feature or change with an F-number, affected modules and dependencies. -->

## Open Questions

<!-- Leave empty when all decisions are settled. -->

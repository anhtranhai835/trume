---
template: feature/03-spec  # filled by trume, do not edit: gates pick the validator by this key
feature: {F001}
task: null
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
title: {feature name}
---

# Spec: {feature name}

<!-- The agent approves the spec after an independent reviewer checks it against Research and Grill. -->

## Goal <!-- REQUIRED -->

<!-- 2–3 sentences: what it does, for whom, which problem it solves. -->

## Problem <!-- REQUIRED -->

<!-- Describe who experiences the problem and what happens today. -->

## Examples <!-- REQUIRED -->

<!-- Provide concrete inputs and literal outcomes for the Test Plan. Use CLI transcripts, requests and responses, or link to the relevant design for UI behavior. -->

## Requirements <!-- REQUIRED -->

<!-- Use one line per REQ-n. Prefer one EARS pattern with one SHALL and keywords in uppercase.
       THE <system> SHALL ...                              (ubiquitous)
       WHEN <event>, THE <system> SHALL ...                (event-driven)
       WHILE <state>, THE <system> SHALL ...               (state-driven)
       IF <unwanted condition>, THEN THE <system> SHALL ... (unwanted behavior)
       WHERE <feature is present>, THE <system> SHALL ...  (optional)
     Avoid words that cannot be measured: fast, friendly, appropriate, reasonable. Give concrete numbers.
     Give every REQ a test that names its ID in a file this feature's tasks add or edit and lock.
     Prefer the test name, e.g. test("REQ-2: locks the account after 5 failed attempts", ...).
     Use only IDs defined in this spec in those files. Evaluation lists the files for every REQ. -->

### Functional

<!--
- REQ-1: WHEN {event}, THE SYSTEM SHALL {behavior}.
- REQ-2: IF {unwanted condition}, THEN THE SYSTEM SHALL {handling}.
-->

### Non-Functional

<!-- - REQ-10: THE SYSTEM SHALL {measurable target}. -->

## Out of Scope <!-- REQUIRED -->

<!-- List exclusions or write None. -->

## User Stories <!-- REQUIRED -->

<!--
- As a <role>, I want <action> so that <benefit>.
  - Acceptance criteria: <observable result> (REQ-1).
-->

## Interface Contracts <!-- REQUIRED -->

### Exposed by this feature

<!-- List APIs, events and data types, or write None. -->

### Required from others

<!-- List upstream contracts and dependencies, or write None. -->

<!--
For a UI feature, uncomment the Screens section below. trume records the user's
chosen option, its HTML link in 04-design/, and reasons for the rejected options
after Design.

## Screens

| Screen | Purpose | Related REQs |
| --- | --- | --- |
-->

## Definition of Done <!-- REQUIRED -->

- [ ] Every REQ has a passing test from this feature's tasks.
- [ ] Changed screens match the chosen design (where applicable).
- [ ] Fixtures use synthetic data.

## Decisions <!-- REQUIRED -->

<!-- Carry the grill decisions forward. Source is user, doc, code or assumed. Cite the evidence for doc and code. -->

| ID | Decision | Choice | Alternatives | Why | Source |
| --- | --- | --- | --- | --- | --- |

## Sources

<!-- Cite every SRC-n row this feature covers from trume/00-baseline/source-map.md, or write None. -->

## Open Questions

<!-- Settle all open questions before approval. -->

## Changelog <!-- REQUIRED -->

<!-- Any edit that changes requirements must add a row. After approval, append a row for any text change and get another independent review before approval. -->

| Date | Change | Reason |
| --- | --- | --- |

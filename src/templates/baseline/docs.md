---
template: baseline/docs  # filled by trume, do not edit: gates pick the validator by this key
feature: null
task: null
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
mode: docs
---

# Baseline: {project name}

<!-- Spec-docs mode. Source files live in 00-baseline/sources/, with the converted .md next to each source file.
     Run `node <plugin dir>/dist/trume.js docs convert` after adding or changing a source file, then cite pages (PDF) or headings (DOCX) from the .md copy.
     Every extracted requirement MUST cite its source so it can be traced back. -->

## Source Documents <!-- REQUIRED -->

| ID | Source file | .md copy | Version / date | Notes |
| --- | --- | --- | --- | --- |
| D-1 | sources/{requirements.docx} | sources/{requirements.md} | {…} | {…} |

## Extracted Requirements <!-- REQUIRED -->

<!-- Use EARS in feature specs at 03-specs/<Fxxx-slug>.md.
     Cite sources like: D-1 page 4, or D-1 section 2.3 -->

| ID | Requirement (as in the document) | Source | Type |
| --- | --- | --- | --- |
| BR-1 | {…} | D-1 page {…} | functional / non-functional |

## Gaps and Conflicts <!-- REQUIRED -->

<!-- Places where the documents are missing, vague or contradictory. This is the list to grill you on. -->

| ID | Issue | Source | How it was settled |
| --- | --- | --- | --- |
| Q-1 | {…} | D-1 section {…} | {fill in after the grill} |

## Scope <!-- REQUIRED -->

**In scope:**
- {…}

**Out of scope:**
- {…}

## Feature Backlog <!-- REQUIRED -->

| ID | Feature | Source requirements | Has screens? | Depends on |
| --- | --- | --- | --- | --- |
| F001 | {…} | BR-1, BR-2 | yes / no | — |

## Open Questions <!-- REQUIRED: must be empty before approval -->

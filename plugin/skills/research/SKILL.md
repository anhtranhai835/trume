---
name: research
description: "Investigate the codebase, inputs and primary sources and record cited findings in trume/01-research/<Fxxx-slug>.md. Use in RESEARCH, BASELINE or whenever facts must be gathered before deciding."
---

# Research (trume)

Start every feature here. In multi mode the main agent delegates Research to a fresh researcher and checks its document. Before researching, the main agent asks only the missing intent questions when the prompt omits what this session delivers, who it is for or what is out of scope.

## Research inputs

Use trume/00-baseline/inputs/ digests, backlog.md and source-map.md. Use the terms of `trume/glossary.md` and respect the decisions in `trume/adr/` if they exist. Read originals only to create the first digest at the start of the first feature, or when the user explicitly asks for a refresh in plain words. On a refresh, run trume inputs digest in the user turn before opening originals. A new or changed input reported by status is a prompt to ask whether to digest it.

For a digest, run trume inputs changed for hash prefixes. Read the listed originals once. For PDF and DOCX use trume docs read <path>, optionally with --page or --heading. To generate citable copies of baseline sources, run trume docs read --markdown. Write one digest to trume/00-baseline/inputs/<file>.md with requirements and rules, screens and data, open questions, citations to pages and headings, and a complete ## Source Headings bullet list. Use a page identifier or Whole document for unheaded material.

Write or update trume/00-baseline/backlog.md with an ID | Feature | Status | Inputs table. Keep F-numbered IDs and list features in the order to start them. In trume/00-baseline/source-map.md use ID | File | Heading | Target | Reason. Give every heading its own SRC-n row and a backlog feature ID or out of scope with a reason. Update trume/00-inputs/INDEX.md last. Each row has the source's relative path, first 12 SHA-256 characters, digest path and digested: YYYY-MM-DD. Escape Markdown pipes in cells.

## Feature research

In Idea mode or when the project has no source, keep this short. Use digests, backlog and outside references. If the foundation is open, identify stack candidates and feasibility constraints. Idea mode does not have a baseline document.

1. **Questions.** Write down what must be known before the spec can be written.
2. **Primary sources only.** Official docs, source code, specs, first-party APIs; follow every claim back to the source that owns it, not a secondary write-up.
3. **Reuse inventory.** Read `trume/component-catalog.md`; if it is missing and the repo has code, build it first with the `trume:catalog` skill. Then search every repo for what the feature will touch: names, tables it writes, side effects (mail, notification, file, external API, audit log, numbering). Record each hit as `file:line` with one verdict: reuse, extend, supersede or duplicate. Record "none found" together with the search command you ran.
4. **Record** in `trume/01-research/<Fxxx-slug>.md` in English and cite each claim with a path or link.
   - `## Context`: the problem, who uses it, why it is needed.
   - `## Findings`: what was found, with sources; the reuse inventory; risks.
   - `## Options`: candidate approaches and constraints supported by the findings. Flag infeasibility or evidence that the idea needs a different direction.
5. The main agent runs `trume next` when checked and uses `trume:brainstorm` when Brainstorm is next. An assigned researcher returns the document to the main agent.

## Baseline

- **Inherit:** fill `trume/00-baseline/baseline.md` from the code and build the catalog with `trume:catalog` (full scan).
- **Migration:** fill the baseline, unit map and legacy semantics under `trume/00-baseline/` from the read-only legacy repositories.
- **Docs:** build a **section map** first: list every section of each converted source (headings, numbered or bold titles) with its count, the expected total. Map each section to `BR-n` rows, to Out of scope, or to `## Gaps and Conflicts`. Before you mark the baseline done, compare the expected and mapped counts and name any section that is missing; never drop one silently.

For Inherit or Migration baseline approval, run a separate reviewer on the completed evidence. Fix and re-review any issues, then run trume approve baseline after a pass and relay its notice.

---
name: research
description: "Use to start every feature or the Baseline. Investigate code, inputs and primary sources, and record cited findings."
metadata:
  author: trume
  tags: [trume, research]
---

# Research (trume)

Start every feature here. In multi mode, brief a fresh researcher with the question, project sources and destination. Run it in the background when supported, continue independent work and check its findings before advancing. Before researching, the main agent asks only the missing intent questions when the prompt omits what this session delivers, who it is for or what is out of scope.

## Research inputs

Use trume/00-baseline/inputs/ digests, backlog.md and source-map.md. Use the terms of `trume/glossary.md` and respect the decisions in `trume/adr/` if they exist. Read originals only to create the first digest at the start of the first feature, or when the user explicitly asks for a refresh in plain words. On a refresh, run trume inputs digest in the user turn before opening originals. A new or changed input reported by status is a prompt to ask whether to digest it.

Follow [the digest procedure](references/input-digest.md) when preparing or refreshing digests. Cite each source and update the input index last.

## Feature research

In Idea mode or when the project has no source, keep this short. Use digests, backlog and outside references. If the foundation is open, identify stack candidates and feasibility constraints. Idea mode does not have a baseline document.

1. **Questions.** Write down what must be known before the spec can be written.
2. **Primary sources only.** Official docs, source code, specs, first-party APIs; follow every claim back to the source that owns it, not a secondary write-up.
3. **Reuse inventory.** Read `trume/component-catalog.md`; if it is missing and the repo has code, build it first with the `trume:catalog` skill. Then search every repo for what the feature will touch: names, tables it writes, side effects (mail, notification, file, external API, audit log, numbering). Record each hit as `file:line` with one verdict: reuse, extend, supersede or duplicate. Record "none found" together with the search command you ran.
4. **Record** in a single Markdown file at `trume/01-research/<Fxxx-slug>.md` in English. Cite each claim with a path or link. For a deepening survey, use `../codebase-design/references/architecture-survey.md`.
   - `## Context`: the problem, who uses it, why it is needed.
   - `## Findings`: what was found, with sources; the reuse inventory; risks.
   - `## Options`: candidate approaches and constraints supported by the findings. Flag infeasibility or evidence that the idea needs a different direction.
5. The main agent runs `trume next` when checked and uses `trume:brainstorm` when Brainstorm is next. An assigned researcher returns the document to the main agent.

## Baseline

- **Inherit:** fill `trume/00-baseline/baseline.md` from the code and build the catalog with `trume:catalog` (full scan).
- **Migration:** fill the baseline, unit map and legacy semantics under `trume/00-baseline/` from the read-only legacy repositories.
- **Docs:** follow [Input digest](references/input-digest.md) for the baseline sources. Save one digest per source under `trume/00-baseline/inputs/` and list every heading in its Source Headings section. Record backlog features in `backlog.md` and give each heading its own `SRC-n` row in `source-map.md` with a feature ID or an out-of-scope reason.

For Inherit or Migration baseline approval, run a separate reviewer on the completed evidence. Fix and re-review any issues, then run trume approve baseline after a pass and relay its notice.

<!-- Adapted from research in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

---
template: workspace-README  # filled by trume, do not edit: gates pick the validator by this key
feature: null
task: null
status: draft  # draft | done: the agent sets done once it is filled in
date: {YYYY-MM-DD}
---
# The trume/ folder

This folder holds the documents for each workflow stage and the source material you provide.
State, test evidence, approvals and the audit log live separately in `.trume/`.

## Quick guide

| You want to know | Open |
| --- | --- |
| How the agent works in this project | `WORKFLOW.md` |
| Where the project stands and what comes next | Ask the agent what comes next |
| Where to drop requirements, designs and references | `00-inputs/` |
| Which features are queued from inputs | `00-baseline/backlog.md` |
| Shared architecture decisions | `architecture.md` |
| Which step a feature has reached | Look for its ID and slug under the numbered stage folders |
| Why a feature task is stuck | `06-implementation/<Fxxx-name>/<Txx>-escalation.md` |

## Layout

```
trume/
├── README.md
├── WORKFLOW.md
├── project.yaml
├── architecture.md
├── 00-inputs/                 # Your documents and the research index
├── 00-baseline/               # Project inventory and baseline decisions
├── 01-research/F001-login.md  # Findings and sources
├── 01a-brainstorm/F001-login.md # Options, trade-offs and recommendation
├── 02-grill/F001-login.md     # Interview decisions
├── 03-specs/F001-login.md     # Requirements and acceptance criteria
├── 04-design/F001-login/      # Design record and HTML options for UI features
├── 05-plans/F001-login.md     # Tasks and checklists
├── 06-implementation/F001-login/
│   ├── T01-review.md          # Later attempts use T01-review-2.md, and so on
│   └── T01-escalation.md      # Present when the task is blocked
└── 07-evaluation/F001-login.md
```

The agent digests the originals once, indexes them in `00-inputs/INDEX.md` and works from `00-baseline/inputs/`, `00-baseline/backlog.md` and `00-baseline/source-map.md`. Ask in plain words if you want it to refresh new or changed originals. In docs mode, baseline sources live in `00-baseline/sources/` and `trume docs read --markdown` generates Markdown copies there.

## What you need to do

- Say what you want to build.
- Answer hard product, UX, data or risk questions in plain words, including whether to proceed with a production cutover.
- Pick one of the three UI options in chat when the feature has screens.

The agent owns the commands, reviews and approvals. When a task blocks, give direction in a plain prompt and the agent resumes it. When a feature closes, the agent gives you the report in 07-evaluation/.

## Editing rules

- Do not delete sections marked `<!-- REQUIRED -->`: gates read them.
- To overrule a closed feature decision, say what should change. The agent updates the spec and Changelog first, then the tests and code.

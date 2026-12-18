# Known issues

## agy-only projects cannot record independent reviews

Status: open, needs a design decision. Found in the round-4 audit (E6) on branch `fix/codex-audit-261218`.

**Trigger.** Initialize a project with only the agy host (`trume init --cli agy`). Move to Spec approval and let the generated reviewer return a valid passing review.

**Result.** trume never records the verdict, so the workflow cannot pass any step that needs an independent review.

- The agy adapter emits no subagent-start event. trume cannot register a document review run.
- A child conversation's Stop reaches `handleSubagentStop` with an empty `agentType` and no review message, so it returns before recording a verdict.
- `trume approve spec` requires that recorded verdict. Baseline and proposed-overlay approvals hit the same dead end.
- The task REFACTOR and REVIEW transitions also need role evidence that agy cannot produce.

**Code.** `src/adapters/agy.ts:111-141`, `src/core/review.ts:138-170` and `393-407`, `src/install/project-install.ts:57-67`, `src/cli/user-commands.ts:272-279`.

**Options.**

1. Give agy a review path that trume can attribute to an independent reviewer. First check what agy exposes about child conversations (an agent name or a start event).
2. Refuse an agy-only host selection, or any workflow that needs review evidence, until option 1 exists. Mixed selections such as `claude,agy` still work because the other host records reviews.

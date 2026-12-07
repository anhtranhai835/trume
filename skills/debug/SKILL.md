---
name: debug
description: "Use a repeatable failure and focused probes to find the cause of a bug or regression."
---

# Debug (trume)

After the second failed Stop or a failed review, the main agent calls a fresh read-only `debugger` when enabled. Give it the task, failure log or review, and previous attempts. Read `.trume/last-test.log` for output beyond the Stop preview. The debugger inspects evidence and returns the cause, affected behavior, supporting evidence, smallest fix and a check. Flag any unconfirmed cause. The debugger leaves files untouched. Trume saves the response to `.trume/advice.md` for the agent making the fix.

1. Define the failing outcome. Find a repeatable check that reaches it through the affected interface, and shrink the input while the same failure persists. Use `references/reproduction.md`. If it only happens elsewhere, ask for the smallest redacted artifact or environment detail that would let you reproduce it.
2. Rank plausible causes and state what observation would overturn each. Use `references/probes.md` to collect the evidence that can distinguish them. The main agent or implementer runs probes that need edits or other project writes within the current task phase.
3. Fix the confirmed cause with the smallest change. Use `trume:tdd` to preserve a regression case at the affected interface. In CODE, use the locked tests and follow the requirement revision process if a locked test needs to change. Recheck the original reproduction, remove temporary diagnostics, and run the full suite.

If trume escalates, read the task's escalation under `trume/06-implementation/<Fxxx-slug>/`, or `.trume/escalation.md` for standalone checks. Report what the evidence establishes, what is still uncertain and what would resolve it. Continue independent work.

<!-- Adapted from diagnosing-bugs in mattpocock/skills (MIT); see NOTICE. -->

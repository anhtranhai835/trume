---
name: debug
description: "Use when a bug, flaky failure or performance regression needs diagnosis. Build a repeatable failure, then test causes with focused probes."
metadata:
  author: trume
  tags: [trume, debugging]
---

# Debug (trume)

After the second failed Stop or a failed review, the main agent calls a fresh read-only `debugger` when enabled. Give it the task, failure log or review, and previous attempts. Read `.trume/last-test.log` for output beyond the Stop preview. The debugger inspects evidence and returns the cause, affected behavior, supporting evidence, smallest fix and a check. Flag any unconfirmed cause. The debugger leaves files untouched. Trume saves the response to `.trume/advice.md` for the agent making the fix.

Read `trume/glossary.md` and the relevant `trume/adr/` decisions when present. Redact secrets from commands, logs and artifacts before sharing them. A read-only debugger uses existing evidence and permitted read-only checks, then gives any needed reproduction, instrumentation or fix to the main agent.

1. **Build the loop.** Use `references/reproduction.md` to find the fastest permitted check that goes red on the exact reported symptom. Run it and capture the failure before proposing causes. If you cannot reproduce it, report what you tried and request the smallest redacted artifact or environment access that would let you.
2. **Minimize.** Reproduce the same symptom with the fewest inputs and dependencies. For a flake, pin the environment and raise the reproduction rate enough to measure change. Keep the original scenario for the final check.
3. **Rank hypotheses.** Give three to five plausible causes when the evidence supports them, each with a prediction that would distinguish it. Share the ranking before testing and proceed while the user can still add context.
4. **Probe.** Change one variable at a time using `references/probes.md`. The main agent or implementer runs probes that need writes within the current task phase. For performance, measure the same workload against a working baseline before changing code.
5. **Fix and verify.** Use `trume:tdd` for one red regression at a public seam that reaches the real call path, then make the smallest fix. If no seam reaches it, document the gap and verify the original repro. In locked CODE or REFACTOR use the existing tests and follow the requirement revision process if a locked test needs to change.
6. **Clean up.** Rerun the original repro and the permitted suite, remove temporary probes and scratch artifacts, and record the confirmed cause and evidence in the fix or PR.

If trume escalates, read the task's escalation under `trume/06-implementation/<Fxxx-slug>/`, or `.trume/escalation.md` for standalone checks. Report what the evidence establishes, what is still uncertain and what would resolve it. Continue independent work.

## Troubleshooting

- **A probe changes the symptom but not the cause:** revert it and change one other variable; keep the hypothesis ranking current.
- **The fix passes but the original repro still fails:** treat the cause as unconfirmed and return to the ranked hypotheses.

<!-- Adapted from diagnosing-bugs in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

---
name: debug
description: "Diagnose test failures, bugs, and unexpected behavior. Establish the root cause before any fix, especially after a second failure."
---

# Debug (trume)

**No fix without a root-cause investigation first.** A symptom fix is a failure, even when the tests go green.

After the second failed Stop or a failed review, the main thread calls a fresh read-only debugger with the task, failure output and prior attempts. Read the full captured test output from `.trume/last-test.log` when the Stop preview is incomplete. The debugger follows the investigation steps and returns the cause, evidence and smallest fix. trume saves the diagnosis to `.trume/advice.md`. The main thread or implementer follows the fix steps.

1. **Investigate.**
   - Read the whole error and stack trace: file paths, line numbers, codes.
   - Reproduce it reliably; if you cannot, gather more data instead of guessing.
   - Check what changed: `git diff`, recent commits, config, dependencies.
   - Across several components (CI → build → app, API → service → DB), log what enters and leaves each boundary once to see **where** it breaks.
   - Error deep in a call chain → trace the bad value back to its source: `references/root-cause-tracing.md`.
2. **Compare.** Find similar code that works and list every difference, however small.
3. **Hypothesize.** Write one hypothesis: "X is the root cause because Y". Test it with the smallest change, one variable at a time. Wrong → a new hypothesis, never a second fix on top.
4. **Fix.** First a failing test that reproduces the bug (`trume:tdd`), then one fix at the source. No "while I'm here" changes. Run the whole suite.
5. **After the fix**, make the bug impossible where cheap: `references/defense-in-depth.md`. Flaky timing (sleeps, timeouts, races) → `references/condition-based-waiting.md`.

Stop signs: "quick fix for now", "let me just try X", several changes in one run, a fix proposed before the data flow is traced. Go back to step 1.

If trume escalates after repeated failures, read the evidence under `trume/06-implementation/<Fxxx-slug>/` or `.trume/escalation.md` for standalone checks. Report the cause or best hypothesis and continue independent work. Record an environmental cause with its error and the handling it needs.

<!-- Adapted in part from obra/superpowers (MIT, Copyright (c) 2025 Jesse Vincent); see NOTICE. -->

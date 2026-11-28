# Plan self-review

Run this yourself with the spec open, after the whole plan is written.

1. **Spec coverage.** For every REQ, point to the task that implements it. List any gap and fix it.
2. **Step scan.** Each step lets the implementer write exactly one reasonable thing. A line that decides nothing ("TBD", "handle edge cases", "add validation", "write tests for the above") is a gap; a step that already contains the full code is too much.
3. **Name consistency.** Types, signatures and property names used in later tasks match the ones defined in earlier tasks. A name no task defines is a bug in the plan.
4. **Edge cases.** List the inputs and failure modes the spec implies but no test exercises yet (empty input, boundaries, errors, permissions, concurrency), most likely first. Give each one a test in the task that owns the code. Every `IF … THEN` REQ is one of them.
5. **Dependencies.** Tasks that share a file depend on each other or are merged; no circular `Depends`.

# Native harness boundaries

This rule is mandatory for every session and delegated agent working in this repository. Apply it to implementation, fixes, refactors, and reviews.

- Never add, restore, or keep trume behavior that duplicates a responsibility already handled by Claude Code or Codex for that host. This includes permission prompts, sandbox enforcement, native subagent model configuration, and context-limit notices. A fallback or extra layer still counts as duplication.
- Before adding or changing a hook, guard, or workflow check, verify what each affected host handles natively. If one host leaves a gap that trume must cover, implement only the missing behavior for that host. Record the specific gap and the evidence in the change description.
- Keep trume checks focused on its own workflow contracts, including protected project state, locked tests, task phases, and review requirements. Reject changes that duplicate native behavior.

# Verification

All automated verification must run on GitHub-hosted Actions runners. Do not run the automated test suite, typecheck, lint, build, or bundle smoke test locally.

Push the working branch and verify that the workflow for the exact pushed commit SHA passes every check. Use `release.yml` for `main` and `ci.yml` for development branches. The workflow must run the full automated test suite, typecheck, lint, build, and bundle smoke test. Wait for the run to finish before reporting success. If any check fails, read its job log, fix the failure, push the fix, and verify the new commit's run.

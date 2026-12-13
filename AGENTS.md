# Native harness boundaries

This rule is mandatory for every session and delegated agent working in this repository. Apply it to implementation, fixes, refactors, and reviews.

- Never add, restore, or keep trume behavior that duplicates a responsibility already handled by Claude Code or Codex for that host. This includes permission prompts, sandbox enforcement, native subagent model configuration, and context-limit notices. A fallback or extra layer still counts as duplication.
- Before adding or changing a hook, guard, or workflow check, verify what each affected host handles natively. If one host leaves a gap that trume must cover, implement only the missing behavior for that host. Record the specific gap and the evidence in the change description.
- Keep trume checks focused on its own workflow contracts, including protected project state, locked tests, task phases, and review requirements. Reject changes that duplicate native behavior.

# Karpathy-inspired coding principles

1. **Think before coding.** Read the affected code and its contracts. State assumptions that affect the result, surface meaningful trade-offs, and ask when repository evidence cannot resolve an ambiguity that would change the implementation.
2. **Keep the solution simple.** Choose the smallest readable implementation that meets the requirement and handles supported inputs. Reuse existing patterns and add abstractions only when they remove real complexity.
3. **Keep changes surgical.** Tie each edit to the request. Follow the surrounding style, preserve unrelated work, and remove unused code introduced by your own changes.
4. **Work toward verifiable outcomes.** Define observable success criteria before implementing. For multi-step work, pair each step with a check. Use regression coverage for bugs where existing tests would miss them. Verify through the workflow below and fix any failures before calling the work complete.

Adapted from the [Karpathy-inspired coding guidelines](https://github.com/multica-ai/andrej-karpathy-skills/blob/main/CLAUDE.md).

# Test budget

Follow `mattpocock-skills:tdd`. Every test must earn its place.

- Each test names the REQ (and TC, when the plan has one) it proves. A behavior with no REQ gets no test.
- Test one behavior once, at one seam, through the public interface. Do not repeat the same check at unit, integration and CLI level.
- Put several inputs for one behavior in one table-driven test instead of one test per input.
- Do not test wording in Markdown guidance (SKILL.md, README, AGENTS.md). Test only structural rules that break the product, such as a skill a hook names that does not exist, or a broken reference link.
- Do not test one-line wrappers, types, getters or private helpers.
- Mock only system boundaries: file system, child processes, clock, network and console. Do not stub trume's own modules, except to inject a failure that cannot be reached any other way.
- A bug fix adds one regression test, not a suite.
- Delete a test that a sibling test already covers. Fewer, sharper tests beat more tests.

# Verification

All automated verification must run on GitHub-hosted Actions runners. Do not run the automated test suite, typecheck, lint, build, or bundle smoke test locally.

Push the working branch and verify that the workflow for the exact pushed commit SHA passes every check. Use `release.yml` for `main` and `ci.yml` for development branches. The workflow must run the full automated test suite, typecheck, lint, build, and bundle smoke test. Wait for the run to finish before reporting success. If any check fails, read its job log, fix the failure, push the fix, and verify the new commit's run.

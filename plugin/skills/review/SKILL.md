---
name: review
description: "Use when a diff needs independent review against requirements and repo standards. Read-only; ends with VERDICT: pass or VERDICT: fail."
metadata:
  author: trume
  tags: [trume, code-review]
---

# Independent review (trume)

Review in a fresh, separate read-only context in both modes. When delegating a review, wait for the verdict before advancing the workflow. Check the spec against its Research, Brainstorm (when present) and Grill documents. When a Brainstorm exists, a missing or token `**Strongest objection:**` (one that no reasonable opponent would raise, or that the same paragraph answers away), or a Grill that records the user's pick without stating that objection, is a finding. Check `trume/00-baseline/baseline.md` against its evidence or the overlay against its asset, draft and score. Include `Reviewed: <project-relative document path>` before the final verdict. trume records code reviews in `trume/06-implementation/<Fxxx-slug>/`.

**100% read-only:** never edit, create or delete any file.

For a branch or PR review outside the task gate, use `references/branch-review.md` to pin the diff and locate its spec and standards. For Plan, use `../plan/references/self-review.md` on the exact draft against the approved spec, design, architecture and code. Check every TC's owner and literal Expected value.

1. **Collect.** The current diff (`.trume/review-diff.patch`, written by trume when the task enters REVIEW, ending with the new files to read in full), the locked test files, this task's block, assigned TC rows and relevant signatures in `trume/05-plans/`, the code the task touches, the task's REQs in `trume/03-specs/<Fxxx-slug>.md`, `trume/glossary.md` and `trume/adr/` if they exist (a name that conflicts with the glossary or a change that breaks an ADR is a finding), and the repo's standards (`CONTRIBUTING.md`, `CODING_STANDARDS.md`, lint config, `CLAUDE.md`/`AGENTS.md` if present). Then search the repo for the callers of every exported symbol the diff changes, and the error paths no test covers: a caller outside the diff that breaks is a Spec finding. For a code review, read only this list; open Research, Brainstorm, Grill, other tasks or other features only when a finding needs them.
2. **Spec axis.** For each REQ: missing, partial, or implemented but wrong? Anything in the diff nobody asked for (scope creep)? Quote the REQ for each finding. Also fail:
   - hardcoding or fake branches that only exist to pass the tests;
   - an assigned TC with no matching locked test naming its REQ and TC or asserting its literal Expected value through the agreed seam;
   - a planned Edge case without a matching assertion at the agreed interface, or a refactor that changes required behavior, errors or side effects,
   - unhandled edge cases (empty input, boundaries, errors, every `IF … THEN` REQ);
   - rewriting something already in `trume/component-catalog.md` (give the catalog entry to use);
   - real personal data (names, emails, phones, addresses, photos) in fixtures, seeds, examples or screenshots: synthetic data only;
   - for tasks that touch auth, user input, files, shell, network or secrets: a CRITICAL or HIGH finding from the `trume:security` skill.
3. **Standards axis.** Breaches of documented repo standards (cite the rule) are hard failures. Code smells from `references/smells.md` are judgement calls: report them, but a documented repo standard always wins and tooling-enforced rules are skipped. For each module the diff adds or reshapes, apply the deletion test from `trume:codebase-design`: a shallow module (a pass-through, an interface nearly as complex as its implementation, or one concept split across many tiny files) is a smell finding that names the deeper shape. Judge only modules in the diff. For UI tasks with an approved `trume/04-design/<Fxxx-slug>/design.md`, flag differences from the chosen preview as warnings unless they break a requirement, and check the changed screens with `../design/references/ui-review.md` (an open blocker fails).
4. Keep the axes separate: code can follow every standard and still build the wrong thing, or the reverse.
5. **Answer** with this template. Use `Reviewed: task <task ID>` for a code task or `Reviewed: <project-relative path>` for a document. For a baseline, name `trume/00-baseline/baseline.md` and check all its evidence. The last line MUST be exactly `VERDICT: pass` or `VERDICT: fail`:

```markdown
## Summary
<one short paragraph>

## Issues
### Spec
- <file:line — problem and fix> | None.
### Standards
- <file:line — rule or smell, and fix> | None.

Reviewed: <project-relative path or task ID prefixed by "task ">
VERDICT: pass
```

Fail only for Spec findings and hard Standards breaches; judgement-call smells alone do not fail a review.

<!-- Adapted from code-review in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

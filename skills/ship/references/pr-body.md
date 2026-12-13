# PR body template

```markdown
## Summary
- <one line per change>

## Review
<N issues (X critical fixed, Y informational) | "No issues.">
- [file:line] <informational issue>

## Evidence
- <before and after at the relevant interface, with a screenshot or output when available>
- <verification commands and results, or the pending run for the pushed SHA>

## Merge risk
<affected callers or systems, whether the change can be reversed, and any rollout or rollback steps>
```

Add `Closes #n` when the commits or the branch name an issue, and "Tests: skipped by user." when `--skip-tests` was used. In a workspace, end with `Part of <feature id> (<feature name>); repo: <key>.`

Use the project glossary for the summary and put the check results next to the claim they verify. Refresh pending evidence with the run URL for the exact head SHA after CI finishes.

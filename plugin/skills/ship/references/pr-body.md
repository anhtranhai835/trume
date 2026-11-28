# PR body template

```markdown
## Summary
- <one line per change>

## Review
<N issues (X critical fixed, Y informational) | "No issues.">
- [file:line] <informational issue>

## Checks (local)
- <one line per check from step 7: ✓ or ✗ and the command>

## Changes
<git diff --stat, trimmed to the main files>
```

Add `Closes #n` when the commits or the branch name an issue, and "Tests: skipped by user." when `--skip-tests` was used. In a workspace, end with `Part of <feature id> (<feature name>); repo: <key>.`

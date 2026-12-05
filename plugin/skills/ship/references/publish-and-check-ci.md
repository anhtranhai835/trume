# Publish and check CI

10. **Push and PR**: `git push -u origin <branch>` (never force; if rejected, one `git pull --rebase origin <branch>`, rerun step 7, push again). Write the body from `pr-body.md`, then `gh pr create --base <base> --title "<title>" --body-file <file>`, or `gh pr edit` when the branch already has a PR. Link an issue named in the commits or branch (`Closes #n`).
11. **CI** (skip with `--no-watch`): `gh pr checks --watch --fail-fast`. ✗ → `gh run view <id> --log-failed`, find the root cause (`trume:debug`); a CI environment problem is reported, not fixed in code. Fix → steps 5–7, commit `fix: …`, push. At most 3 fix rounds, then STOP with the check name, what was tried and the log link.

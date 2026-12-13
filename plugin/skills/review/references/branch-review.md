# Review a branch or PR

Confirm the requested base or the PR's base, then pin the head SHA and merge base. Check that the diff contains changes. For a local working review include tracked edits and list and read untracked files. For a PR use the diff for its pinned head. Record the reviewed range and commit list.

Use the originating issue or spec when linked, a path supplied by the user, or the matching trume feature spec. Read the repository's documented standards and the bundled smell reference. If there is no spec after checking, say that the Spec axis could not be verified.

Review Standards and Spec independently. Use two fresh read-only reviewers in parallel when the host and project mode support it, or make separate passes over the same evidence. Give each the same pinned diff and only the sources for its axis. For each finding cite the changed location, the requirement or documented rule, and the practical consequence. Label code smells as judgement calls and skip anything tooling already enforces.

Report both axes and the highest-impact finding within each. For an active trume REVIEW task, use the generated diff, locked tests, and required Reviewed and VERDICT lines in the main skill.

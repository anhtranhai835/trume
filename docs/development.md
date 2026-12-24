# Development and releases

The CLI entry point is `src/cli.ts`. Command handling lives in `src/cli/` and hook dispatch and guard target collection live in `src/hooks/`. Project setup and native agent files live in `src/install/`. Core workflow modules cover feature approvals and evaluation, task changes and locks, and worktree merging and cleanup. Skill and template overlay code lives in `src/overlays/`.

Run all automated verification on GitHub-hosted Actions runners. Push your working branch and wait for every check on the exact pushed commit SHA to pass. Development branches use `ci.yml` on Ubuntu by default. A push to `main` uses `release.yml` to run the same checks before publishing the plugin. You can follow a branch run from your terminal.

```bash
git push -u origin HEAD
gh run list --commit "$(git rev-parse HEAD)" --workflow ci.yml
gh run watch <run-id> --exit-status
```

CI typechecks, lints, and builds the plugin. It then runs the Bun test suite with two workers and checks the built plugin. A Node 22 smoke test checks the bundle inside and outside a trume project. To test on Windows, open **Actions → CI → Run workflow** and select `windows-latest`. Only Linux enforces the 100% coverage threshold.

## Releasing to npm and GitHub Packages

Set the new version in `plugin/package.json`, `plugin/.claude-plugin/plugin.json`, `plugin/.claude-plugin/marketplace.json` and `plugin/.codex-plugin/plugin.json`, rename `## Unreleased` in `CHANGELOG.md` to that version, and merge to `main`. Then push a matching tag from `main`:

```bash
git tag v1.1.1 && git push origin v1.1.1
```

`publish.yml` checks that the tag is on `main` and matches every version field, then runs the full checks. It publishes the same `@anhtranhai835/trume` tarball to npm and GitHub Packages before creating the GitHub release. Stable versions use `latest` and pre-releases such as `1.2.0-beta.1` use `next`. A branch push publishes to neither registry.

The npm trusted publisher for `publish.yml` needs permission to run `npm publish`. GitHub Packages uses the workflow's `GITHUB_TOKEN` with `packages: write`. Check the package visibility on GitHub after the first publish.

If a release stops partway through, rerun the failed job. It reuses the tarball from npm when available. To copy an existing npm version to GitHub Packages, run **Actions → Publish to npm and GitHub Packages → Run workflow** on `main`. This copies the version in `plugin/package.json` and leaves npm and GitHub Releases unchanged.


# Release plan format

`trume/release-plan.md`, newest release first:

```markdown
# Release plan

## Release 1.4.0 — 2026-11-27

Features: F003 Checkout, F004 Invoices
Status: planned | in progress | released | rolled back

### Preconditions
- [ ] Every feature is closed and its PRs are merged into the default branch
- [ ] Every dependency is released or in this release
- [ ] Seed data and fixtures use synthetic data only

### Steps

| # | Feature | Repo | Branch / tag | Preconditions | Deploy | Verify | Rollback | Owner | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | F003 | api | v1.4.0 | DB backup taken | `npm run migrate` | `npm run migrate:status` | `npm run migrate:down` | user | pending |
| 2 | F003 | api | v1.4.0 | step 1 ok | `fly deploy` | `curl -f https://api.example.test/health` | `fly releases rollback` | user | pending |

### Notes
- Old mobile clients still call `/v1/cart`; keep it until 2026-12-31.
```

Result is `pending`, `ok` or `failed`. A step marked "no safe rollback" names who approved it.

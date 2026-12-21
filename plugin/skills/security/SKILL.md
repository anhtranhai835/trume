---
name: security
description: "Use to review security risks in auth, input, file paths, shell, networking, secrets or dependencies. Rate each finding and suggest a fix."
metadata:
  author: trume
  tags: [trume, security]
---

# Security check (trume)

**Read-only:** report findings with fixes; never edit code, never run a fix command (`npm audit fix`), never print a secret value.

1. **Scope.** During `trume:review`, read the task scope in `trume/05-plans/<Fxxx-slug>.md`, `.trume/review-diff.patch` and the code it calls. On request, scan the selected folder or repo. Skip `node_modules/`, build output, `.git/`.
2. **Secrets.** Search for literal credentials: provider key and token prefixes, private key blocks, connection strings with a password, and string literals assigned to names like `password`, `secret`, `token` or `api_key` (regexes in `references/secret-patterns.md`). Drop placeholders (`YOUR_API_KEY`, `xxx`), values read from the environment, and test fixtures. Check that `.env*` files are not tracked (`git ls-files .env*`) and are in `.gitignore`.
3. **Dependencies** (whole-repo scans and releases; in a review only when the diff changes a manifest or lockfile). Run the audit of the project's package manager: `npm audit --json`, `bun audit`, `pnpm audit`, `pip-audit`, `cargo audit`, `govulncheck ./...`. If the tool is missing, say so; do not install it.
4. **Risky code.** Find the places where outside input reaches something powerful: queries built from strings, HTML written without escaping, shell commands built from strings, file paths taken from a request, code evaluated at runtime, untrusted data deserialized, non-cryptographic randomness used for tokens, certificate checks turned off, credentials written to logs (regexes in `references/vulnerability-patterns.md`). Read the code around each place and keep only real issues: can untrusted input get there?
5. **Auth boundaries.** For each new or changed entry point (route, handler, CLI command, hook): who may call it, where that is checked, and what happens with a missing or expired credential or a wrong role.
6. **Rate** each finding: `CRITICAL` (exposed live secret, unauthenticated remote code or data access), `HIGH` (exploitable with normal access), `MEDIUM` (needs unusual conditions), `LOW` (hardening).
7. **Report** in chat, most severe first:

```markdown
## Security
| Severity | Category | Where | Finding | Fix |
| --- | --- | --- | --- | --- |
| HIGH | Injection | src/db.ts:42 | Query built by string concatenation from req.query | Use a parameterized query |
```

Replace secret values with `<REDACTED>` and tell the user to rotate any real credential found. "None found" lists the checks that ran.

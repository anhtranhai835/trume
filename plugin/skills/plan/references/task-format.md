# Task format in trume/05-plans/<Fxxx-slug>.md

Gates parse these lines in code, so keep the exact shape: a `### T<nn>` heading, plain `- Name:` fields (no bold), and `- [ ]` checklist items.

```markdown
## Tasks

### T01 Session API
- REQ: REQ-1, REQ-2
- Files: src/session.ts, test/session.test.ts
- Depends:
- [ ] Test: `REQ-1` creates a session that expires after 30 minutes (literal times, fake clock)
- [ ] Test: `REQ-2` locks the account after the 5th failure within 10 minutes
- [ ] Code: `createSession(userId: string, now: Date): Session` in src/session.ts
- [ ] Run `bun test test/session.test.ts`: all pass

### T02 Login form
- REQ: REQ-3
- Files: src/login-form.tsx, test/login-form.test.tsx
- Depends: T01
- [ ] …
```

Rules the gates check:

- Every task has `- REQ:` with at least one `REQ-n` from the spec, `- Files:` (comma-separated) and at least one `- [ ]` item.
- `- Depends:` only names tasks that exist in the plan (leave it empty when none).
- Every REQ of the spec belongs to at least one task.

What makes a step unambiguous (one reasonable thing to write):

- **Test step:** the test's name, the REQ id it names, and the exact expected values from the spec.
- **Code step:** the exact signature (name, parameters, return type) and the file it lives in; a body only for an algorithm the signature and tests do not determine.
- **Verification step:** the command and the output that means it passed.
- **Reuse:** name the existing function or catalog entry to use instead of rewriting it.

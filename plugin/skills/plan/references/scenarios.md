# From REQs to edge tests

Read one approved REQ at a time. Identify the public operation, preconditions and observable promise. Consider each dimension below. Explore several examples for the relevant dimensions and combine them where the interaction changes the result.

| Dimension | Example probes |
| --- | --- |
| Actor | First visit, returning user, automated client |
| Input | Blank, Unicode, exact limit, one past it |
| Timing | Overlap, timeout, retry after a lost response |
| Scale | Empty page, last item, maximum batch |
| State | Cancel, resume after interruption, repeat a completed step |
| Environment | Keyboard, locale, time zone, offline device |
| Failure | Partial write, unavailable storage, failed recovery |
| Authorization | Wrong owner, revoked role, expired session |
| Integrity | Duplicate key, stale version, missing reference |
| Integration | Replayed event, incompatible response, dependency outage |
| Compliance | Retention limit, redaction, deletion request |
| Business | Rounding boundary, quota reset, overlapping rules |

Prioritize data loss and access errors, then broken workflows and recoverable errors. Deduplicate identical triggers and outcomes. Keep distinct risks even when one parameterized test can cover several. If a case needs an unspecified product decision, resolve it in Spec before promising a result.

Write at least one concrete case per REQ in the checklist of a task that owns it. Use one line per case and the exact form below. For a simple REQ, use the nearest meaningful boundary of its stated behavior. Never invent a new requirement to fill a row.

```markdown
- [ ] Edge REQ-2 [Authorization] another customer looks up the pickup => no pickup details are returned
- [ ] Edge REQ-2 [State] the owner looks up a cancelled pickup => the status is cancelled
```

TEST maps each item to a named assertion or parameterized example. Tick it only once the assertion passes. Preserve the text so completion can be checked against the approved plan.

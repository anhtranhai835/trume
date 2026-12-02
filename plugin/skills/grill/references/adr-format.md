# ADR format

ADRs live in `trume/adr/` with sequential numbers: `0001-slug.md`, `0002-slug.md`. Create the folder with the first ADR. Number a new one by taking the highest existing number plus one.

```md
# {Short title of the decision}

{1-3 sentences: the context, what was decided, and why.}
```

An ADR can be a single paragraph. Its value is recording that a decision was made and why. Add these sections only when they carry real value:

- **Considered Options**: when the rejected alternatives are worth remembering.
- **Consequences**: when non-obvious downstream effects need calling out.

## When a decision changes

The code says what the app does and stays the source of truth for it. An ADR adds why. When the code moves on from an ADR, write a new ADR for the new decision, list the old approach under its Considered Options ("we did this, and dropped it, because..."), and remove the old ADR; Git keeps it. Also remove any ADR that fails the bar below.

## When to write one

All three must be true:

1. **Hard to reverse**: changing your mind later costs something real.
2. **Surprising without context**: a future reader will wonder why it was done this way.
3. **The result of a real trade-off**: there were genuine alternatives and one was picked for specific reasons.

What qualifies:

- **Architectural shape.** "The write model is event-sourced, the read model is projected into Postgres."
- **Integration patterns between parts.** "Ordering and Billing talk through domain events, not synchronous HTTP."
- **Technology choices with lock-in.** Database, message bus, auth provider, deployment target. Only the ones that would take months to swap.
- **Boundary and scope decisions.** "Customer data is owned by the customer service; others reference it by ID." The explicit no's matter as much as the yes's.
- **Deliberate deviations from the obvious path.** "Manual SQL instead of an ORM because X." These stop the next engineer from "fixing" something deliberate.
- **Constraints not visible in the code.** Compliance rules, partner API response-time contracts.
- **Non-obvious rejected alternatives**, so nobody proposes them again in six months.

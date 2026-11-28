# What makes a test worth keeping

Start every test by writing down which wrong production change it should catch. If you cannot name one, the test checks nothing useful: pick a behavior a caller can observe instead.

## Keep

- It drives the code the way a caller does, through the exported function, route, command or rendered screen.
- It still passes after an internal rewrite that keeps behavior; its name says what the user gets, not how the code works.
- It checks one outcome. Several `expect` lines are fine when they describe that one outcome.
- Expected values are written out by hand: literals, a small table of inputs and outputs, or a fixture you checked yourself.

```typescript
test("REQ-3: a visit booked for a past date is rejected", async () => {
  const result = await bookVisit({ patientId: "P-1", date: "2020-01-01" });
  expect(result).toEqual({ ok: false, error: "date-in-past" });
});
```

## Rewrite

- **Coupled to internals:** it stubs the code's own helpers, calls private functions, counts internal calls, or reads the database directly to see the result. A safe refactor breaks it.
- **Self-confirming:** it computes the expected value with the same logic as the code, so it cannot fail.
- **Constant check:** it only pins a value or wording somebody chose (`expect(LIMIT).toBe(3)`). Test the behavior the value controls: "the fourth upload is refused".
- **Double check:** it only proves a stub was called, not what the product did.

```typescript
// Rewrite: same formula as the code
expect(totalFee(lines)).toBe(lines.reduce((sum, line) => sum + line.fee, 0));

// Keep: hand-checked numbers
expect(totalFee([{ fee: 120 }, { fee: 80 }])).toBe(200);

// Rewrite: looks behind the interface
await registerPatient({ name: "Test Patient" });
expect(await db.select("patients").where({ name: "Test Patient" })).toHaveLength(1);

// Keep: reads the result back the way a caller would
const patient = await registerPatient({ name: "Test Patient" });
expect((await findPatient(patient.id))?.name).toBe("Test Patient");
```

## What to cover

Cover the promises the code makes at its edges. Plain constructors, getters, constants and pass-through wrappers need a test only when they validate, normalize, fill in defaults, derive values or have side effects.

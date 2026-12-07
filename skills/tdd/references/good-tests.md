# Tests through public interfaces

Before adding a case, name the behavior a caller would lose if it were broken. Drive that behavior through the entry point agreed in the task or spec. Check the result through the same public interface or another interface the caller already uses.

```typescript
test("REQ-4 gives the owner access to a newly saved draft", async () => {
  const { id } = await saveDraft({ owner: "editor-1", title: "April schedule" });
  const draft = await readDraft(id, { requester: "editor-1" });
  expect(draft?.title).toBe("April schedule");
});
```

The assertion still means something if storage moves or helper calls change. Use hand-worked expectations, a spec example, or an independently verified fixture. A test that repeats the production calculation can repeat the same mistake.

A case should have one reason to fail. Assertions about private state, helper calls or an internal query tend to fail on harmless rewrites. Test those details through the outcome they affect. Use a separate case when a caller can observe a distinct failure mode.

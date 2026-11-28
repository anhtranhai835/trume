# Condition-based waiting

Flaky tests often guess timing with fixed delays: they pass on a fast machine and fail under load or in parallel. Wait for the condition you care about, not for a guessed duration.

Use when a test has `setTimeout`/`sleep`, is flaky, times out in parallel, or waits for async work. Do not use it when the timing itself is the behavior under test (debounce, throttle); then document why the fixed time is needed.

```typescript
// BEFORE: guessing
await new Promise((r) => setTimeout(r, 50));
expect(getResult()).toBeDefined();

// AFTER: waiting for the condition
await waitFor(() => getResult(), "result");
expect(getResult()).toBeDefined();
```

```typescript
async function waitFor<T>(
  condition: () => T | undefined | null | false,
  description: string,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const result = condition();
    if (result) return result;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${description} after ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
```

Typical conditions: an event in a list, a state value, a count reached, a file existing. Always give a timeout with a clear message.

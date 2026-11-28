# Defense in depth

One check at one place "fixes the bug"; checks at every layer the data passes "make the bug impossible". Add them after the root cause is fixed, only where cheap and where invalid data really flows.

1. **Entry point:** reject obviously invalid input at the API boundary (empty, missing, wrong type, path that does not exist).
2. **Business logic:** check the data makes sense for this operation (`projectDir` required before creating a workspace).
3. **Environment guard:** refuse dangerous operations in the wrong context (in tests, refuse `git init` outside the temp folder).
4. **Debug instrumentation:** log the context (inputs, cwd, stack) just before the risky operation, for the next investigation.

```typescript
function createProject(name: string, dir: string) {
  if (!dir.trim()) throw new Error("dir cannot be empty");
  if (!existsSync(dir)) throw new Error(`dir does not exist: ${dir}`);
  // ...
}
```

Each layer catches cases the others miss: different code paths, mocks that skip the entry point, other platforms. Test each guard with the bad input it rejects.

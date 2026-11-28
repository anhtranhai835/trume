# Root-cause tracing

Bugs often show up deep in a call chain (a command run in the wrong folder, a file written to the wrong place, a DB opened with the wrong path). Fixing where the error appears treats the symptom. Trace back to the original trigger and fix there.

1. **Observe the symptom:** `Error: git init failed in ~/project/packages/core`.
2. **Immediate cause:** the code that directly fails, e.g. `execFile("git", ["init"], { cwd: projectDir })`.
3. **What called it, with which value?** Walk up the chain: `createWorktree(projectDir)` ← `Session.init()` ← `Session.create()` ← the test.
4. **Keep tracing up** until the value turns bad: `projectDir = ""`, and an empty `cwd` means `process.cwd()`, the source folder.
5. **Original trigger:** the test read `context.tempDir` before `beforeEach` set it.
6. **Fix at the source** (make `tempDir` throw when read too early), then add guards at the layers in between (`defense-in-depth.md`).

When you cannot trace by reading, instrument the failing operation once:

```typescript
console.error("DEBUG git init", { directory, cwd: process.cwd(), stack: new Error().stack });
```

Use `console.error` in tests (loggers may be silenced), run once, and read the stacks: which test file, which line, which parameter repeats.

Something appears during the test run but you do not know which test causes it → run the test files one by one and stop at the first one that produces it (bisect).

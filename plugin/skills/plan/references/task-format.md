# Task blocks

Write task blocks as Markdown under `## Tasks` in `trume/05-plans/<Fxxx-slug>.md`. Use a unique `### T<nn> <title>` for each task. Use plain field labels and separate paths with commas. List existing task IDs in `- Depends:` or leave the value empty.

```markdown
## Tasks

### T01 Register a pickup with a confirmation number
- REQ: REQ-1
- Files: src/pickup.ts, test/pickup.test.ts
- Depends:
- [ ] Edge REQ-1 [Timing] retry with the same request ID => return the original confirmation number
- [ ] Test through the pickup API that a new pickup returns a confirmation number. Name REQ-1 in the test and verify red.
- [ ] Implement pickup registration and run the configured pickup test. Verify that REQ-1 passes.

### T02 Show an existing pickup from its confirmation number
- REQ: REQ-2
- Files: src/pickup.ts, test/pickup.test.ts
- Depends: T01
- [ ] Edge REQ-2 [Input] look up an unknown confirmation number => return a not-found error
- [ ] Test through the pickup API that an existing confirmation number returns its pickup time. Name REQ-2 and verify red.
- [ ] Implement lookup and verify that both pickup behaviors pass.
```

Each block needs at least one current spec ID on `- REQ:`, project-relative paths on `- Files:`, and at least one `- [ ]` item. In a workspace, include the repo folder in paths. List the product and test files the task edits, plus any other writes it owns. Cover every spec REQ with at least one `- [ ] Edge REQ-n [dimension] trigger => expected result` item in a task listing that REQ.

Give the implementer the public interface, expected outcome and a runnable check for each slice. Name the existing component or adapter to reuse when that saves investigation. Leave implementation details that the spec and checks already determine to the implementer.

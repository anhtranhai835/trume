# Task blocks

Write task blocks under `## Tasks`. Give each a unique `### T<nn> <title>` heading. Use plain field labels and comma-separated paths and IDs.

```markdown
## Tasks

### T01 Register a pickup with a confirmation number
- REQ: REQ-1
- Files: src/pickup.ts, test/pickup.test.ts, trume/architecture.md
- Depends:
- Tests: TC-1, TC-2
- Path: POST /pickups → registerPickup → pickup store → HTTP response
- Interfaces: registerPickup(input: PickupRequest): PickupResponse
- [ ] Tests: TC-1 and TC-2 in test/pickup.test.ts pass through POST /pickups.
- [ ] Reuse: Use the pickup writer identified in Existing Code for first submissions and retries.
- [ ] Contract: Verify the API returns 201 for a new pickup and 200 with the same confirmation for a retry.
- [ ] Edge REQ-1 [Timing] retry request r-01 => 200 {"confirmation":"P-001"}
- [ ] Update the pickup component and request ID in trume/architecture.md.
```

- **REQ** lists current spec IDs. Cover each spec REQ with at least one `- [ ] Edge REQ-n [dimension] trigger => expected result` item in an owning task. Cite the same observable result in the Test Plan.
- **Files** lists project-relative source, test and documentation files the task owns. Include the repo folder in a workspace. One task must list `trume/architecture.md` if Components or Data Model changes.
- **Depends** names the tasks that must finish first. Leave it empty for an independent task.
- **Tests** lists the task's Test Plan IDs. Assign each TC to exactly one task and use the same task ID in its table row.
- **Path** describes how a caller reaches the affected behavior from start to finish.
- **Interfaces** copies the signatures this task exposes or uses from Program Design. Use `None.` for a task with no applicable signatures.

Give the implementer concrete checklist items for the test files and cases, reuse decisions, contracts and edge cases or UI states. Tick an item only after verifying its result. Keep the approved text and append `— changed: <reason>` or `— skipped: <reason>` when the work differs or is dropped.

Read each task with the approved spec and its assigned cases. Size it so it can be verified in one task workspace. If a preparatory change can land on its own, put it before the first slice that needs it.

For a wide migration that cannot fit a single vertical slice, plan expand–contract. Introduce the compatible new form alongside the old one, migrate callers in independently verifiable batches, then remove the old form after every caller has moved. Put the expand task in each batch's `Depends` and all migrate batches in the contract task's `Depends`. Every batch must be able to pass its locked tests before merging. When compatibility between forms cannot keep the suite green, keep the change within a single task and verify the whole transition at its public seam.

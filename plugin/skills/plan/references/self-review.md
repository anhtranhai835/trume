# Verify the plan before presenting it

- Check Product Review against the approved spec and chosen mock-up or spec examples. Confirm the stated user outcome and scope carry through each layer.
- Check the Existing Code inventory against the writers and callers in the repo. Account for every table write and side effect. Verify cited paths, searches and reuse choices. Review the architecture changes with the existing architecture open. Confirm that a task updates `trume/architecture.md` if Components or Data Model changes.
- Check the code blocks, public signatures and call graph in Program Design against the contracts. Accept `None.` for inapplicable subsections when the feature has at most three tasks, no new dependency and no schema migration. The Existing Code table still needs a row.
- Walk the matrix from REQ to TC to task and back. Each spec REQ needs at least one unique TC with a seam, concrete input and literal expected result from the spec. Check that each TC appears in exactly one task's Tests field, the row points to that task, and the task lists the TC's REQ.

- Walk the approved spec from REQ to task to check. Confirm every REQ has an Edge item owned by a task that lists it. Each check should state the input or action and the expected result. If a required error or boundary case has no check, add it to the task that delivers the behavior.
- Read each task on its own with its cases and signatures. Check its Path identifies a usable end-to-end slice and its Interfaces match Program Design. Check the checklist names specific tests, reuse, contracts and edge cases or UI states. Fold a layer-only task into the first slice that uses it.
- Check the paths against the tree and give new files a clear role. Compare the interfaces and vocabulary used by tasks that depend on each other. Account for the selected UI states and migration evidence when they apply.
- Walk the dependencies from tasks that can start now to the last task. Every blocker must exist, every chain must terminate, and tasks that write the same file must run in sequence or share one task.

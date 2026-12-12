# Verify the plan before advancing

- Walk the approved spec from REQ to task to check. Confirm every REQ has an Edge item owned by a task that lists it. Each check should state the input or action and the expected result. If a required error or boundary case has no check, add it to the task that delivers the behavior.
- Read each task on its own. A caller should get a useful result when the task passes, even if later tasks are still open. Fold a layer-only task into the first slice that uses it.
- Check the paths against the tree and give new files a clear role. Compare the interfaces and vocabulary used by tasks that depend on each other. Account for the selected UI states and migration evidence when they apply.
- Walk the dependencies from tasks that can start now to the last task. Every blocker must exist, every chain must terminate, and tasks that write the same file must run in sequence or share one task.

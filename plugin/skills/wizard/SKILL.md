---
name: wizard
description: "Prepare a short interactive wizard for human-only provisioning, dashboard steps, or a manual release or migration cutover."
---

# Wizard (trume)

Use a wizard when setup or a release step requires the operator to act in a service you cannot operate. Complete authorized automatable work yourself. Keep production and migration approval in the existing `trume:release` or Evaluate flow.

1. **Scope.** Read the existing setup, workflow or release instructions. Determine which manual actions remain, the current and target state, and the exact destination of each value. Confirm the stages and identify steps that require a separate cutover decision.
2. **Map.** Give each stage one named purpose, exact dashboard or terminal steps, and an observable completion check. Verify the real UI or command. For secrets, direct the operator to the provider's secret-entry UI or the project's existing hidden-input tooling. Print only the key names and destinations.
3. **Author.** Copy `references/wizard-template.sh` to a scratch file. Fill the stages in dependency order, set the stage count and give safe restart instructions. A stage may open a verified URL or guide a terminal action. Use the project's existing configuration commands for persisted values. Keep host permissions and trume's protected state in their normal paths.
4. **Verify and hand off.** Check shell syntax in the permitted verification environment. Trace each action to its destination and expected result using synthetic values for any dry run. Give the operator the command and the completion evidence to return. Record the verified outcome in the existing release plan or migration evidence.

Commit a wizard only when the user needs a repeatable setup procedure in the repo.

<!-- Adapted from wizard in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

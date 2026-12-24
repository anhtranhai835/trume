---
name: release
description: "Use when merged features need deploying. Plan the deployment order across repos, with a verification and rollback step for each."
metadata:
  author: trume
  tags: [trume, deployment]
---

# Release (trume)

The agent coordinates release execution. Get the user’s plain-word go-ahead before switching production, then run the authorized step yourself when the host permits.

1. **Select.** Run `trume status`. Use the requested scope and the Delivery rows under `trume/07-evaluation/`.
2. **Check** that PRs are merged into each repo's default branch and feature dependencies are released or included. Use `trume:ship` for pending PRs. Continue any release preparation that the failed check leaves open.
   For each confirmed merge without a documentation audit for that SHA, including PRs merged outside Ship, run the read-only `docs-manager` audit from `trume:ship`. Record any docs, README or CHANGELOG gaps in the release notes for that repo. Skip duplicate findings for the same merge.
3. **Order.** Dependencies first; inside that, by kind of step: database migration → shared packages → backend → mobile → web → feature flags or config. A backend change that breaks old clients gets a note: old app versions stay in use.
4. **Fill** each step: feature, repo, branch or tag, preconditions, deploy command, verify command, rollback, owner. Take the commands from the repo (package scripts, CI files, README); write `ask the user` when none is found. A step with no safe rollback (destructive migration) is marked and needs the user's approval.
5. **Agree.** Check the order from the dependencies and ask about genuine rollout risks in plain words. Then add the release at the top of `trume/release-plan.md` in the format of `references/release-plan.md`; keep older releases below.
6. **Walk.** For each step in order: check its preconditions and ask in plain words before a production cutover. Run authorized steps yourself when the host permits. Use `trume:wizard` for a multi-step procedure that only the operator can perform. Record the verification result. If a step fails, stop, show the rollback of that step and of the earlier steps that depend on it, and ask the user what to do.
7. Mark the release `released` after every step verifies successfully.

Seed data and examples in the plan use synthetic data only.

## Troubleshooting

- **A dependency is not released:** release it first or include it in this release; never order around it.
- **The user withholds the go-ahead for a cutover:** stop at that step, keep the earlier verified steps, and leave the release unmarked.

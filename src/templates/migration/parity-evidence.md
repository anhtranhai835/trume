---
template: migration/parity-evidence
feature: {feature}
task: null
unit: {unit}
date: {date}
status: draft
verdict: pending
---

# Parity evidence for {unit}

<!-- Before implementation, fill the Legacy row, Steps, Legacy Result and Legacy run. -->

## Environment

| Side | User | Data / tenant | Language |
| --- | --- | --- | --- |
| Legacy | | | |
| New | | | |

## Steps

<!-- Record the inputs and the steps to repeat on each system. -->

## Legacy Result

<!-- Record the observed legacy response or side effects. -->

## Target Result

<!-- Repeat the steps with the same user, data and language. Record the observed target response or side effects. -->

## Evidence

<!-- For the legacy run, give the command or run reference and its observed outcome. For the automated test, give only the path of a project-relative file matching paths.tests. After its assertions pass, the test should emit TRUME_PARITY_PASS followed by a space and that same path in the suite output. -->
- Legacy run:
- Automated test:

## Verdict

<!-- Explain the comparison and set the frontmatter verdict to matches-legacy, target-bug or approved-deviation. For intentional differences, cite each approved DEV-ID here. Set status to done when complete. -->

## Cutover Grill

<!-- Record the cutover questions, answers and decision about readiness for this unit. -->

## Rollback

<!-- Describe the trigger for rollback and how to return this unit to the legacy system. -->

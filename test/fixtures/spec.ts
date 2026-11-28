export const decisions = [
	"| ID | Decision | Choice | Alternatives | Why | Source |",
	"| --- | --- | --- | --- | --- | --- |",
	"| D-1 | Error handling | Return a message | Ignore the error | A reversible default | assumed |",
].join("\n");

export const deliveryRow =
	"\n| app | 1234567 | feat/login | https://github.com/example/app/pull/1 | green |\n";
export const completedArchitecture = "---\nstatus: done\n---\n# Architecture\n";

export const specSections = [
	"## User Stories",
	"- As a user, I want to complete the workflow so that I can finish my work.",
	"  - Acceptance criteria: the workflow completes (REQ-1).",
	"",
	"## Interface Contracts",
	"### Exposed by this feature",
	"None.",
	"### Required from others",
	"None.",
	"",
	"## Definition of Done",
	"- [ ] Changed screens match the chosen design where applicable.",
	"- [ ] Fixtures use synthetic data.",
	"",
	"## Decisions",
	decisions,
	"",
	"## Changelog",
	"| Date | Change | Reason |",
	"| --- | --- | --- |",
	"",
].join("\n");

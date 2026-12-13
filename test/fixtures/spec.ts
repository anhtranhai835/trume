import { spyOn } from "bun:test";
import * as delivery from "../../src/core/delivery.ts";
import { git, headCommit } from "./git.ts";

export const decisions = [
	"| ID | Decision | Choice | Alternatives | Why | Source |",
	"| --- | --- | --- | --- | --- | --- |",
	"| D-1 | Error handling | Return a message | Ignore the error | A reversible default | assumed |",
].join("\n");

// A Delivery row for the commit that holds the code being closed.
export const deliveryRow = (commit: string, repo = "app") =>
	`\n| ${repo} | ${commit} | feat/login | https://github.com/example/${repo}/pull/1 | green |\n`;
export const completedArchitecture = [
	"---",
	"status: done",
	"---",
	"# Architecture",
	"",
	"## Stack",
	"TypeScript on Node.",
	"",
	"## Structure",
	"One src folder.",
	"",
	"## Cross-Cutting Decisions",
	"Errors are returned as messages.",
	"",
].join("\n");

export const specSections = [
	"## Problem",
	"The workflow requires manual intervention.",
	"",
	"## Examples",
	"- REQ-1: first login → create session.",
	"",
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

export function mockPassingDelivery() {
	return spyOn(delivery, "pullRequestProof").mockImplementation(
		(dir) => `${headCommit(dir)}\tfeat/login\ttrue`,
	);
}

export function setDeliveryRemote(dir: string, repo = "app") {
	git(dir, "remote", "add", "origin", `https://github.com/example/${repo}.git`);
}

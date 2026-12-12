import { expect, test } from "bun:test";
import { evaluationReportProblems } from "../src/core/feature-evaluation.ts";

const report = (rows: string[]) =>
	[
		"## What Was Built",
		"Login.",
		"## Tests",
		"- Command: bun test",
		"- Exit code: 0",
		"## Assumptions To Check",
		"None.",
		"## Input Sections Used",
		"None.",
		"## Input Sections Skipped",
		"None.",
		"## Delivery",
		"| Repository | Commit | Branch | PR | CI |",
		"| --- | --- | --- | --- | --- |",
		...rows,
	].join("\n");
const row = (repo: string) =>
	`| ${repo} | 1234567 | feat/login | https://github.com/example/${repo}/pull/1 | green |`;

test("workspace Delivery needs a real row for each changed repo only", () => {
	const workspace = { repos: ["api", "web"], shipped: ["api"] };
	expect(
		evaluationReportProblems(
			report([row("api")]).replace("Login.", ""),
			workspace,
		),
	).toContain("Fill ## What Was Built");
	// An unchanged web repo needs no PR.
	expect(evaluationReportProblems(report([row("api")]), workspace)).toEqual([]);
	expect(evaluationReportProblems(report([row("app")]), workspace)).toEqual([
		"Delivery names app, which is not a workspace repo (api, web)",
		"Delivery has no row for api",
	]);
	expect(
		evaluationReportProblems(report([row("api")]), {
			...workspace,
			shipped: ["api", "web"],
		}),
	).toEqual(["Delivery has no row for web"]);
	expect(
		evaluationReportProblems(
			report([row("api")]).replace(
				"https://github.com/example/api/pull/1",
				"https://gitlab.com/example/api/-/merge_requests/1",
			),
			workspace,
		),
	).toEqual([]);
});

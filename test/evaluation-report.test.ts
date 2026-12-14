import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	evaluationProblems,
	evaluationReportProblems,
	featureMentionedReqs,
} from "../src/core/feature-evaluation.ts";
import { stagePath } from "../src/core/layout.ts";
import { parseProjectConfig } from "../src/core/project.ts";
import type { Feature } from "../src/core/state.ts";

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

test("REQ-4 TC-1 upgrades keep unrecorded tests out of evaluation coverage", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-evaluation-"));
	try {
		const feature: Feature = {
			id: "F001",
			name: "Login",
			route: "feature",
			phase: "evaluate",
			layeredPlan: true,
			testReqs: { "login.test.ts": ["REQ-1"] },
		};
		writeFileSync(join(root, "login.test.ts"), "// REQ-1");
		writeFileSync(join(root, "old.test.ts"), "// REQ-2 TC-1 REQ-99");
		const config = parseProjectConfig("schemaVersion: 1\nmode: docs\n");
		expect(featureMentionedReqs(root, feature, config).mentioned).toEqual(
			new Map([["REQ-1", ["login.test.ts"]]]),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("REQ-4: Evaluate finds planned TCs in feature-locked tests for their REQs", async () => {
	const root = mkdtempSync(join(tmpdir(), "trume-evaluation-"));
	const feature: Feature = {
		id: "F001",
		name: "Login",
		route: "feature",
		phase: "evaluate",
		layeredPlan: true,
		tasks: [
			{
				id: "T01",
				title: "Login",
				reqs: ["REQ-1", "REQ-2"],
				files: ["test/login.test.ts", "test/errors.test.ts"],
				depends: [],
				tests: ["TC-1", "TC-2"],
				done: true,
			},
		],
		testReqs: {
			"test/login.test.ts": ["REQ-1"],
			"test/errors.test.ts": ["REQ-2"],
			"test/unrelated.test.ts": [],
		},
	};
	const config = parseProjectConfig("schemaVersion: 1\nmode: docs\n");
	const write = (relative: string, content: string) => {
		const file = join(root, relative);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
	};
	try {
		write(
			stagePath(feature, "spec"),
			'## Requirements\n- REQ-1: Show "Session created".\n- REQ-2: Show "Invalid email".\n',
		);
		const matrix = [
			"## Test Plan",
			"| TC | REQ | Seam | Given / Input | Expected | Task |",
			"| --- | --- | --- | --- | --- | --- |",
			"| TC-1 | REQ-1 | login | valid email | Session created | T01 |",
			"| TC-2 | REQ-2 | login | invalid email | Invalid email | T01 |",
		];
		write(stagePath(feature, "plan"), matrix.join("\n"));
		write("test/login.test.ts", 'test("REQ-1 TC-10: retry login", () => {});');
		write(
			"test/errors.test.ts",
			'test("REQ-2 TC-2 TC-1: invalid email", () => {});',
		);
		write("test/unrelated.test.ts", 'test("REQ-1 TC-1: old case", () => {});');

		expect((await evaluationProblems(root, feature, config)).problems).toEqual([
			"trume/project.yaml has no commands.test",
			"TC-1 is not mentioned by this feature's locked tests for REQ-1",
		]);
		write(
			"test/login.test.ts",
			'test("REQ-1 TC-1: create a session", () => {});',
		);
		expect((await evaluationProblems(root, feature, config)).problems).toEqual([
			"trume/project.yaml has no commands.test",
		]);
		write(stagePath(feature, "plan"), matrix.slice(0, -1).join("\n"));
		expect((await evaluationProblems(root, feature, config)).problems).toEqual([
			"trume/project.yaml has no commands.test",
			"TC-2 is missing from Test Plan",
		]);
		write(stagePath(feature, "plan"), "## Tasks\nNone.\n");
		expect((await evaluationProblems(root, feature, config)).problems).toEqual([
			"trume/project.yaml has no commands.test",
			"The plan has no test cases to evaluate",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

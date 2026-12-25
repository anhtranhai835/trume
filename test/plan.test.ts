import { describe, expect, test } from "bun:test";
import { plannedFile, plannedFilesOverlap } from "../src/core/globs.ts";
import {
	approvedSpecRevision,
	checklistProblems,
	copyTaskBlock,
	edgeCaseProblems,
	markdownLines,
	parallelOverlaps,
	parsePlan,
	planTestCases,
	sameTaskScope,
	sectionBodies,
	specProblems,
	specReqs,
} from "../src/core/plan.ts";
import { layeredLoginPlan } from "./fixtures/plan.ts";
import { specSections } from "./fixtures/spec.ts";

const spec = (requirements: string, open = "None.") =>
	`## Goal\nLogin.\n\n## Requirements\n${requirements}\n\n## Out of Scope\nOAuth.\n\n## Open Questions\n${open}\n\n${specSections}`;

describe("spec validator", () => {
	test("accepts REQ lines and an empty open-question section", () => {
		const text = spec(
			"- REQ-1: A valid email creates a session.\n- REQ-2: A wrong one shows an error.",
		);
		expect(specProblems(text)).toEqual([]);
		expect(specReqs(text)).toEqual(["REQ-1", "REQ-2"]);
		expect(specProblems(spec("- REQ-1: x", "<!-- empty -->"))).toEqual([]);
		expect(specProblems(spec("- REQ-1: x", "- None"))).toEqual([]);
	});

	test("reads a Decisions table that text introduces", () => {
		const text = spec("- REQ-1: x").replace(
			"## Decisions\n",
			"## Decisions\nSettled in the grill.\n\n",
		);
		expect(specProblems(text)).toEqual([]);
	});

	test("keeps an acceptance line that starts with As a inside its story", () => {
		const text = spec("- REQ-1: x").replace(
			"  - Acceptance criteria: the workflow completes (REQ-1).",
			"  - As a result, the workflow completes.\n  - Acceptance criteria: done (REQ-1).",
		);
		expect(specProblems(text)).toEqual([]);
	});

	test("Bug 13: Markdown stories distinguish malformed sentences from missing criteria", () => {
		const text = spec("- REQ-1: x");
		const sentence = "Write each user story as “As a …, I want … so that …”.";
		for (const [story, problems] of [
			["1. As a user, I want access so that I can work.", []],
			["- **As a user**, I want access so that I can work.", []],
			["### US-1: As an editor, I want access so that I can work.", []],
			["As a user,\nI want access,\nso that I can work.", []],
			["As a user, I want access.", [sentence]],
			["As a user, I need access so that I can work.", [sentence]],
		] as const) {
			const input = text.replace(/^- As a user,.*$/m, story);
			expect(specProblems(input)).toEqual([...problems]);
		}
		const extra = "As a user,\nI want REQ-1 so that I can work.";
		const input = text.replace(
			"## Interface Contracts",
			`${extra}\n\n## Interface Contracts`,
		);
		expect(specProblems(input)).toEqual([
			"Each user story needs acceptance criteria citing a requirement ID",
		]);
	});

	test("reports missing REQ ids, duplicates and open questions", () => {
		expect(specProblems(spec("- Users can log in."))).toEqual([
			"Requirements has no line with a REQ-n id",
			"give this requirement a REQ-n id: Users can log in.",
			"Each user story needs acceptance criteria citing a requirement ID",
		]);
		// One untagged bullet among tagged ones would reach no task or test.
		expect(
			specProblems(spec("- REQ-1: a\n  - detail of REQ-1\n- Export to CSV.")),
		).toEqual(["give this requirement a REQ-n id: Export to CSV."]);
		expect(specProblems(spec("- REQ-1: a\n- **REQ-2**: b"))).toEqual([
			"write REQ-2 as a bullet: - REQ-2: …",
		]);
		expect(specProblems(spec("- REQ-1: a\n- REQ-1: b"))).toEqual([
			"REQ-1 is duplicated",
		]);
		expect(specProblems(spec("- REQ-1: a", "- Use OAuth?"))).toEqual([
			"Open Questions still has unsettled questions",
		]);
		expect(
			specProblems(spec("- REQ-1: a").replace("### Required from others", "")),
		).toContain(
			"Interface Contracts needs exposed and required interfaces, or None for either",
		);
	});

	test("REQ-1 R6-09: task IDs must end at a word boundary", () => {
		const content = plan.replace("T01 Login", "T01_Login");
		const { tasks } = parsePlan(content, ["REQ-1", "REQ-2"]);
		expect(tasks.map(({ id }) => id)).toEqual(["T02"]);
	});

	test("REQ-1 reports requirements that are not bullets and accepts detail lines", () => {
		const unread = "write REQ-2 as a bullet: - REQ-2: …";
		for (const [line, problems] of [
			["1. REQ-2: b", [unread]],
			["### REQ-2: b", [unread]],
			["+ REQ-2: b", [unread]],
			["| REQ-2 | b |", [unread]],
			["**REQ-2**: b", [unread]],
			["REQ-2 — b", [unread]],
			["  - **REQ-2**: b", [unread]],
			["REQ-1 also covers b.", []],
			["### Non-Functional\n- None.", []],
			["  - REQ-1 applies here too", []],
			["  - REQ-1: b", ["REQ-1 is duplicated"]],
			[
				"  - [NEEDS CLARIFICATION: which timeout?]",
				["Resolve every [NEEDS CLARIFICATION] marker"],
			],
		] as const)
			expect(specProblems(spec(`- REQ-1: a\n${line}`))).toEqual([...problems]);
	});

	test("requires each approved spec revision to append a changelog row", () => {
		const firstRow = "| 2026-11-26 | Initial scope | Agreed in Grill |\n";
		const approved = spec("- REQ-1: Start a session.") + firstRow;
		const edited = approved.replace(
			"Start a session.",
			"Start a secure session.",
		);
		const options = { previous: approvedSpecRevision(approved) };
		const missing =
			"Append a new Changelog row before approving an edited spec";
		expect(specProblems(approved, options)).toEqual([]);
		expect(specProblems(edited, options)).toContain(missing);
		expect(
			specProblems(edited.replace("Initial scope", "Secure sessions"), options),
		).toEqual([
			"Keep the approved Changelog rows first, in their order. Put this one back: | 2026-11-26 | Initial scope | Agreed in Grill |",
		]);
		expect(
			specProblems(
				`${edited}| 2026-11-27 | Secure sessions | User requested |\n`,
				options,
			),
		).toEqual([]);
	});
});

const plan = `## Tasks

### T01 Login API
- REQ: REQ-1
- Files: src/login.ts, src/login.test.ts
- Depends:
- [x] write the login function
- [ ] add logging — skipped: not needed yet

### T02 Errors
- REQ: REQ-2
- Files: \`src/errors.ts\`
- Depends: T01
- [ ] return clear errors
`;

describe("plan parser", () => {
	test("REQ-1: parses a layered plan with literal cases and retains task-only compatibility", () => {
		const parsed = parsePlan(layeredLoginPlan, ["REQ-1"], true);
		expect(parsed.problems).toEqual([]);
		expect(parsed.tasks[0]).toMatchObject({
			id: "T01",
			tests: ["TC-1"],
			path: "login → create session",
			interfaces: "login(id: string): Login",
		});
		expect(planTestCases(layeredLoginPlan)).toEqual([
			{
				id: "TC-1",
				req: "REQ-1",
				seam: "Login",
				given: "first login",
				expected: "create session",
				task: "T01",
			},
		]);
		const original = parsed.tasks[0];
		const revised = parsePlan(
			layeredLoginPlan.replace(
				"first login | create session",
				"first login | create a private session",
			),
			["REQ-1"],
			true,
		).tasks[0];
		const ticked = parsePlan(
			layeredLoginPlan.replace("- [ ] Tests:", "- [x] Tests:"),
			["REQ-1"],
			true,
		).tasks[0];
		if (!original || !revised || !ticked) throw new Error("Expected T01");
		expect(sameTaskScope(original, revised)).toBe(false);
		expect(sameTaskScope(original, ticked)).toBe(true);
		expect(parsePlan(plan, ["REQ-1", "REQ-2"]).problems).toEqual([]);
	});

	test("REQ-1: reports structure errors and uncovered or misassigned test cases", () => {
		const invalid = layeredLoginPlan
			.replace("## Product Review", "## Notes")
			.replace("src/login.ts:12 | extend", "src/login.ts | copy")
			.replace(/~~~ts\ntype Login[^\n]+\n~~~/, "type Login = string")
			.replace("login → createSession", "login, createSession")
			.replace(", trume/architecture.md", "")
			.replace("- Path: login → create session", "- Path: ")
			.replace("- Interfaces: login(id: string): Login", "- Interfaces: ")
			.replace("- Tests: TC-1", "- Tests: TC-1, TC-8")
			.replace(
				"| TC-1 | REQ-1 | Login | first login | create session | T01 |",
				[
					"| TC-1 | REQ-2 | Login | first login | | T01 |",
					"| TC-1 | REQ-2 | Login | second login | create session | T01 |",
					"| TC-3 | REQ-88 | Login | third login | create session | T09 |",
					"| CASE-4 | REQ-1 | Login | fourth login | create session | T01 |",
				].join("\n"),
			);
		expect(parsePlan(invalid, ["REQ-1", "REQ-2"], true).problems).toEqual([
			"The plan needs a filled Product Review section",
			"Each Existing Code row needs a subject, path:line or none found: <search>, and a valid verdict",
			"Types needs a fenced code block or None.",
			"Call Graph needs a caller → callee edge or None.",
			"A task must list trume/architecture.md in Files when Components or Data Model changes",
			"T01 needs a Path field",
			"T01 needs an Interfaces field or None.",
			"TC-1 needs a Seam, Given / Input and Expected value",
			"TC-1 names REQ-2, which is not assigned to T01",
			"TC-1 is duplicated in Test Plan",
			"TC-1 names REQ-2, which is not assigned to T01",
			"TC-3 names REQ-88, which is not in the spec",
			"TC-3 must appear in Tests of exactly its Test Plan task (T09)",
			"Invalid Test Plan ID: CASE-4",
			"TC-8 is listed in Tests but is not in Test Plan",
			"REQ-1 has no case in Test Plan",
			"REQ-2 is not covered by any task",
		]);
	});
	test("Edge checks belong to the task and need both trigger and outcome", () => {
		const tasks = (item: string) =>
			parsePlan(
				plan
					.replace("write the login function", item)
					.replace("return clear errors", "Edge REQ-2 [Input] blank => error"),
				["REQ-1", "REQ-2"],
			).tasks;
		const valid = "Edge REQ-1 [Timing] retry => one session";
		expect(edgeCaseProblems(tasks(valid))).toEqual([]);
		for (const item of [
			"Edge REQ-2 [Timing] retry => one session",
			"Edge REQ-1 [Timing] retry => ",
			"Edge REQ-1 [] retry => one session",
			"<!-- Edge REQ-1 [Timing] retry => one session -->",
		]) {
			expect(edgeCaseProblems(tasks(item)).join(" ")).toContain("Edge REQ-1");
		}
		const old = tasks("write the login function");
		expect(edgeCaseProblems(old, old)).toEqual([]);

		// A second task sharing the REQ cannot hide a removed case on replan.
		const shared = tasks(valid);
		shared[1]?.reqs.push("REQ-1");
		expect(edgeCaseProblems(shared.slice(1), shared).join(" ")).toContain(
			"Edge REQ-1",
		);
	});

	test("reads tasks with REQ, files, dependencies and checklist", () => {
		const parsed = parsePlan(plan, ["REQ-1", "REQ-2"]);
		expect(parsed.problems).toEqual([]);
		expect(parsed.tasks).toEqual([
			{
				id: "T01",
				title: "Login API",
				reqs: ["REQ-1"],
				files: ["src/login.ts", "src/login.test.ts"],
				depends: [],
				checkItems: ["write the login function", "add logging"],
			},
			{
				id: "T02",
				title: "Errors",
				reqs: ["REQ-2"],
				files: ["src/errors.ts"],
				depends: ["T01"],
				checkItems: ["return clear errors"],
			},
		]);
	});

	test("keeps nested brace glob alternatives together in Files", () => {
		const content = plan.replace(
			"src/login.ts, src/login.test.ts",
			"src/components/*.{ts,tsx}, src/{auth/{login,logout},session}.ts",
		);
		expect(parsePlan(content, ["REQ-1", "REQ-2"]).tasks[0]?.files).toEqual([
			"src/components/*.{ts,tsx}",
			"src/{auth/{login,logout},session}.ts",
		]);
	});

	test("REQ-1 reports tasks and requirement lists it cannot read", () => {
		for (const [content, problem] of [
			[
				plan.replace("### T02 Errors", "## Phase 2\n### T02 Errors"),
				"write the heading of T02 as ### T02 … under ## Tasks",
			],
			[plan.replace("### T02", "### Task T02"), "write the heading of T02"],
		] as const)
			expect(parsePlan(content, ["REQ-1", "REQ-2"]).problems).toContainEqual(
				expect.stringContaining(problem),
			);
		const noted = plan
			.replace("src/login.ts,", "src/login.ts (new),")
			.replace("- [ ] add", "* [ ] add");
		expect(parsePlan(noted, ["REQ-1", "REQ-2"]).tasks[0]).toMatchObject({
			files: ["src/login.ts", "src/login.test.ts"],
			checkItems: ["write the login function", "add logging"],
		});
	});

	test("reads bold and star-bullet task fields", () => {
		const styled = plan
			.replace("- Depends: T01", "- **Depends**: T01")
			.replace("- REQ: REQ-2", "* REQ: REQ-2")
			.replace("- Files: `src/errors.ts`", "- **Files:** `src/errors.ts`");
		expect(parsePlan(styled, ["REQ-1", "REQ-2"]).tasks[1]).toMatchObject({
			reqs: ["REQ-2"],
			files: ["src/errors.ts"],
			depends: ["T01"],
		});
	});

	test("a ./ prefix does not hide shared folders or globs", () => {
		expect(plannedFilesOverlap("./src/auth/**", "src/auth/**")).toBe(true);
		expect(plannedFilesOverlap("./src/auth/", "src/auth/login.ts")).toBe(true);
		expect(plannedFilesOverlap("src/deep/login.ts", "src/**/login.ts")).toBe(
			true,
		);
		expect(plannedFilesOverlap("src/auth/**", "src/**/login.ts")).toBe(true);
		expect(plannedFilesOverlap("src/auth/**", "test/**/login.ts")).toBe(false);
		expect(
			plannedFilesOverlap(
				"src/components/*.{ts,tsx}",
				"src/components/Button.tsx",
			),
		).toBe(true);
		expect(
			plannedFilesOverlap(
				"src/components/*.{ts,tsx}",
				"src/components/Button.css",
			),
		).toBe(false);
		expect(
			plannedFile("src/components/Button.tsx", ["src/components/*.{ts,tsx}"]),
		).toBe(true);
		expect(
			plannedFile("src/app/[id]/page.tsx", ["src/app/[id]/page.tsx"]),
		).toBe(true);
		expect(
			plannedFilesOverlap("src/app/[id]/page.tsx", "src/app/about/page.tsx"),
		).toBe(false);
		expect(plannedFilesOverlap("src/auth/a.ts", "src/auth/[ab].ts")).toBe(true);
		expect(
			plannedFilesOverlap("src/{auth,user}/index.ts", "test/index.ts"),
		).toBe(false);
	});

	test("a backslash folder entry covers the files inside it", () => {
		expect(plannedFile("src/auth/login.ts", ["src\\auth\\"])).toBe(true);
		expect(plannedFile("src/other/login.ts", ["src\\auth\\"])).toBe(false);
	});

	test("a lowercase dependency still names the task", () => {
		const lower = plan.replace("- Depends: T01", "- Depends: t01");
		expect(parsePlan(lower, ["REQ-1", "REQ-2"]).tasks[1]?.depends).toEqual([
			"T01",
		]);
	});

	test("checklists and REQs inside fenced examples are not real", () => {
		const fenced = plan.replace(
			"- [ ] return clear errors\n",
			"- [ ] return clear errors\n```md\n- [ ] Example\n```\n",
		);
		expect(parsePlan(fenced, ["REQ-1", "REQ-2"]).tasks[1]?.checkItems).toEqual([
			"return clear errors",
		]);
		const text = spec(
			"- REQ-1: Start a session.\n```md\n- REQ-99: Example\n```",
		);
		expect(specReqs(text)).toEqual(["REQ-1"]);
		expect(specProblems(text)).toEqual([]);
	});

	test("flags shared files only between tasks that may run in parallel", () => {
		const task = (id: string, files: string[], depends: string[] = []) => ({
			id,
			title: id,
			reqs: ["REQ-1"],
			files,
			depends,
		});
		expect(
			parallelOverlaps([
				task("T01", ["src/a.ts", "src/shared.ts"]),
				// Runs after T01 through T02: may share T01's files.
				task("T02", ["src/b.ts"], ["T01"]),
				task("T03", ["src/shared.ts"], ["T02"]),
				// Independent of T01 and T03: sharing is a parallel overlap.
				task("T04", ["src/shared.ts", "src/b.ts"]),
				// A dependency cycle must not loop forever.
				task("T05", ["src/c.ts"], ["T06"]),
				task("T06", ["src/c.ts"], ["T05"]),
			]),
		).toEqual([
			"T01 and T04 both list src/shared.ts",
			"T02 and T04 both list src/b.ts",
			"T03 and T04 both list src/shared.ts",
		]);
	});

	test("reports uncovered REQs, unknown dependencies and empty tasks", () => {
		const broken = `## Tasks\n\n### T01 A\n- REQ: REQ-1\n- Files: a.ts\n- Depends: T09\n- [ ] x\n\n### T01 B\n- Files: b.ts\n`;
		expect(parsePlan(broken, ["REQ-1", "REQ-3"]).problems).toEqual([
			"T01 is duplicated",
			"T01 has no REQ line",
			"T01 has no checklist",
			"T01 depends on T09, which is not in the plan",
			"REQ-3 is not covered by any task",
		]);
		expect(parsePlan("## Tasks\n<!-- empty -->\n", []).problems).toEqual([
			"The plan has no tasks (### T01 …)",
		]);
		const malformed = broken
			.replace("T09", "T-02")
			.replace("T01 B", "T02 B\n- REQ: REQ-1\n- [ ] y");
		expect(parsePlan(malformed, ["REQ-1"]).problems.join("\n")).toContain(
			"T-02",
		);
	});

	test("reports dependency loops, REQs missing from the spec and empty Files", () => {
		const block = (id: string, extra: string) =>
			`### ${id} ${id}\n- REQ: REQ-1\n- Files: ${id}.ts\n${extra}- [ ] x\n`;
		const looped = `## Tasks\n\n${block("T01", "- Depends: T02\n")}\n${block("T02", "- Depends: T01\n")}\n${block("T03", "- Depends: T03\n")}`;
		expect(parsePlan(looped, ["REQ-1"]).problems).toEqual([
			"tasks depend on each other in a loop: T01 -> T02 -> T01",
			"tasks depend on each other in a loop: T03 -> T03",
		]);
		const typo = `## Tasks\n\n### T01 A\n- REQ: REQ-1, REQ-99\n- Files: ,\n- [ ] x\n`;
		expect(parsePlan(typo, ["REQ-1"]).problems).toEqual([
			"T01 has no Files line",
			"T01 names REQ-99, which is not in the spec",
		]);
	});
});

describe("task checklist", () => {
	test("Bug 11: literal skipped and changed fields stay in unticked edge cases", () => {
		for (const item of [
			"Edge REQ-2 [state] payload flag - skipped: true => return 204",
			"Edge REQ-2 [state] payload flag — skipped: true => return 204",
			"Edge REQ-2 [CLI] dry-run summary => prints - skipped: 0",
			"Edge REQ-2 [CLI] dry-run summary => prints - changed: 1",
		]) {
			const text = plan.replace("return clear errors", item);
			const parsed = parsePlan(text, ["REQ-1", "REQ-2"]);
			expect(parsed.tasks[1]?.checkItems).toEqual([item]);
			expect(parsed.checkedTaskIds.has("T02")).toBe(false);
			const explained = `${text.trim()} -- skipped: reused`;
			expect(checklistProblems(explained, "T02", [item])).toEqual([]);
		}
	});

	test("needs every item ticked or explained before the task is done", () => {
		expect(checklistProblems(plan, "T01")).toEqual([]);
		expect(checklistProblems(plan, "T02")).toEqual([
			"T02: not ticked and no reason given: return clear errors",
		]);
		const changed = plan.replace(
			"- [ ] return clear errors",
			"- [ ] return clear errors — changed: use one shared error code",
		);
		expect(checklistProblems(changed, "T02")).toEqual([]);
		const noReason = plan.replace(
			"- [ ] return clear errors",
			"- [ ] return clear errors — skipped:",
		);
		expect(checklistProblems(noReason, "T02")).toEqual([
			"T02: not ticked and no reason given: return clear errors — skipped:",
		]);
	});

	test("rejects a checklist whose approved items were deleted", () => {
		const approved = ["return clear errors"];
		const emptied = plan.replace("- [ ] return clear errors\n", "");
		expect(checklistProblems(emptied, "T02", approved)).toEqual([
			"T02 has no checklist items",
		]);
		// A ticked duplicate cannot stand in for the unfinished approved item.
		const swapped = plan.replace(
			"- [ ] return clear errors",
			"- [x] write the login function",
		);
		expect(checklistProblems(swapped, "T02", approved)).toEqual([
			"T02: approved checklist items were removed or reworded: return clear errors; restore them",
		]);
		const ticked = plan.replace(
			"- [ ] return clear errors",
			"- [x] return clear errors",
		);
		expect(checklistProblems(ticked, "T02", approved)).toEqual([]);
	});

	test("copies one task block from the task's plan into the parent's", () => {
		const ticked = plan.replace(
			"- [ ] return clear errors",
			"- [x] return clear errors",
		);
		const parent = plan.replace(
			"- [x] write the login function",
			"- [ ] other",
		);
		const merged = copyTaskBlock(parent, ticked, "T02") ?? "";
		expect(merged).toContain("- [x] return clear errors");
		expect(merged).toContain("- [ ] other");
		const first = ticked.split("### T02")[0]?.trimEnd() ?? "";
		expect(copyTaskBlock(parent, first, "T01")).toContain(
			"not needed yet\n\n### T02 Errors",
		);
		expect(copyTaskBlock(parent, ticked, "T09")).toBeUndefined();
	});
});

describe("fenced examples", () => {
	const fence = "```";
	test("a heading inside a code block is not a task or a section", () => {
		const withExample = `## Tasks\n\n### T01 Real\n- REQ: REQ-1\n- Files: a.ts\n- [ ] do it\n\n${fence}md\n### T02 Example\n- REQ: REQ-9\n${fence}\n`;
		expect(
			parsePlan(withExample, ["REQ-1"]).tasks.map((task) => task.id),
		).toEqual(["T01"]);
		const spec = `## Requirements\n- REQ-1: real\n\n## Notes\n${fence}\n## Requirements\n- REQ-9: example\n${fence}\n`;
		expect(specReqs(spec)).toEqual(["REQ-1"]);
	});
});

describe("fenced examples", () => {
	test("an inline triple-backtick span does not open a fence", () => {
		const plan = "### T01 First\n```foo``` is inline\n### T02 Second\nBody\n";
		expect(markdownLines(plan).filter(({ fenced }) => fenced)).toEqual([]);
	});

	test("an inner ``` does not close a longer fence", () => {
		const text = "````md\n```\n### T09 Fake\n```\n````\n### T01 Real\n";
		const fenced = markdownLines(text).map(({ fenced }) => fenced);
		expect(fenced).toEqual([true, true, true, true, true, false, false]);
	});

	test("copyTaskBlock keeps the checklist after a fenced sub-heading", () => {
		const block = (mark: string) =>
			`### T01 Do\n\`\`\`md\n### Sub\n\`\`\`\n- [${mark}] check\n`;
		const parent = `## Tasks\n${block(" ")}### T02 Next\n`;
		const merged = copyTaskBlock(
			parent,
			`## Tasks\n${block("x")}### T02 Next\n`,
			"T01",
		);
		expect(merged).toBe(`## Tasks\n${block("x")}### T02 Next\n`);
	});

	test("REQ-1 copyTaskBlock merges the last task after main added another", () => {
		const block = (id: string, mark: string) =>
			`### ${id} Do\n\n- [${mark}] Tests: TC\n`;
		const base = `## Tasks\n\n${block("T02", " ")}`;
		const added = `\n${block("T03", " ")}`;
		expect(
			copyTaskBlock(
				base + added,
				`## Tasks\n\n${block("T02", "x")}`,
				"T02",
				base,
			),
		).toBe(`## Tasks\n\n${block("T02", "x")}${added}`);
	});

	test("copyTaskBlock copies the task in ## Tasks, not a same-named note", () => {
		const doc = (mark: string) =>
			`## Notes\n\n### T01 history\n- [ ] old note\n\n## Tasks\n\n### T01 Do\n- [${mark}] check\n`;
		const merged = copyTaskBlock(doc(" "), doc("x"), "T01");
		expect(merged).toBe(doc("x"));
		expect(
			copyTaskBlock(
				doc(" "),
				doc("x").replace("- [ ] old note", "- [x] old note"),
				"T01",
			),
		).toBe(doc("x"));
	});

	test("copyTaskBlock skips a task example inside a guidance comment", () => {
		const doc = (mark: string) =>
			`## Tasks\n<!--\n### T01 Example\n- [ ] example\n-->\n\n### T01 Do\n- [${mark}] check\n`;
		expect(copyTaskBlock(doc(" "), doc("x"), "T01")).toBe(doc("x"));
	});

	test("copyTaskBlock finds the tasks heading when it ends in a comment", () => {
		const doc = (mark: string) =>
			`## Tasks <!-- one block per task -->\n\n### T01 Do\n- [${mark}] check\n`;
		expect(copyTaskBlock(doc(" "), doc("x"), "T01")).toBe(doc("x"));
	});

	test("a comment marker in code does not hide the sections after it", () => {
		const inline =
			"## Notes\nStart a comment with `<!--`.\n\n## Screens\n- Login\n\n## End\nClose it with `-->`.\n";
		expect(sectionBodies(inline).get("Screens")).toBe("- Login");
		const fenced = `## Notes\n\`\`\`md\n<!--\n\`\`\`\n\n## Screens\n- Login\n\n\`\`\`md\n-->\n\`\`\`\n`;
		expect(sectionBodies(fenced).get("Screens")).toContain("- Login");
		expect(sectionBodies("## A\nkept <!-- gone --> text\n").get("A")).toBe(
			"kept  text",
		);
	});

	test("fields inside a fenced example are not the task's own", () => {
		const fenced = plan.replace(
			"### T02 Errors\n",
			"### T02 Errors\n```md\n- Depends: none\n- Files: example.ts\n```\n",
		);
		expect(parsePlan(fenced, ["REQ-1", "REQ-2"]).tasks[1]).toMatchObject({
			files: ["src/errors.ts"],
			depends: ["T01"],
		});
	});

	test("a CRLF plan keeps a fenced example task out of the tasks", () => {
		const crlf = plan
			.replace(
				"### T02 Errors\n",
				"```md\n### T02 Example\n```\n### T02 Errors\n",
			)
			.replaceAll("\n", "\r\n");
		const parsed = parsePlan(crlf, ["REQ-1", "REQ-2"]);
		expect(parsed.problems).toEqual([]);
		expect(parsed.tasks.map((task) => task.id)).toEqual(["T01", "T02"]);
	});
});

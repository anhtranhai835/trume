// Code checks for the spec and the plan (0 tokens): REQ ids, open questions,
// task structure, REQ coverage and per-task checklists.
import { plannedFilesOverlap } from "./globs.ts";
import { matchesHash, sha256 } from "./hash.ts";

// Lines split on "\n" with their offset and whether they sit in a ``` or ~~~
// fenced block (fence lines included), following CommonMark: a closer uses
// the opener's character, is at least as long and has no info string; a
// backtick opener whose info string holds a backtick is inline code.
export function markdownLines(
	content: string,
): { line: string; start: number; fenced: boolean }[] {
	let fence: string | undefined;
	let start = 0;
	return content.split("\n").map((line) => {
		const entry = { line, start, fenced: true };
		start += line.length + 1;
		if (fence) {
			const end = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
			if (end && end[0] === fence[0] && end.length >= fence.length)
				fence = undefined;
			return entry;
		}
		// A CRLF line keeps its \r, which `.` would not match.
		const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
		if (open?.[1] && !(open[1][0] === "`" && open[2]?.includes("`"))) {
			fence = open[1];
			return entry;
		}
		return { ...entry, fenced: false };
	});
}

// Lines outside fenced examples: an example REQ or checklist is not real.
function unfencedLines(content: string): string[] {
	return markdownLines(content).flatMap(({ line, fenced }) =>
		fenced ? [] : [line.replace(/\r$/, "")],
	);
}

// Text after each `marker` heading line (e.g. "## "), like
// split(/^## +/m).slice(1), but a heading inside a ``` or ~~~ fenced
// example is part of the text, not a new part.
function headingParts(content: string, marker: string): string[] {
	const parts: string[][] = [];
	for (const { line, fenced } of markdownLines(content)) {
		if (!fenced && line.startsWith(marker)) {
			parts.push([line.slice(marker.length).replace(/^ +/, "")]);
			continue;
		}
		parts.at(-1)?.push(line);
	}
	return parts.map((lines) => lines.join("\n"));
}

// The `<!-- … -->` comments outside fenced blocks and inline code spans, so
// an example that shows `<!--` does not hide the text after it.
// ponytail: a fence marker inside a comment still counts as a fence.
function commentRanges(content: string): [number, number][] {
	const ranges: [number, number][] = [];
	let from: number | undefined;
	for (const { line, start, fenced } of markdownLines(content)) {
		if (fenced && from === undefined) continue;
		const token = /(`+)|<!--|-->/g;
		for (let m = token.exec(line); m; m = token.exec(line)) {
			if (from !== undefined) {
				if (m[0] !== "-->") continue;
				ranges.push([from, start + m.index + 3]);
				from = undefined;
			} else if (m[1]) {
				// Skip to the end of the code span; an unclosed run is plain text.
				const close = line.indexOf(m[1], token.lastIndex);
				if (close >= 0) token.lastIndex = close + m[1].length;
			} else if (m[0] === "<!--") from = start + m.index;
		}
	}
	return ranges;
}

// The content without its comments, or with them blanked (line breaks kept)
// so offsets still point into the original.
export function stripComments(content: string, blank = false): string {
	let result = "";
	let at = 0;
	for (const [from, to] of commentRanges(content)) {
		result += content.slice(at, from);
		if (blank) result += content.slice(from, to).replace(/[^\r\n]/g, " ");
		at = to;
	}
	return result + content.slice(at);
}

// `## Heading` -> section text without guidance comments.
export function sectionBodies(
	content: string,
	marker = "## ",
): Map<string, string> {
	const sections = new Map<string, string>();
	for (const part of headingParts(stripComments(content), marker)) {
		const newline = part.indexOf("\n");
		const heading = (newline === -1 ? part : part.slice(0, newline)).trim();
		const body = newline === -1 ? "" : part.slice(newline + 1);
		sections.set(heading, body.trim());
	}
	return sections;
}

export function tableCells(line: string): string[] {
	const row = line.trim();
	if (!row.startsWith("|") || !row.endsWith("|")) return [];
	return row
		.slice(1, -1)
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim().replaceAll("\\|", "|"));
}

export const decisionsTable = [
	"| ID | Decision | Choice | Alternatives | Why | Source |",
	"| --- | --- | --- | --- | --- | --- |",
].join("\n");

export function decisionRows(content: string): string[][] {
	const rows = (sectionBodies(content).get("Decisions") ?? "")
		.split(/\r?\n/)
		.map(tableCells);
	// Text can introduce the table.
	const start = rows.findIndex(
		(row) =>
			row.join("|").toLowerCase() ===
			"id|decision|choice|alternatives|why|source",
	);
	const separator = rows[start + 1];
	if (
		start < 0 ||
		separator?.length !== 6 ||
		!separator.every((cell) => /^:?-+:?$/.test(cell))
	)
		return [];
	return rows.slice(start + 2).flatMap((row) => {
		// "Assumed" and "doc (PRD §3)" name their source too.
		const named = /^(?:user|doc|code|assumed)\b/i.exec(row[5] ?? "")?.[0];
		const source = row.length === 6 && row.every(Boolean) && named;
		return source ? [[...row.slice(0, 5), source.toLowerCase()]] : [];
	});
}

const reqPattern = /\bREQ-\d+\b/g;
const tcPattern = /\bTC-\d+\b/g;
const noneLine = /^[-*]?\s*(?:none|n\/a|—|-)?\.?$/i;

export function specReqs(content: string): string[] {
	const requirements = sectionBodies(content).get("Requirements") ?? "";
	const ids: string[] = [];
	for (const line of unfencedLines(requirements)) {
		const id = /^\s*[-*]\s*(REQ-\d+)\b/.exec(line)?.[1];
		// An indented bullet may name the requirement it details.
		const detail = /^\s+[-*]\s*REQ-\d+\b(?!\s*:)/.test(line);
		if (id && !(detail && ids.includes(id))) ids.push(id);
	}
	return ids;
}

// Requirements written as a numbered item, heading, table row or paragraph.
// specReqs reads only bullets, so these would reach no task and no test.
// untaggedRequirements reports top-level bullets.
const unreadRequirement =
	/^(?![-*]\s)\s*(?:(?:>\s*)?(?:[-+*>]|\d+[.)]|#+|\|)\s*(?:\[[ xX]\]\s*)?[*_`]*|[*_`]*(?=REQ-\d+[*_`]*(?::|\s+[—–-]\s)))(REQ-\d+)\b/;

function unreadRequirements(content: string, ids: string[]): string[] {
	const requirements = sectionBodies(content).get("Requirements") ?? "";
	const found = unfencedLines(requirements).flatMap(
		(line) =>
			// A bullet names one requirement: "- REQ-2, REQ-3: …" loses REQ-3.
			/^\s*[-*]\s*REQ-\d+((?:\s*(?:,|&|\/|and)\s*REQ-\d+)+)\s*:/
				.exec(line)?.[1]
				?.match(reqPattern) ??
			unreadRequirement.exec(line)?.[1] ??
			[],
	);
	return [...new Set(found)].filter((id) => !ids.includes(id));
}

// Top-level bullets in Requirements without an id: they would reach no task
// and no test. Indented bullets are details of the requirement above.
function untaggedRequirements(content: string): string[] {
	const requirements = sectionBodies(content).get("Requirements") ?? "";
	return unfencedLines(requirements)
		.filter(
			(line) =>
				/^[-*]\s+\S/.test(line) &&
				!/^[-*]\s*REQ-\d+\b/.test(line) &&
				!noneLine.test(line.trim()),
		)
		.map((line) => line.replace(/^[-*]\s+/, "").trim());
}

const changelogHeader = /^\|\s*Date\s*\|\s*Change\s*\|\s*Reason\s*\|$/i;
const changelogSeparator = /^\|(?:\s*:?-+:?\s*\|){3}$/;

export function approvedSpecRevision(content: string, hash?: string) {
	const changelog = sectionBodies(content).get("Changelog") ?? "";
	const rows = changelog
		.split(/\r?\n/)
		.slice(2)
		.flatMap((line) => {
			const cells = line
				.trim()
				.match(/^\|((?:\\\||[^|])+)\|((?:\\\||[^|])+)\|((?:\\\||[^|])+)\|$/);
			const values = cells?.slice(1).map((cell) => cell.trim());
			return values?.every(Boolean) ? [JSON.stringify(values)] : [];
		});
	return {
		hash: hash ?? sha256(content),
		rows,
	};
}

export function specProblems(
	content: string,
	options: {
		legacy?: boolean;
		previous?: ReturnType<typeof approvedSpecRevision>;
	} = {},
): string[] {
	const problems: string[] = [];
	const sections = sectionBodies(content);
	const ids = specReqs(content);
	if (!ids.length) problems.push("Requirements has no line with a REQ-n id");
	for (const line of untaggedRequirements(content)) {
		// "**REQ-1**: …" has an id that specReqs does not read.
		const id = /^(?:\[[ xX]\]\s*)?[(*_`]*(REQ-\d+)(?![A-Za-z\d])/.exec(line);
		problems.push(
			id
				? `write ${id[1]} as a bullet: - ${id[1]}: …`
				: `give this requirement a REQ-n id: ${line}`,
		);
	}
	for (const id of unreadRequirements(content, ids))
		problems.push(`write ${id} as a bullet: - ${id}: …`);
	const seen = new Set<string>();
	for (const id of ids) {
		if (seen.has(id)) problems.push(`${id} is duplicated`);
		seen.add(id);
	}
	if (/\[NEEDS CLARIFICATION\s*[\]:]/.test(content))
		problems.push("Resolve every [NEEDS CLARIFICATION] marker");
	if (!options.legacy && !decisionRows(content).length)
		problems.push("Decisions needs at least one row with a valid source");
	const open = sections.get("Open Questions") ?? "";
	if (open.split(/\r?\n/).some((line) => !noneLine.test(line.trim()))) {
		problems.push("Open Questions still has unsettled questions");
	}
	if (!options.legacy) {
		const [header = "", separator = ""] = (
			sections.get("Changelog") ?? ""
		).split(/\r?\n/);
		if (
			!changelogHeader.test(header.trim()) ||
			!changelogSeparator.test(separator.trim())
		)
			problems.push("Changelog needs a Date | Change | Reason table");
		const stories = sections.get("User Stories") ?? "";
		// Indented criteria can start with "As a result" inside a story.
		const blocks = stories
			.replaceAll("**", "")
			.split(
				/^(?:[ \t]+(?=[^\n]*,\s*I\s+want\b))?(?:(?:[-*+]|\d+[.)])\s+|###\s+(?:[\w-]+:\s*)?)?As an?\s+/im,
			)
			.slice(1);
		let malformed = !blocks.length;
		let missingCriteria = false;
		for (const story of blocks) {
			const [prose = ""] = story.split(
				/\r?\n[ \t]*(?=(?:[-*+]|\d+[.)])\s+|Acceptance criteria\b)/i,
				1,
			);
			const sentence =
				/^\S.*?,\s*I\s+want\s+\S.*?\s+so\s+that\s+\S[^\n]*/is.exec(prose);
			if (!sentence) {
				malformed = true;
				continue;
			}
			const criteria = story.slice(sentence[0].length);
			if (!criteria.match(reqPattern)?.some((id) => seen.has(id)))
				missingCriteria = true;
		}
		if (malformed)
			problems.push("Write each user story as “As a …, I want … so that …”.");
		if (missingCriteria)
			problems.push(
				"Each user story needs acceptance criteria citing a requirement ID",
			);
		const contracts = sections.get("Interface Contracts") ?? "";
		const directions = headingParts(contracts, "### ");
		if (
			!["Exposed by this feature", "Required from others"].every((heading) =>
				directions.some((part) => {
					const [name, ...lines] = part.split(/\r?\n/);
					return (
						name?.trim().toLowerCase() === heading.toLowerCase() &&
						lines.some((line) => line.trim())
					);
				}),
			)
		)
			problems.push(
				"Interface Contracts needs exposed and required interfaces, or None for either",
			);
		if (
			!/^\s*[-*+]\s+\[[ xX]\]\s+/m.test(
				sections.get("Definition of Done") ?? "",
			)
		)
			problems.push("Definition of Done needs a checklist");
	}
	const previous = options.previous;
	if (previous) {
		const revision = approvedSpecRevision(content);
		const priorRows = new Set(previous.rows);
		if (!matchesHash(content, previous.hash)) {
			// trume writes rows too, so the agent may not know the one it dropped.
			const moved = previous.rows.find(
				(row, index) => revision.rows[index] !== row,
			);
			if (moved)
				problems.push(
					`Keep the approved Changelog rows first, in their order. Put this one back: | ${JSON.parse(moved).join(" | ")} |`,
				);
			if (!revision.rows.some((row) => !priorRows.has(row)))
				problems.push(
					"Append a new Changelog row before approving an edited spec",
				);
		}
	}
	return problems;
}

export type PlanTask = {
	id: string;
	title: string;
	reqs: string[];
	files: string[];
	depends: string[];
	tests?: string[];
	path?: string;
	interfaces?: string;
	// Compare a task's cases when carrying completed work into a revised plan.
	testCaseVersion?: string;
	// Checklist item texts of the approved plan; each must stay in the plan.
	checkItems?: string[];
};

// An item's text without its box and its "— changed/skipped: …" reason.
function checklistNoteStart(line: string) {
	// An Edge trigger can itself describe a changed or skipped field.
	const outcome = /\]\s+Edge\s+REQ-/i.test(line) ? line.indexOf(" => ") : -1;
	const start = Math.max(0, outcome);
	const note = line
		.slice(start)
		.search(/\s+(?:—|--)\s+(?:changed|skipped):\s*\S.*$/i);
	return note < 0 ? undefined : start + note;
}

const checkItem = (line: string) =>
	line
		.slice(0, checklistNoteStart(line))
		.replace(/^\s*[-*+]\s*\[[ xX]\]\s*/, "")
		.trim();

const checklistItemDone = (line: string) =>
	/^\s*[-*+]\s*\[[xX]\]/.test(line) || checklistNoteStart(line) !== undefined;

type TaskBlock = PlanTask & {
	hasReq: boolean;
	hasFiles: boolean;
	testField?: string;
	checklist: string[];
	invalidDependencies: string[];
};

// Fields refreshed when reopening TEST and carried back on a worktree merge.
export function taskRevision(task: PlanTask) {
	const { reqs, checkItems, tests, path, interfaces, testCaseVersion } = task;
	return { reqs, checkItems, tests, path, interfaces, testCaseVersion };
}

// A finished task keeps the Files and checklist its plan ended with: trume asks
// for files that the work turned out to need, and they are no new work.
export function finishedScope(plan: string, task: PlanTask) {
	const { tasks } = parsePlan(plan, [], true);
	const now = tasks.find(({ id }) => id === task.id) ?? task;
	return { files: now.files, checkItems: now.checkItems };
}

export function sameTaskScope(previous: PlanTask, current: PlanTask): boolean {
	const scope = (task: PlanTask) => [
		task.title,
		task.reqs,
		task.files,
		task.depends,
		task.tests,
		task.path,
		task.interfaces,
		task.testCaseVersion,
	];
	return (
		JSON.stringify(scope(previous)) === JSON.stringify(scope(current)) &&
		(previous.checkItems === undefined ||
			JSON.stringify(previous.checkItems) ===
				JSON.stringify(current.checkItems))
	);
}

const field = (lines: string[], name: string) =>
	lines
		.find((line) =>
			new RegExp(
				`^\\s*[-*]\\s*(?:\\*\\*|__)?${name}\\s*(?::\\s*(?:\\*\\*|__)|(?:\\*\\*|__)?\\s*:)`,
				"i",
			).test(line),
		)
		?.replace(/^[^:]*:\s*(?:\*\*|__)?/, "");

function planFiles(value: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "{") depth++;
		else if (char === "}" && depth > 0) depth--;
		else if (char === "," && depth === 0) {
			parts.push(value.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(value.slice(start));
	return parts
		.map((file) =>
			// "src/a.ts (new)" names src/a.ts.
			file
				.replaceAll("`", "")
				.trim()
				.replace(/\s+\([^()/]*\)$/, ""),
		)
		.filter(Boolean);
}

function taskBlocks(tasks: string, layered = false): TaskBlock[] {
	return headingParts(tasks, "### ").flatMap((block) => {
		const [header = "", ...body] = block.split(/\r?\n/);
		// An example field in a fenced block is not the task's own.
		const lines = unfencedLines(body.join("\n"));
		const match = /^(T\d+)\b\s*(.*)$/.exec(header.trim());
		if (!match?.[1]) return [];
		const req = field(lines, "REQ");
		const depends = (field(lines, "Depends") ?? "")
			.replaceAll("`", "")
			.split(/[\s,]+/)
			.filter(Boolean);
		const files = planFiles(field(lines, "Files") ?? "");
		const testField = layered ? field(lines, "Tests")?.trim() : undefined;
		return [
			{
				id: match[1],
				title: (match[2] ?? "").trim(),
				reqs: req?.match(reqPattern) ?? [],
				files,
				...(layered && {
					testField,
					tests: testField?.match(tcPattern) ?? [],
					path: field(lines, "Path")?.trim(),
					interfaces: field(lines, "Interfaces")?.trim(),
				}),
				// "t01" still names T01: a lowercase id must not drop the dependency.
				depends: depends
					.filter((id) => /^T\d+$/i.test(id))
					.map((id) => id.toUpperCase()),
				invalidDependencies: depends.filter((id) => !/^T\d+$/i.test(id)),
				hasReq: Boolean(req?.match(reqPattern)),
				hasFiles: files.length > 0,
				checklist: lines.filter((line) => /^\s*[-*+]\s*\[[ xX]\]/.test(line)),
			},
		];
	});
}

export const layeredPlanSections = [
	"Product Review",
	"Architecture",
	"Program Design",
	"Test Plan",
	"Tasks",
] as const;

const architectureSections = [
	"Existing Code",
	"Components",
	"Contracts",
	"Data Model",
	"Constraints",
];
const programSections = ["Types", "Signatures", "Call Graph"];

function planTableRows(content: string, header: string[]): string[][] {
	const rows = unfencedLines(content).map(tableCells);
	const start = rows.findIndex(
		(row) =>
			row.map((cell) => cell.toLowerCase()).join("|") === header.join("|"),
	);
	const divider = rows[start + 1];
	if (
		start < 0 ||
		divider?.length !== header.length ||
		!divider.every((cell) => /^:?-{3,}:?$/.test(cell))
	)
		return [];
	const data: string[][] = [];
	for (const row of rows.slice(start + 2)) {
		if (!row.length) break;
		data.push(row);
	}
	return data;
}

export type PlanTestCase = {
	id: string;
	req: string;
	seam: string;
	given: string;
	expected: string;
	task: string;
};

function testPlanRows(content: string): string[][] {
	return planTableRows(
		content.replace(
			/^(\s*\|.*\|\s*Expected)\s+\(literal[^)]*\)(\s*\|)/im,
			"$1$2",
		),
		["tc", "req", "seam", "given / input", "expected", "task"],
	);
}

function readTestCases(rows: string[][]): PlanTestCase[] {
	return rows
		.filter((row) => row.length === 6)
		.map(
			([
				id = "",
				req = "",
				seam = "",
				given = "",
				expected = "",
				task = "",
			]) => ({
				id: id.replaceAll("`", ""),
				req: req.replaceAll("`", ""),
				seam,
				given,
				expected,
				task: task.replaceAll("`", ""),
			}),
		);
}

export function planTestCases(content: string): PlanTestCase[] {
	return readTestCases(
		testPlanRows(sectionBodies(content).get("Test Plan") ?? ""),
	);
}

export function testCaseVersion(cases: PlanTestCase[], id: string) {
	return sha256(JSON.stringify(cases.filter((entry) => entry.task === id)));
}

export function testCaseChange(task: PlanTask, cases: PlanTestCase[]) {
	if (
		task.testCaseVersion &&
		task.testCaseVersion !== testCaseVersion(cases, task.id)
	)
		return `${task.id}: approved test cases changed. Restore the approved Test Plan or reopen TEST for the revision.`;
}

function layeredPlanProblems(
	sections: Map<string, string>,
	blocks: TaskBlock[],
	specIds: readonly string[],
	rows: string[][],
	testCases: PlanTestCase[],
): string[] {
	const problems: string[] = [];
	const requireSections = (
		bodies: Map<string, string>,
		names: readonly string[],
	) => {
		for (const name of names) {
			if (!bodies.get(name))
				problems.push(`The plan needs a filled ${name} section`);
		}
	};
	requireSections(sections, layeredPlanSections);
	const architecture = sectionBodies(
		sections.get("Architecture") ?? "",
		"### ",
	);
	const program = sectionBodies(sections.get("Program Design") ?? "", "### ");
	requireSections(architecture, architectureSections);
	requireSections(program, programSections);

	const inventory = planTableRows(architecture.get("Existing Code") ?? "", [
		"table / side effect",
		"existing writer or caller (file:line)",
		"verdict",
		"note",
	]);
	if (!inventory.length)
		problems.push("Existing Code needs at least one inventory row");
	for (const row of inventory) {
		const [subject, caller = "", verdict = ""] = row;
		if (
			row.length !== 4 ||
			!subject ||
			!(
				/^\s*none found:\s*\S/i.test(caller) || /\S+:[1-9]\d*\b/.test(caller)
			) ||
			!/^(reuse|extend|supersede|duplicate)$/.test(verdict)
		)
			problems.push(
				"Each Existing Code row needs a subject, path:line or none found: <search>, and a valid verdict",
			);
	}
	for (const name of ["Types", "Signatures"]) {
		const body = program.get(name);
		if (
			body &&
			body !== "None." &&
			!markdownLines(body).some(
				({ fenced, line }) =>
					fenced && line.trim() && !/^ {0,3}[`~]{3}/.test(line),
			)
		)
			problems.push(`${name} needs a fenced code block or None.`);
	}
	const graph = program.get("Call Graph");
	if (
		graph &&
		graph !== "None." &&
		!unfencedLines(graph).some((line) => /\S.*→.*\S/.test(line))
	)
		problems.push("Call Graph needs a caller → callee edge or None.");
	if (
		["Components", "Data Model"].some((name) => {
			const body = architecture.get(name);
			return body && body !== "None.";
		}) &&
		!blocks.some(({ files }) =>
			files.some(
				(file) =>
					file.replaceAll("\\", "/").replace(/^\.\//, "") ===
					"trume/architecture.md",
			),
		)
	)
		problems.push(
			"A task must list trume/architecture.md in Files when Components or Data Model changes",
		);

	for (const { id, path, interfaces, testField } of blocks) {
		if (!path) problems.push(`${id} needs a Path field`);
		if (!interfaces) problems.push(`${id} needs an Interfaces field or None.`);
		if (
			testField !== "None." &&
			!/^TC-\d+(?:\s*,\s*TC-\d+)*$/.test(testField?.replaceAll("`", "") ?? "")
		)
			problems.push(`${id} needs a Tests field listing TC-n IDs or None.`);
	}
	if (!rows.length || rows.some((row) => row.length !== 6))
		problems.push(
			"Test Plan needs a TC | REQ | Seam | Given / Input | Expected | Task table with cases",
		);
	const seen = new Set<string>();
	const covered = new Set<string>();
	const assignments = new Map<string, TaskBlock[]>();
	for (const block of blocks) {
		for (const id of block.tests ?? []) {
			const assigned = assignments.get(id) ?? [];
			assigned.push(block);
			assignments.set(id, assigned);
		}
	}
	for (const { id, req, seam, given, expected, task } of testCases) {
		if (!/^TC-\d+$/.test(id)) {
			problems.push(`Invalid Test Plan ID: ${id || "(empty)"}`);
			continue;
		}
		if (seen.has(id)) problems.push(`${id} is duplicated in Test Plan`);
		seen.add(id);
		if (!specIds.includes(req))
			problems.push(
				`${id} names ${req || "(empty)"}, which is not in the spec`,
			);
		else covered.add(req);
		if (!seam || !given || !expected)
			problems.push(`${id} needs a Seam, Given / Input and Expected value`);
		const assigned = assignments.get(id) ?? [];
		const owner = assigned[0];
		if (assigned.length !== 1 || owner?.id !== task)
			problems.push(
				`${id} must appear in Tests of exactly its Test Plan task (${task || "missing"})`,
			);
		else if (!owner.reqs.includes(req))
			problems.push(`${id} names ${req}, which is not assigned to ${task}`);
	}
	for (const id of assignments.keys()) {
		if (!seen.has(id))
			problems.push(`${id} is listed in Tests but is not in Test Plan`);
	}
	for (const req of specIds) {
		if (!covered.has(req)) problems.push(`${req} has no case in Test Plan`);
	}
	return problems;
}

// Headings that look like a task but that taskBlocks does not read, such as
// "### t02 …", "### Task T02 …" or a task below a later ## heading.
function unreadTasks(content: string, ids: readonly string[]): string[] {
	const visible = stripComments(content);
	const from = visible.search(/^## +Tasks\b/m);
	const found = unfencedLines(from < 0 ? "" : visible.slice(from)).flatMap(
		(line) =>
			/^ {0,3}#{2,6}\s+[*_]*(?:Task\s+)?[*_]*(T\d+)\b/i
				.exec(line)?.[1]
				?.toUpperCase() ?? [],
	);
	return [...new Set(found)].filter((id) => !ids.includes(id));
}

export function parsePlan(
	content: string,
	specIds: readonly string[],
	layered = false,
): { tasks: PlanTask[]; problems: string[]; checkedTaskIds: Set<string> } {
	const sections = sectionBodies(content);
	const blocks = taskBlocks(sections.get("Tasks") ?? "", layered);
	const rows = layered ? testPlanRows(sections.get("Test Plan") ?? "") : [];
	const testCases = readTestCases(rows);
	const problems = layered
		? layeredPlanProblems(sections, blocks, specIds, rows, testCases)
		: [];
	if (!blocks.length) {
		return {
			tasks: [],
			problems: [...problems, "The plan has no tasks (### T01 …)"],
			checkedTaskIds: new Set(),
		};
	}
	const ids = blocks.map((block) => block.id);
	for (const [index, id] of ids.entries()) {
		if (ids.indexOf(id) !== index) problems.push(`${id} is duplicated`);
	}
	for (const id of unreadTasks(content, ids))
		problems.push(`write the heading of ${id} as ### ${id} … under ## Tasks`);
	for (const block of blocks) {
		for (const dep of block.invalidDependencies)
			problems.push(`${block.id} has an invalid dependency ID: ${dep}`);
		if (!block.hasReq) problems.push(`${block.id} has no REQ line`);
		if (!block.hasFiles) problems.push(`${block.id} has no Files line`);
		if (!block.checklist.length) problems.push(`${block.id} has no checklist`);
	}
	for (const block of blocks) {
		for (const dep of block.depends) {
			if (!ids.includes(dep)) {
				problems.push(
					`${block.id} depends on ${dep}, which is not in the plan`,
				);
			}
		}
	}
	for (const cycle of dependencyCycles(blocks)) {
		problems.push(`tasks depend on each other in a loop: ${cycle}`);
	}
	const covered = new Set(blocks.flatMap((block) => block.reqs));
	for (const id of specIds) {
		if (!covered.has(id)) problems.push(`${id} is not covered by any task`);
	}
	for (const block of blocks) {
		for (const id of block.reqs) {
			if (!specIds.includes(id))
				problems.push(`${block.id} names ${id}, which is not in the spec`);
		}
	}
	return {
		tasks: blocks.map(
			({
				id,
				title,
				reqs,
				files,
				depends,
				tests,
				path,
				interfaces,
				checklist,
			}) => ({
				id,
				title,
				reqs,
				files,
				depends,
				...(layered && {
					tests,
					path,
					interfaces,
					testCaseVersion: testCaseVersion(testCases, id),
				}),
				checkItems: checklist.map(checkItem),
			}),
		),
		problems,
		checkedTaskIds: new Set(
			blocks
				.filter(
					({ checklist }) =>
						checklist.length && checklist.every(checklistItemDone),
				)
				.map(({ id }) => id),
		),
	};
}

// Validate new plan entries before approval. Previously approved task blocks
// stay usable on upgrade and keep their original checklist for completion.
export function edgeCaseProblems(
	tasks: readonly PlanTask[],
	previous: readonly PlanTask[] = [],
): string[] {
	const covered = new Set<string>();
	const problems: string[] = [];
	const previouslyCovered = new Set(
		previous.flatMap((task) =>
			(task.checkItems ?? []).map((item) => /^Edge (REQ-\d+) /.exec(item)?.[1]),
		),
	);
	for (const task of tasks) {
		const prior = previous.find(({ id }) => id === task.id);
		if (prior && sameTaskScope(prior, task)) {
			for (const req of task.reqs)
				if (!previouslyCovered.has(req)) covered.add(req);
		}
		for (const item of task.checkItems ?? []) {
			if (!/^Edge\s+REQ-/i.test(item)) continue;
			const match = /^Edge (REQ-\d+) \[([^\]]+)\] (.+?) => (.+)$/.exec(item);
			const req = match?.[1];
			if (
				!req ||
				!task.reqs.includes(req) ||
				!match?.slice(2).every((part) => part.trim())
			)
				problems.push(
					`${task.id} needs an assigned REQ, dimension, trigger and outcome in each Edge item`,
				);
			else covered.add(req);
		}
	}
	for (const id of new Set(tasks.flatMap((task) => task.reqs))) {
		if (!covered.has(id))
			problems.push(
				`Add an edge case to a task covering ${id}: - [ ] Edge ${id} [dimension] trigger => expected result`,
			);
	}
	return problems;
}

// Each dependency loop once, as "T01 -> T02 -> T01" (a self-dependency too):
// no task in a loop could ever start.
function dependencyCycles(tasks: readonly PlanTask[]): string[] {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const done = new Set<string>();
	const cycles: string[] = [];
	const visit = (id: string, path: string[]) => {
		const start = path.indexOf(id);
		if (start !== -1) {
			cycles.push([...path.slice(start), id].join(" -> "));
			return;
		}
		if (done.has(id) || !byId.has(id)) return;
		for (const dep of byId.get(id)?.depends ?? []) visit(dep, [...path, id]);
		done.add(id);
	};
	for (const task of tasks) visit(task.id, []);
	return cycles;
}

// Tasks that may run at the same time (neither depends on the other, even
// indirectly) but declare the same file. ponytail: exact paths only; globs
// and folders in Files are not expanded.
export function parallelOverlaps(tasks: readonly PlanTask[]): string[] {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const ancestors = (id: string, seen = new Set<string>()): Set<string> => {
		for (const dep of byId.get(id)?.depends ?? []) {
			if (seen.has(dep)) continue;
			seen.add(dep);
			ancestors(dep, seen);
		}
		return seen;
	};
	const before = new Map(tasks.map((task) => [task.id, ancestors(task.id)]));
	const overlaps: string[] = [];
	for (const [index, a] of tasks.entries()) {
		for (const b of tasks.slice(index + 1)) {
			if (before.get(a.id)?.has(b.id) || before.get(b.id)?.has(a.id)) continue;
			const shared = a.files.filter((file) =>
				b.files.some((other) => plannedFilesOverlap(file, other)),
			);
			if (shared.length) {
				overlaps.push(`${a.id} and ${b.id} both list ${shared.join(", ")}`);
			}
		}
	}
	return overlaps;
}

// Put one task's block (### Txx … up to the next ## or ### heading) from
// source into target; undefined if missing or the edits conflict.
export function copyTaskBlock(
	target: string,
	source: string,
	taskId: string,
	base?: string,
): string | undefined {
	const range = (text: string): [number, number] | undefined => {
		// Skip fenced examples and guidance comments, as taskBlocks does.
		// Blanked comments keep every offset, and a heading with a trailing
		// comment (## Tasks <!-- … -->) still reads as the heading.
		const lines = markdownLines(stripComments(text, true)).filter(
			({ fenced }) => !fenced,
		);
		// Only ## Tasks holds tasks, the same section taskBlocks reads.
		const tasks = lines.findIndex(({ line }) => /^## +Tasks\s*$/.test(line));
		const end = lines.findIndex(
			({ line }, i) => i > tasks && /^## /.test(line),
		);
		const heading = new RegExp(`^### +${taskId}\\b`);
		const index =
			tasks < 0
				? -1
				: lines.findIndex(
						({ line }, i) =>
							i > tasks && (end < 0 || i < end) && heading.test(line),
					);
		const first = lines[index];
		if (!first) return undefined;
		const next = lines
			.slice(index + 1)
			.find(({ line }) => /^#{2,3} /.test(line));
		// The blank lines after a block belong to what follows: a task added
		// after this one is no change to it.
		const block = text.slice(first.start, next?.start);
		return [first.start, first.start + block.trimEnd().length];
	};
	const from = range(source);
	const to = range(target);
	if (!from || !to) return undefined;
	let block = source.slice(...from);
	if (base !== undefined) {
		const original = range(base);
		// Substitution keeps the parent's surrounding text. Never throw away
		// a task edit there, even when its own checklist merges cleanly.
		const outside = (text: string, [start, end]: [number, number]) =>
			text.slice(0, start) + "\0" + text.slice(end);
		const childRest = outside(source, from);
		const parentRest = outside(target, to);
		// Two newly added plans may differ by other tasks' completed boxes.
		const prior = original
			? outside(base, original)
			: parentRest.replace(/^([ \t]*[-*+]\s*)\[[xX]\]/gm, "$1[ ]");
		if (childRest !== prior && childRest !== parentRest) return undefined;
		const before = original && base.slice(...original);
		const parent = target.slice(...to);
		if (parent !== before && parent !== block) {
			// Only independent completions of the same checklist are safe.
			// With two newly added plans there is no stage 1, so only a
			// matching unchecked item can stand in for the original line.
			const lines = block.split("\n");
			const main = parent.split("\n");
			const old = before?.split("\n");
			if (main.length !== lines.length) return undefined;
			if (old && old.length !== lines.length) return undefined;
			for (const [i, line] of main.entries()) {
				const child = lines[i];
				if (line === child) continue;
				const item = old?.[i] ?? line.replace(/\[[xX]\]/, "[ ]");
				if (
					!child ||
					!/^\s*[-*+]\s*\[[ xX]\]/.test(item) ||
					checkItem(line) !== checkItem(item) ||
					checkItem(child) !== checkItem(item) ||
					(line !== item && child !== item) ||
					!checklistItemDone(line === item ? child : line)
				)
					return undefined;
				if (child === item) lines[i] = line;
			}
			block = lines.join("\n");
		}
	}
	return target.slice(0, to[0]) + block + target.slice(to[1]);
}

// A task is done only when every checklist item is ticked or carries a
// reason (`— changed: …` / `— skipped: …`).
export function checklistProblems(
	content: string,
	taskId: string,
	approvedItems: readonly string[] = [],
): string[] {
	const block = taskBlocks(sectionBodies(content).get("Tasks") ?? "").find(
		(task) => task.id === taskId,
	);
	if (!block) return [`${taskId} is not in the plan`];
	if (!block.checklist.length) return [`${taskId} has no checklist items`];
	const items = block.checklist.map(checkItem);
	const removed = approvedItems.filter((item) => !items.includes(item));
	if (removed.length)
		return [
			`${taskId}: approved checklist items were removed or reworded: ${removed.join("; ")}; restore them`,
		];
	const open = block.checklist
		.filter((line) => !checklistItemDone(line))
		.map((line) => line.replace(/^\s*[-*+]\s*\[ \]\s*/, "").trim());
	return open.length
		? [`${taskId}: not ticked and no reason given: ${open.join("; ")}`]
		: [];
}

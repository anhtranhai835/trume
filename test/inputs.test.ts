import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	backlogEntries,
	backlogItems,
	changedInputs,
	digestedFiles,
	duplicateSourceIds,
	markBacklogClosed,
	nextBacklogFeature,
	pendingInputs,
	unmappedHeadings,
} from "../src/core/inputs.ts";

test("lists unindexed and changed inputs, skipping matching hashes", () => {
	const index = [
		"| File | SHA-256 (first 12) | One-line summary | Key sections or pages |",
		"| --- | --- | --- | --- |",
		"| current.pdf | 123456789abc | Current | p.1 |",
		"| nested/edited.docx | 0123456789ab | Old | §Scope |",
		"| name\\|with pipe.png | abcdef123456 | Image | Overview |",
	].join("\n");
	expect(
		changedInputs(index, [
			{ file: "current.pdf", sha256: "123456789abc".repeat(6) },
			{ file: "nested/edited.docx", sha256: "ffffffffffff".repeat(6) },
			{ file: "name|with pipe.png", sha256: "abcdef123456".repeat(6) },
			{ file: "new.md", sha256: "222222222222".repeat(6) },
		]),
	).toEqual([
		{ file: "nested/edited.docx", sha256: "ffffffffffff".repeat(6) },
		{ file: "new.md", sha256: "222222222222".repeat(6) },
	]);
});

test("marks a closed feature in the backlog table or bullet list", () => {
	const table = [
		"| ID | Feature | Status |",
		"| --- | --- | --- |",
		"| F001 | Login | open |",
		"| F002 | Signup | open |",
	].join("\n");
	expect(markBacklogClosed(table, "F001")).toContain("| F001 | Login | done |");
	expect(markBacklogClosed(table, "F001")).toContain(
		"| F002 | Signup | open |",
	);
	const bullets = "- [ ] F001: Login\n- F002 Signup\n- [ ] F0010 Other";
	expect(markBacklogClosed(bullets, "F001")).toBe(
		"- [x] F001: Login\n- F002 Signup\n- [ ] F0010 Other",
	);
	expect(markBacklogClosed(bullets, "F002")).toContain("- [x] F002 Signup");
	expect(markBacklogClosed("- [ ] F001 Login\r\n- F002 B\r\n", "F001")).toBe(
		"- [x] F001 Login\r\n- F002 B\r\n",
	);
	const pipeFree = [
		"ID | Feature | Status | Inputs",
		"--- | --- | --- | ---",
		"F001 | Login | open | brief.md",
	].join("\n");
	expect(markBacklogClosed(pipeFree, "F001")).toContain(
		"F001 | Login | done | brief.md",
	);
});

test("a fenced example is not marked closed", () => {
	expect(
		markBacklogClosed("```md\n- F001: Example\n```\n- F001: Login\n", "F001"),
	).toBe("```md\n- F001: Example\n```\n- [x] F001: Login\n");
});

test("a bullet feature name may contain a pipe", () => {
	expect(
		backlogEntries("- F001: Login | Logout\n- [x] F002 Export | Import\n"),
	).toMatchObject([
		{ id: "F001", name: "Login | Logout", done: false },
		{ id: "F002", name: "Export | Import", done: true },
	]);
});

test("a digest counts as current only while its input is unchanged", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-digest-"));
	try {
		mkdirSync(join(root, "trume/00-inputs"), { recursive: true });
		const input = join(root, "trume/00-inputs/requirements.md");
		writeFileSync(input, "# Scope\n");
		const fingerprint = pendingInputs(root)[0]?.sha256.slice(0, 12);
		writeFileSync(
			join(root, "trume/00-inputs/INDEX.md"),
			`| requirements.md | ${fingerprint} | trume/00-baseline/inputs/requirements.md.md | digested: 2026-11-28 |\n`,
		);
		expect(digestedFiles(root, true).has("requirements.md")).toBe(true);
		// Git may check the same text out with CRLF.
		writeFileSync(input, "# Scope\r\n");
		expect(digestedFiles(root, true).has("requirements.md")).toBe(true);
		writeFileSync(input, "# Scope\n# Changed\n");
		expect(digestedFiles(root).has("requirements.md")).toBe(true);
		expect(digestedFiles(root, true).has("requirements.md")).toBe(false);
		// A Mac spells the accents of a file name as separate characters.
		const name = "Yêu cầu.md".normalize("NFC");
		rmSync(input);
		writeFileSync(
			join(root, "trume/00-inputs", name.normalize("NFD")),
			"# Scope\n",
		);
		writeFileSync(
			join(root, "trume/00-inputs/INDEX.md"),
			`| ${name} | ${fingerprint} | trume/00-baseline/inputs/${name}.md | digested: 2026-11-28 |\n`,
		);
		expect(pendingInputs(root)).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("REQ-1 a CRLF digest reports every unmapped heading, and system files are no inputs", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-digest-"));
	try {
		mkdirSync(join(root, "trume/00-inputs"), { recursive: true });
		mkdirSync(join(root, "trume/00-baseline/inputs"), { recursive: true });
		for (const name of ["brd.md", ".DS_Store", "desktop.ini", "~$brd.docx"])
			writeFileSync(join(root, "trume/00-inputs", name), "x");
		expect(pendingInputs(root).map(({ file }) => file)).toEqual(["brd.md"]);
		writeFileSync(
			join(root, "trume/00-inputs/INDEX.md"),
			"| brd.md | 0123456789ab | trume/00-baseline/inputs/brd.md.md | digested: 2026-11-28 |\n",
		);
		writeFileSync(
			join(root, "trume/00-baseline/inputs/brd.md.md"),
			"## Source Headings\r\n\r\n- Login\r\n- Payment\r\n",
		);
		expect(unmappedHeadings(root)).toEqual(["brd.md Login", "brd.md Payment"]);
		writeFileSync(
			join(root, "trume/00-inputs/INDEX.md"),
			"| brd.md | 0123456789ab | trume/00-baseline/inputs/brd.md | digested: 2026-11-28 |\n",
		);
		expect(unmappedHeadings(root)).toEqual([
			expect.stringContaining("must be trume/00-baseline/inputs/brd.md.md"),
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("picks the next feature from the baseline backlog, skipping passed evaluations", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-backlog-"));
	try {
		const write = (path: string, text: string) => {
			mkdirSync(join(root, path, ".."), { recursive: true });
			writeFileSync(join(root, path), text);
		};
		write(
			"trume/00-baseline/baseline.md",
			[
				"# Baseline",
				"",
				"## Feature Backlog",
				"",
				"| ID | Feature | Has screens? |",
				"| --- | --- | --- |",
				"| F001 | Login | no |",
				"| F002 | Signup | no |",
				"",
				"## Open Questions",
				"",
				"- F009 is not a feature",
			].join("\n"),
		);
		expect(nextBacklogFeature(root)).toEqual({ id: "F001", name: "Login" });
		write(
			".trume/audit.jsonl",
			'{"action":"feature-close","taskId":"F001","targets":["trume/06-implementation/F001-login"]}\n',
		);
		expect(nextBacklogFeature(root)?.id).toBe("F001");
		write(
			"trume/07-evaluation/F001-login.md",
			"---\nfeature: F001\nverdict: pass\n---\n",
		);
		expect(nextBacklogFeature(root)).toEqual({ id: "F002", name: "Signup" });
		write(
			"trume/07-evaluation/F002-signup.md",
			"---\nfeature: F002\nverdict: fail\n---\n",
		);
		mkdirSync(join(root, "trume/07-evaluation/artifacts"));
		mkdirSync(join(root, "trume/07-evaluation/F002-artifacts.md"));
		write("trume/07-evaluation/F002-notes.txt", "---\nverdict: pass\n---\n");
		expect(nextBacklogFeature(root)?.id).toBe("F002");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the next feature waits for the features it depends on", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-depends-"));
	try {
		mkdirSync(join(root, "trume/00-baseline"), { recursive: true });
		writeFileSync(
			join(root, "trume/00-baseline/baseline.md"),
			[
				"## Feature Backlog",
				"",
				"| ID | Feature | Units | Has screens? | Depends on |",
				"| --- | --- | --- | --- | --- |",
				"| F001 | Login | auth | no | F002, F003 |",
				"| F002 | Accounts | users | no | — |",
				"- [x] F003 Settings",
			].join("\n"),
		);
		writeFileSync(
			join(root, "trume/00-baseline/backlog.md"),
			[
				"| ID | Feature | Status | Depends on |",
				"| --- | --- | --- | --- |",
				"| F003 | Settings | open | |",
				"| F001 | Login | open | F003 |",
				"| F002 | Accounts | open | |",
			].join("\n"),
		);
		expect(nextBacklogFeature(root)).toEqual({ id: "F002", name: "Accounts" });
		expect(backlogItems(root)).toEqual([
			{ id: "F003", name: "Settings", done: true, depends: [] },
			{ id: "F001", name: "Login", done: false, depends: ["F003", "F002"] },
			{ id: "F002", name: "Accounts", done: false, depends: [] },
		]);
		expect(nextBacklogFeature(root, "F002")).toEqual({
			id: "F001",
			name: "Login",
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("only the front matter verdict closes a feature, and fenced examples are no entries", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-verdict-"));
	try {
		mkdirSync(join(root, "trume/00-baseline"), { recursive: true });
		mkdirSync(join(root, "trume/07-evaluation"), { recursive: true });
		writeFileSync(
			join(root, "trume/00-baseline/backlog.md"),
			"```md\n- F099: Example\n```\n- F001: Login\n- F002: Signup\n",
		);
		writeFileSync(
			join(root, "trume/07-evaluation/F001-login.md"),
			"---\nfeature: F001\nverdict: fail\n---\n\n## Notes\n```\nverdict: pass\n```\n",
		);
		expect(nextBacklogFeature(root)).toEqual({ id: "F001", name: "Login" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reads a backlog table without edge pipes", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-edges-"));
	try {
		mkdirSync(join(root, "trume/00-baseline"), { recursive: true });
		writeFileSync(
			join(root, "trume/00-baseline/baseline.md"),
			[
				"## Feature Backlog",
				"",
				"ID | Feature | Units | Has screens? | Depends on",
				"--- | --- | --- | --- | ---",
				"F001 | Login | auth | no | F002",
				"F002 | Accounts | users | no | —",
			].join("\n"),
		);
		expect(nextBacklogFeature(root)).toEqual({ id: "F002", name: "Accounts" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("names both rows when two sources share one SRC id", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-sources-"));
	try {
		mkdirSync(join(root, "trume/00-baseline"), { recursive: true });
		writeFileSync(
			join(root, "trume/00-baseline/backlog.md"),
			"- F001 Intake\n",
		);
		writeFileSync(
			join(root, "trume/00-baseline/source-map.md"),
			"| SRC-1 | requirements.md | Scope | F001 | Intake |\n| SRC-1 | requirements.md | Screens | F001 | Intake |\n",
		);
		expect(duplicateSourceIds(root)).toEqual([
			"SRC-1 is used by more than one row (requirements.md Scope; requirements.md Screens)",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("REQ-1 an example in a comment is not a backlog entry", () => {
	expect(
		backlogEntries("<!-- - F099: Example -->\n- F001: Login\n"),
	).toMatchObject([{ id: "F001", name: "Login" }]);
});

test.each([
	[
		"a path as inputs changed prints it",
		"trume/00-inputs/",
		"- Login",
		"Login",
		[],
	],
	["an escaped heading from Word", "", "- 1\\. Login", "1. Login", []],
	["a numbered list", "", "1. Login", "Login", []],
	["a nested list", "", "- Login\n  - Refunds", "Login", ["brd.md Refunds"]],
])("REQ-1 the source map accepts %s", (_name, prefix, digest, label, left) => {
	const root = mkdtempSync(join(tmpdir(), "trume-map-"));
	try {
		mkdirSync(join(root, "trume/00-inputs"), { recursive: true });
		mkdirSync(join(root, "trume/00-baseline/inputs"), { recursive: true });
		writeFileSync(join(root, "trume/00-inputs/brd.md"), "x");
		const hash = pendingInputs(root)[0]?.sha256.slice(0, 12);
		for (const [file, text] of [
			[
				"trume/00-inputs/INDEX.md",
				`| ${prefix}brd.md | ${hash} | trume/00-baseline/inputs/brd.md.md | digested: 2026-11-28 |\n`,
			],
			["trume/00-baseline/inputs/brd.md.md", `## Source Headings\n${digest}\n`],
			["trume/00-baseline/backlog.md", "- F001 Login\n"],
			[
				"trume/00-baseline/source-map.md",
				`| SRC-1 | ${prefix}brd.md | ${label} | F001 | |\n`,
			],
		] as const)
			writeFileSync(join(root, file), text);
		expect(pendingInputs(root)).toEqual([]);
		expect(unmappedHeadings(root)).toEqual(left);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	changedInputs,
	duplicateSourceIds,
	markBacklogClosed,
	nextBacklogFeature,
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
				"| F001 | Login | auth | no | F002 |",
				"| F002 | Accounts | users | no | — |",
			].join("\n"),
		);
		expect(nextBacklogFeature(root)).toEqual({ id: "F002", name: "Accounts" });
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

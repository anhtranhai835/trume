import { expect, test } from "bun:test";
import { changedInputs, markBacklogClosed } from "../src/core/inputs.ts";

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

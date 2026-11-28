import { expect, test } from "bun:test";
import { changedInputs } from "../src/core/inputs.ts";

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

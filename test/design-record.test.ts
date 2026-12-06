import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordDesignChoice, recordSpecDesign } from "../src/core/design.ts";
import { designDoc } from "../src/core/layout.ts";

test("adds front matter when recording a choice in a plain design document", () => {
	const root = mkdtempSync(join(tmpdir(), "trume-design-"));
	try {
		const path = join(root, designDoc);
		const content = "# Design options\n";
		writeFileSync(path, content);
		expect(recordDesignChoice(root, content, "B")).toBe(true);
		expect(readFileSync(path, "utf8")).toBe(
			"---\nchosen: B\n---\n\n# Design options\n",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("records the design choice in a Changelog that ends the spec", () => {
	const spec =
		"## Screens\n- Login\n\n## Changelog\n| Date | Change | Why |\n| --- | --- | --- |";
	const updated = recordSpecDesign(
		spec,
		{ id: "F001" },
		"B",
		"## Options\n- A: plain\n- B: bold\n- C: dense\n",
	);
	expect(updated).toContain("Chosen option: [Option B]");
	expect(updated).toContain(
		"| Record design option B | User approved the design |",
	);
});

test("a comment marker in inline code does not hide the Screens heading", () => {
	const spec =
		"## Goal\nStart a comment with `<!--`.\n\n## Screens\n- Login\n\n## Notes\nClose it with `-->`.\n\n## Changelog\n| Date | Change | Why |\n| --- | --- | --- |";
	const updated = recordSpecDesign(
		spec,
		{ id: "F001" },
		"B",
		"## Options\n- A: plain\n- B: bold\n- C: dense\n",
	);
	expect(updated).toContain("Chosen option: [Option B]");
});

test("keeps a fenced example heading inside Screens", () => {
	const spec =
		"## Screens\n```md\n## Example\n```\n- Login\n\n## Changelog\n| Date | Change | Why |\n| --- | --- | --- |";
	const updated = recordSpecDesign(
		spec,
		{ id: "F001" },
		"B",
		"## Options\n- A: plain\n- B: bold\n- C: dense\n",
	);
	const fence = updated.slice(
		updated.indexOf("```md"),
		updated.indexOf("```\n- Login"),
	);
	expect(fence).not.toContain("Chosen option");
	expect(updated).toContain("Chosen option: [Option B]");
});

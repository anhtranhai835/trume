import { expect, test } from "bun:test";
import { recordSpecDesign } from "../src/core/design.ts";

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

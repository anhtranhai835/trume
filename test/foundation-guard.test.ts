import { expect, test } from "bun:test";
import { defaultIgnoreGlobs, defaultTestGlobs } from "../src/core/project.ts";
import type { Feature } from "../src/core/state.ts";
import type { HookEvent } from "../src/hooks/event.ts";
import { type GuardOptions, guard } from "../src/hooks/guard.ts";

const write = (file: string): HookEvent => ({
	cli: "claude",
	sessionId: "session-a",
	cwd: "C:/proj",
	kind: "tool-pre",
	tool: {
		name: "Write",
		kind: "write",
		input: { file_path: file, content: "{}" },
		writes: [file],
	},
});

const options = (
	phase: Feature["phase"],
	foundationPending: boolean,
): GuardOptions => ({
	state: {
		attempts: {},
		feature: { id: "F001", name: "Demo", route: "feature", phase },
	},
	foundationPending,
	paths: {
		tests: [...defaultTestGlobs],
		ignore: [...defaultIgnoreGlobs],
	},
});

test.each(["grill", "spec", "design", "plan"] as const)(
	"stack files stay writable in %s while the foundation is incomplete",
	(phase) => {
		expect(
			guard(write("C:/proj/package.json"), "C:/proj", {
				...options(phase, true),
				needsCharacterization: () => true,
			}),
		).toEqual({ type: "allow" });
	},
);

test("stack files are not writable before Implement once the foundation is done", () => {
	expect(
		guard(write("C:/proj/package.json"), "C:/proj", options("spec", false)),
	).not.toEqual({ type: "allow" });
});

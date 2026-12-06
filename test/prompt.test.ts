import { expect, spyOn, test } from "bun:test";
import * as readline from "node:readline";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import {
	createPrompts,
	nextIndex,
	PromptCancelled,
	renderSelect,
} from "../src/cli/select-prompt.ts";

test("wraps up and down and supports k and j", () => {
	expect(nextIndex(0, "up", 4)).toBe(3);
	expect(nextIndex(3, "down", 4)).toBe(0);
	expect(nextIndex(0, "k", 4)).toBe(3);
	expect(nextIndex(3, "j", 4)).toBe(0);
});

test("digits jump to a row without confirming", () => {
	expect(nextIndex(0, "3", 4)).toBe(2);
	expect(nextIndex(3, "1", 4)).toBe(0);
	expect(nextIndex(2, "9", 4)).toBe(2);
	expect(nextIndex(2, "0", 4)).toBe(2);
});

test("marks the active row and aligns hints independently of color", () => {
	const options = [
		{ label: "idea", hint: "no documents yet" },
		{ label: "migration", hint: "move in stages" },
	];
	const plain = renderSelect("Where do you start?", options, 1);
	const colored = renderSelect("Where do you start?", options, 1, true);
	expect(colored).toContain("\x1b[36m❯");
	expect(colored).toContain("\x1b[2mno documents yet");
	expect(stripVTControlCharacters(colored)).toBe(plain);
	expect(plain.split("\n")).toEqual([
		"Where do you start? (↑/↓, 1-2, Enter)",
		"    idea       no documents yet",
		"  ❯ migration  move in stages",
	]);
});

test("cuts long hints so no line wraps in a narrow terminal", () => {
	const options = [
		{ label: "One agent", hint: "one agent works through every step itself" },
		{
			label: "Orchestrator",
			hint: "the main agent delegates to trume role agents and runs independent tasks in parallel",
		},
	];
	const lines = renderSelect("How should the work run?", options, 1, true, 60)
		.split("\n")
		.map((line) => stripVTControlCharacters(line));
	for (const line of lines) expect(line.length).toBeLessThan(60);
	expect(lines[2]).toEndWith("…");
});

test("rejects text input on a stream error and closes the prompt", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	try {
		const result = createPrompts(input, output, false).input("Name", "Demo");
		const outcome = result.catch((error: unknown) => error);
		const failure = new Error("input failed");
		input.emit("error", failure);
		input.end();
		expect(await outcome).toBe(failure);
		expect(input.listenerCount("keypress")).toBe(0);
	} finally {
		input.destroy();
		output.destroy();
	}
});

test("cancels text input with Escape or SIGINT", async () => {
	for (const event of ["escape", "SIGINT"]) {
		const input = new PassThrough();
		const output = new PassThrough();
		const rl = readline.createInterface({ input, output });
		const create = spyOn(readline, "createInterface").mockReturnValue(rl);
		try {
			const answer = createPrompts(input, output, false).input("Name", "Demo");
			const outcome = answer.catch((error: unknown) => error);
			if (event === "SIGINT") rl.emit(event);
			else input.emit("keypress", undefined, { name: event });
			expect(input.listenerCount("keypress")).toBe(0);
			expect(await outcome).toBeInstanceOf(PromptCancelled);
		} finally {
			create.mockRestore();
			rl.close();
			input.destroy();
			output.destroy();
		}
	}
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	approveBaseline,
	baselineContext,
	baselineStop,
	requireBaseline,
} from "../src/core/baseline.ts";
import {
	closeWork,
	startBacklogFeature,
	startFeature,
} from "../src/core/feature.ts";
import { reviseFeature } from "../src/core/feature-approval.ts";
import { migrationUnits } from "../src/core/migration-baseline.ts";
import { readState, stateFilePath, updateState } from "../src/core/state.ts";
import { initProject } from "../src/install/init.ts";

let root: string;
const options = {
	mode: "migration",
	language: "English",
	force: false,
} as const;
const file = (name: string) => join(root, "trume/00-baseline", `${name}.md`);
const read = (name: string) => readFileSync(file(name), "utf8");
const write = (name: string, value: string) => writeFileSync(file(name), value);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trume-migration-baseline-"));
	initProject(root, options);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fill() {
	let baseline = read("baseline");
	for (const [heading, body] of [
		["Legacy System", "A scheduled job writes nightly invoices to SQLite."],
		["Target System", "Node will write invoices with the same schema."],
		[
			"Migration Strategy",
			"Run nightly in shadow initially. Switch after comparing a full billing cycle.",
		],
		["Parity Rules", "Compare balances and invoice rows for the same input."],
	])
		baseline = baseline.replace(
			`## ${heading}\n`,
			`## ${heading}\n\n${body}\n`,
		);
	write(
		"baseline",
		baseline.replace(
			"| --- | --- | --- | --- | --- |",
			"| --- | --- | --- | --- | --- |\n| F001 | Migrate billing | bill, settle | no | — |",
		),
	);
	write(
		"unit-map",
		read("unit-map").replace(
			"| --- | --- | --- | --- | --- | --- |",
			"| --- | --- | --- | --- | --- | --- |\n| bill | job | Invoice rows | billing.sql | F001 | planned |\n| settle | API | Balances | settle.c | F001 | planned |",
		),
	);
	write(
		"legacy-semantics",
		read("legacy-semantics") +
			"\n| LS-001 | Rounds down | Round to nearest | Truncate fractional cents | billing.sql |\n",
	);
}

test("migration seeds four editable documents and asks for review only after they are filled", () => {
	for (const name of [
		"baseline",
		"unit-map",
		"legacy-semantics",
		"deviation-log",
	]) {
		expect(read(name)).toMatch(/^date: \d{4}-\d{2}-\d{2}$/m);
	}
	expect(baselineContext(root, readState(stateFilePath(root)))).toContain(
		"Migration BASELINE",
	);
	expect(() => approveBaseline(root)).toThrow("fill ## Legacy System");
	expect(() => requireBaseline(root, "F001")).toThrow("approve baseline");
	// The backlog is still empty, so there is no feature to offer.
	expect(() => startFeature(root, "Billing")).toThrow("approve baseline");
	expect(baselineStop(root)).toBeUndefined();
	fill();
	write(
		"baseline",
		read("baseline").replace(
			"A scheduled job writes nightly invoices to SQLite.",
			"Clients read invoices at /api/invoices/{id}.",
		),
	);
	expect(baselineStop(root)?.type).toBe("continue");
	expect(baselineStop(root)).toBeUndefined();
	expect(approveBaseline(root)).toContain("Migration baseline");
	expect(migrationUnits(root, "F001")).toEqual(["bill", "settle"]);
	requireBaseline(root, "F001");
	expect(() => requireBaseline(root, "F002")).toThrow(
		"Map at least one migration unit to F002",
	);
	const before = read("unit-map");
	initProject(root, options);
	expect(read("unit-map")).toBe(before);
});

test("approval binds the baseline, mapping, and semantics and survives a new deviation", () => {
	fill();
	approveBaseline(root);
	write(
		"deviation-log",
		read("deviation-log") +
			"\n| DEV-001 | bill | USD | EUR | Account currency | Sam | 2026-11-26 | approved |\n",
	);
	requireBaseline(root, "F001");
	for (const name of ["baseline", "unit-map", "legacy-semantics"]) {
		write(name, `${read(name)}\n`);
		expect(() => requireBaseline(root)).toThrow("approve baseline");
		approveBaseline(root);
	}
	write("deviation-log", "");
	expect(() => requireBaseline(root)).toThrow("approve baseline");
});

test("revising a completed Migration backlog row keeps the baseline approved", () => {
	fill();
	const row = "| F001 | Migrate billing | bill, settle | no | — |";
	const baseline = read("baseline")
		.replace("| Depends on |", "| Depends on | Status |")
		.replace(
			"| --- | --- | --- | --- | --- |",
			"| --- | --- | --- | --- | --- | --- |",
		)
		.replace(row, `${row} open |`);
	write("baseline", baseline);
	approveBaseline(root);
	const feature = startFeature(root, "Migrate billing");
	write("baseline", baseline.replace("| open |", "| done |"));
	updateState(stateFilePath(root), (state) => {
		state.feature = { ...feature, phase: "closed" };
	});
	approveBaseline(root);

	expect(reviseFeature(root)).toContain("reopened F001");
	expect(read("baseline")).toBe(baseline);
	expect(closeWork(root)).toContain("paused feature F001");
	expect(startBacklogFeature(root)).toMatchObject({
		id: "F001",
		phase: "spec",
		revisionRequired: true,
		migrationUnits: ["bill", "settle"],
	});
});

test("each unit must belong to exactly one matching backlog feature", () => {
	fill();
	const original = read("unit-map");
	for (const [row, message] of [
		[
			"| !bill | job | Billing | bill.sql | F001 | planned |",
			"complete the unit-map row",
		],
		["| bill | job | Billing | bill.sql | F001 | planned |", "exactly once"],
		[
			"| unknown | job | Unknown | old.sql | F002 | planned |",
			"matching backlog feature",
		],
		["| incomplete | job | old.sql | F001 | planned |", "fill the Units table"],
	]) {
		write(
			"unit-map",
			original.replace(
				"## Shared Components",
				`${row}\n\n## Shared Components`,
			),
		);
		expect(() => approveBaseline(root)).toThrow(message);
	}
	write("unit-map", original);
	const backlog = read("baseline");
	write(
		"baseline",
		backlog.replace(
			"| F001 | Migrate billing",
			"| BAD | Invalid feature | units | no | — |\n| F001 | Migrate billing",
		),
	);
	expect(() => approveBaseline(root)).toThrow("unique F-number and name (BAD)");
	write(
		"baseline",
		backlog.replace(
			"| F001 | Migrate billing | bill, settle | no | — |",
			"| F001 | Migrate billing | bill | no | — |\n| F0001 | Migrate settlement | settle | no | — |",
		),
	);
	write("unit-map", original.replace("settle.c | F001", "settle.c | F0001"));
	expect(() => approveBaseline(root)).toThrow(
		"unique F-number and name (F0001)",
	);
	write("unit-map", original);
	write("baseline", backlog.replace("bill, settle", "bill, settle, missing"));
	expect(() => approveBaseline(root)).toThrow("missing");
});

test("semantics requires filled observations or an explicit inspected source", () => {
	fill();
	write(
		"legacy-semantics",
		read("legacy-semantics").replace("Rounds down", "{…}"),
	);
	expect(() => approveBaseline(root)).toThrow("legacy-semantics.md");
	write(
		"legacy-semantics",
		"## Rules\n\nNone found in billing.sql or settle.c.\n",
	);
	approveBaseline(root);
	write("baseline", `${read("baseline")}\nWho owns cutover?\n`);
	expect(() => approveBaseline(root)).toThrow("Open Questions");
});

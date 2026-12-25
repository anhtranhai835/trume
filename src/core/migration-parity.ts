import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { sha256 } from "./hash.ts";
import { type FeatureLocation, parityDocument } from "./layout.ts";
import {
	deviationColumns,
	deviationLog,
	migrationTable,
	migrationUnits,
} from "./migration-baseline.ts";
import { sectionBodies } from "./plan.ts";
import { readProjectConfig } from "./project.ts";
import type { Feature } from "./state.ts";
import { projectTemplate } from "./template-assets.ts";
import { snapshotTestFiles } from "./test-lock.ts";

function evidencePath(feature: FeatureLocation, unit: string): string {
	// A bounded label keeps paths readable. The case-sensitive digest separates
	// units even on case-insensitive filesystems, and the prefix avoids device names.
	const label = unit
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.slice(0, 32);
	return parityDocument(feature, `unit-${label}-${sha256(unit).slice(0, 16)}`);
}

export function ensureParityDocuments(
	root: string,
	feature: FeatureLocation,
	units: readonly string[],
): void {
	const template = projectTemplate(root, "migration/parity-evidence");
	for (const unit of units) {
		const path = resolve(root, evidencePath(feature, unit));
		mkdirSync(dirname(path), { recursive: true });
		const content = template
			.replaceAll("{feature}", () => feature.id)
			.replaceAll("{date}", new Date().toISOString().slice(0, 10))
			.replaceAll("{unit}", () => unit);
		try {
			writeFileSync(path, content, { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

export function refreshMigrationUnits(root: string, feature: Feature): Feature {
	const units = migrationUnits(root, feature.id);
	if (
		JSON.stringify([...units].sort()) ===
		JSON.stringify([...(feature.migrationUnits ?? [])].sort())
	)
		return feature;
	ensureParityDocuments(root, feature, units);
	const phase =
		feature.phase === "implement" || feature.phase === "evaluate"
			? "plan"
			: feature.phase;
	return { ...feature, migrationUnits: units, legacyVersion: undefined, phase };
}

function document(root: string, path: string): string {
	try {
		return readFileSync(resolve(root, path), "utf8");
	} catch (error) {
		if (
			["ENOENT", "ENOTDIR", "EISDIR"].includes(
				(error as NodeJS.ErrnoException).code ?? "",
			)
		)
			return "";
		throw error;
	}
}

function filled(value = ""): boolean {
	return (
		/[\p{L}\p{N}]/u.test(value) &&
		!/^(?:[-*]\s+|\d+\.\s+)?(?:todo(?:\s*[:(-].*)?|tbd\b.*|pending|unknown|unassigned|\{[^}]*\})[.!]?$/i.test(
			value.trim(),
		) &&
		// "TODO write this" is a marker, "Todo items are sorted" is evidence.
		!/^(?:[-*]\s+|\d+\.\s+)?TODO\b/.test(value.trim())
	);
}

function inspectUnit(
	content: string,
	featureId: string,
	unit: string,
	cutover: boolean,
) {
	const problems: string[] = [];
	const clean = content.replace(/<!--[\s\S]*?-->/g, "");
	const metadata =
		/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(clean)?.[1] ?? "";
	const fields = new Map(
		metadata.split(/\r?\n/).map((line) => {
			const colon = line.indexOf(":");
			return [line.slice(0, colon), line.slice(colon + 1).trim()] as const;
		}),
	);
	if (
		fields.get("template") !== "migration/parity-evidence" ||
		fields.get("feature") !== featureId ||
		fields.get("unit") !== unit
	) {
		problems.push("use the parity template with this feature and unit");
	}
	const sections = sectionBodies(clean);
	const required = cutover
		? [
				"Steps",
				"Legacy Result",
				"Target Result",
				"Verdict",
				"Cutover Grill",
				"Rollback",
			]
		: ["Steps", "Legacy Result"];
	for (const heading of required) {
		if (!filled(sections.get(heading))) problems.push(`fill ## ${heading}`);
	}
	const rows =
		migrationTable(sections.get("Environment") ?? "", [
			"Side",
			"User",
			"Data / tenant",
			"Language",
		]) ?? [];
	const environments = (side: string) =>
		rows.filter((row) => row[0]?.toLowerCase() === side);
	const legacy = environments("legacy");
	const target = environments("new");
	if (legacy.length !== 1 || !legacy[0]?.slice(1).every((cell) => filled(cell)))
		problems.push("record the legacy user, data and language");
	if (
		cutover &&
		(rows.length !== 2 ||
			target.length !== 1 ||
			!target[0]
				?.slice(1)
				.every((cell, i) => filled(cell) && cell === legacy[0]?.[i + 1]))
	) {
		problems.push("run both sides with the same user, data and language");
	}
	const evidence = sections.get("Evidence") ?? "";
	const legacyRun = /^\s*[-*] Legacy run:[ \t]*(.*)$/im.exec(evidence)?.[1];
	if (!filled(legacyRun))
		problems.push("record the legacy run and its observed outcome in Evidence");
	const test =
		/^\s*[-*] Automated test:[ \t]*(.*)$/im
			.exec(evidence)?.[1]
			?.trim()
			.replace(/^`(.*)`$/, "$1")
			.replaceAll("\\", "/")
			.replace(/^\.\//, "") ?? "";
	const deviations = new Set<string>();
	if (cutover) {
		if (fields.get("status") !== "done")
			problems.push("set status to done when parity evidence is complete");
		for (const id of sections.get("Verdict")?.match(/\bDEV-\d+\b/g) ?? [])
			deviations.add(id);
		switch (fields.get("verdict")) {
			case "matches-legacy":
				if (deviations.size)
					problems.push("matches-legacy cannot cite a deviation in Verdict");
				break;
			case "approved-deviation":
				if (!deviations.size)
					problems.push("cite an approved DEV-ID in Verdict");
				break;
			default:
				problems.push(
					"resolve target bugs and set verdict to matches-legacy or approved-deviation",
				);
		}
	}
	const observations = [
		unit,
		legacy,
		sections.get("Steps"),
		sections.get("Legacy Result"),
		legacyRun?.trim(),
	];
	return { problems, test, deviations, observations };
}

function inspectEvidence(
	root: string,
	feature: FeatureLocation,
	units: readonly string[],
	cutover: boolean,
) {
	const featureId = feature.id;
	const problems: string[] = [];
	const reviewed = new Map<string, string>();
	const observations = [];
	const targets = new Set<string>();
	const parityTests = new Set<string>();
	let tests: Record<string, string> | undefined;
	let deviations: string[][] | undefined;
	let cited = false;
	if (!units.length) problems.push(`no migration units mapped to ${featureId}`);
	for (const unit of [...units].sort()) {
		const path = evidencePath(feature, unit);
		const content = document(root, path);
		targets.add(path);
		reviewed.set(path, content);
		if (!content) {
			problems.push(`missing ${path}`);
			continue;
		}
		const proof = inspectUnit(content, featureId, unit, cutover);
		observations.push(proof.observations);
		if (cutover) {
			if (proof.test && !tests) {
				const { paths } = readProjectConfig(root);
				tests = snapshotTestFiles(root, paths.tests, paths.ignore);
			}
			if (!tests || !Object.hasOwn(tests, proof.test))
				proof.problems.push(
					"cite an existing project parity test matching paths.tests in Evidence, with only its path after Automated test:",
				);
			else {
				parityTests.add(proof.test);
				reviewed.set(proof.test, tests[proof.test] ?? "");
				targets.add(proof.test);
			}
		}
		if (proof.deviations.size) cited = true;
		for (const id of proof.deviations) {
			deviations ??=
				migrationTable(
					sectionBodies(
						document(root, deviationLog).replace(/<!--[\s\S]*?-->/g, ""),
					).get("Deviations") ?? "",
					deviationColumns,
				) ?? [];
			const matches = deviations.filter((row) => row[0] === id);
			const row = matches[0];
			targets.add(deviationLog);
			reviewed.set(`${deviationLog}#${id}`, JSON.stringify(matches));
			if (
				matches.length !== 1 ||
				row?.[1] !== unit ||
				!row.every((cell) => filled(cell)) ||
				row[7]?.toLowerCase() !== "approved"
			) {
				proof.problems.push(
					`${id} needs a unique approved row for ${unit} with a named approver in ${deviationLog}`,
				);
			}
			// "N/A" or "yesterday" fill the cells but prove no approval.
			if (
				row &&
				/^(?:n\/?a|none|tbd|todo|unknown|-|—)$/i.test(row[5]?.trim() ?? "")
			)
				proof.problems.push(
					`${id} needs a real approver in Approved by, not "${row[5]}"`,
				);
			const date = row?.[6]?.trim() ?? "";
			const parsed = Date.parse(`${date}T00:00:00Z`);
			if (
				row &&
				(!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
					Number.isNaN(parsed) ||
					new Date(parsed).toISOString().slice(0, 10) !== date)
			)
				proof.problems.push(`${id} needs a Date in YYYY-MM-DD format`);
		}
		problems.push(...proof.problems.map((problem) => `${path}: ${problem}`));
	}
	const legacy = JSON.stringify([featureId, ...observations]);
	return {
		problems,
		parityTests,
		version: sha256(JSON.stringify([featureId, ...reviewed])),
		legacyVersion: sha256(legacy),
		// Git can rewrite the evidence's line endings on checkout.
		legacyVersions: [
			legacy,
			...["\\n", "\\r\\n"].map((eol) => legacy.replace(/(?:\\r)?\\n/g, eol)),
		].map((text) => sha256(text)),
		targets: [...targets],
		// A unit ships a behavior the legacy system did not have.
		deviations: cited,
	};
}

export function legacyEvidence(
	root: string,
	feature: FeatureLocation,
	units: readonly string[],
) {
	const { problems, legacyVersion } = inspectEvidence(
		root,
		feature,
		units,
		false,
	);
	return { problems, version: legacyVersion };
}

export function parityEvidence(
	root: string,
	feature: FeatureLocation,
	units: readonly string[],
) {
	return inspectEvidence(root, feature, units, true);
}

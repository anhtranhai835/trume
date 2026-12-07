import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import changelog from "../../CHANGELOG.md" with { type: "text" };
import {
	appliedVersionFile,
	skillDir,
	vendorDir,
} from "../core/install-paths.ts";
import { markdownLines } from "../core/plan.ts";
import { skillIds, skillName } from "../core/skill-names.ts";
import { writeAtomic } from "../core/state.ts";
import type { HookCli } from "../hooks/types.ts";
import { readAsset, trumeVersion } from "./install-assets.ts";

// Where init and upgrade record the trume version they applied. Session
// start refreshes linked skills (and their version markers) on its own, so
// the markers cannot tell what the user has already been told about.
const legacyAppliedVersionFile = ".trume/version";

// Semver order: numeric parts compare as numbers and a prerelease
// (0.5.0-beta.3) sorts before its release (0.5.0).
export function compareVersions(a: string, b: string): number {
	const parse = (version: string) => {
		const [clean = ""] = version.trim().replace(/^v/, "").split("+", 1);
		const dash = clean.indexOf("-");
		const core = dash === -1 ? clean : clean.slice(0, dash);
		const pre = dash === -1 ? undefined : clean.slice(dash + 1);
		return { core: core.split(".").map(Number), pre };
	};
	const left = parse(a);
	const right = parse(b);
	for (let i = 0; i < 3; i++) {
		const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0);
		if (diff) return Math.sign(diff);
	}
	if (left.pre === right.pre) return 0;
	if (left.pre === undefined) return 1;
	if (right.pre === undefined) return -1;
	const leftParts = left.pre.split(".");
	const rightParts = right.pre.split(".");
	// Different prereleases eventually differ in a part or end at different lengths.
	for (let i = 0; ; i++) {
		const l = leftParts[i];
		const r = rightParts[i];
		if (l === undefined) return -1;
		if (r === undefined) return 1;
		if (l === r) continue;
		const leftNumeric = /^\d+$/.test(l);
		const rightNumeric = /^\d+$/.test(r);
		if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
		if (leftNumeric) {
			if (l.length !== r.length) return l.length < r.length ? -1 : 1;
		}
		return l < r ? -1 : 1;
	}
}

const semverHeading =
	/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// The CHANGELOG.md sections for versions after `from` up to `to`, in file
// order (newest first). Headings inside code fences are not sections.
export function changesSince(
	from: string,
	text: string = changelog,
	to: string = trumeVersion,
): string {
	const sections: { version: string; lines: string[] }[] = [];
	// A ```` fence may hold ``` lines: only its own closer ends it.
	for (const entry of markdownLines(text)) {
		const line = entry.line.replace(/\r$/, "");
		const fenced = entry.fenced;
		const heading = fenced ? null : /^## (\S+)/.exec(line);
		if (heading?.[1]) sections.push({ version: heading[1], lines: [line] });
		else sections.at(-1)?.lines.push(line);
	}
	return sections
		.filter(
			({ version }) =>
				semverHeading.test(version) &&
				compareVersions(version, from) > 0 &&
				compareVersions(version, to) <= 0,
		)
		.map(({ lines }) => lines.join("\n").trimEnd())
		.join("\n\n");
}

// The trume version that last set up this project: the one init or upgrade
// recorded, else the markers in skill copies and the vendored CLI's
// package.json (the oldest one counts, since its files date from it).
export function installedVersion(
	root: string,
	clis: readonly HookCli[],
): string | undefined {
	for (const file of [appliedVersionFile, legacyAppliedVersionFile]) {
		try {
			const applied = readFileSync(join(root, file), "utf8").trim();
			if (applied) return applied;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const versions: string[] = [];
	for (const cli of clis)
		for (const id of skillIds) {
			const marker = readAsset(
				root,
				`${skillDir[cli]}/${skillName(id, "link")}/.trume-version`,
			)
				?.toString()
				.trim();
			if (marker && compareVersions(marker, trumeVersion) < 0)
				versions.push(marker);
		}
	try {
		const vendored = readAsset(root, `${vendorDir}/package.json`);
		const version = vendored && JSON.parse(vendored.toString()).version;
		if (typeof version === "string" && version) versions.push(version);
	} catch {
		// A hand-edited package.json records no version.
	}
	return versions.sort(compareVersions)[0];
}

export function recordAppliedVersion(root: string): void {
	const path = join(root, appliedVersionFile);
	mkdirSync(dirname(path), { recursive: true });
	writeAtomic(path, `${trumeVersion}\n`);
}

export function whatsNew(from: string | undefined): string | undefined {
	if (from && compareVersions(from, trumeVersion) >= 0) return undefined;
	const changes = changesSince(from ?? "0.0.0");
	const heading = from
		? `What's new since ${from}:`
		: "Change history (the project's previously applied version is unknown):";
	return changes ? `${heading}\n\n${changes}` : undefined;
}

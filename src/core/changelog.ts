import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import changelog from "../../CHANGELOG.md" with { type: "text" };
import { readAsset, trumeVersion } from "./install-assets.ts";
import { skillDir, vendorDir } from "./install-paths.ts";
import { skillIds, skillName } from "./skill-names.ts";
import { writeAtomic } from "./state.ts";
import type { HookCli } from "./types.ts";

// Where init and upgrade record the trume version they applied. Session
// start refreshes linked skills (and their version markers) on its own, so
// the markers cannot tell what the user has already been told about.
export const appliedVersionFile = ".trume/version";

// Semver order: numeric parts compare as numbers and a prerelease
// (0.5.0-beta.3) sorts before its release (0.5.0).
export function compareVersions(a: string, b: string): number {
	const parse = (version: string) => {
		const [core = "", pre] = version.trim().replace(/^v/, "").split("-", 2);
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
	for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i++) {
		const l = leftParts[i];
		const r = rightParts[i];
		if (l === undefined) return -1;
		if (r === undefined) return 1;
		const diff =
			/^\d+$/.test(l) && /^\d+$/.test(r)
				? Number(l) - Number(r)
				: l.localeCompare(r);
		if (diff) return Math.sign(diff);
	}
	return 0;
}

// The CHANGELOG.md sections for versions after `from` up to `to`, in file
// order (newest first). Headings inside code fences are not sections.
export function changesSince(
	from: string,
	text: string = changelog,
	to: string = trumeVersion,
): string {
	const sections: { version: string; lines: string[] }[] = [];
	let fenced = false;
	for (const line of text.split(/\r?\n/)) {
		if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
		const heading = fenced ? null : /^## (\S+)/.exec(line);
		if (heading?.[1]) sections.push({ version: heading[1], lines: [line] });
		else sections.at(-1)?.lines.push(line);
	}
	return sections
		.filter(
			({ version }) =>
				compareVersions(version, from) > 0 && compareVersions(version, to) <= 0,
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
	try {
		const applied = readFileSync(join(root, appliedVersionFile), "utf8").trim();
		if (applied) return applied;
	} catch {
		// Projects set up before the record existed fall back to the markers.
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
			if (marker) versions.push(marker);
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
	if (!from || compareVersions(from, trumeVersion) >= 0) return undefined;
	const changes = changesSince(from);
	return changes ? `What's new since ${from}:\n\n${changes}` : undefined;
}

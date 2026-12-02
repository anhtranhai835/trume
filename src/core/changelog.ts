import changelog from "../../CHANGELOG.md" with { type: "text" };
import { readAsset, trumeVersion } from "./install-assets.ts";
import { skillDir, vendorDir } from "./install-paths.ts";
import { skillIds, skillName } from "./skill-names.ts";
import type { HookCli } from "./types.ts";

// The CHANGELOG.md sections newer than `from`, newest first. Releases are
// listed newest first under "## <version>" headings, so the sections above
// the one for `from` are the ones the user skipped. A version the file does
// not list (older than the changelog) gets every section.
export function changesSince(from: string, text: string = changelog): string {
	const newer: string[] = [];
	for (const section of text.split(/^(?=## )/m).slice(1)) {
		const version = section.slice(3).split(/\r?\n/, 1)[0]?.trim();
		if (version === from) break;
		newer.push(section.trimEnd());
	}
	return newer.join("\n\n");
}

// The trume version that last wrote this project's install, from the markers
// in skill copies and the vendored CLI's package.json. When they differ, the
// stale one counts: its files still date from that version. A plugin install
// keeps neither, so it has no recorded version.
export function installedVersion(
	root: string,
	clis: readonly HookCli[],
): string | undefined {
	const versions: string[] = [];
	for (const cli of clis)
		for (const id of skillIds) {
			const marker = readAsset(
				root,
				`${skillDir[cli]}/${skillName(id, "link")}/.trume-version`,
			);
			if (marker) versions.push(marker.toString().trim());
		}
	try {
		const vendored = readAsset(root, `${vendorDir}/package.json`);
		if (vendored)
			versions.push(String(JSON.parse(vendored.toString()).version));
	} catch {
		// A hand-edited package.json records no version.
	}
	return versions.find((version) => version !== trumeVersion) ?? versions[0];
}

export function whatsNew(from: string | undefined): string | undefined {
	if (!from || from === trumeVersion) return undefined;
	const changes = changesSince(from);
	return changes ? `What's new since ${from}:\n\n${changes}` : undefined;
}

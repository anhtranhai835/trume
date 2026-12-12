import { spawnSync } from "node:child_process";
import { gitOutput } from "./git.ts";

export function pullRequestProof(
	root: string,
	url: string,
): string | undefined {
	const result = spawnSync(
		"gh",
		[
			"pr",
			"view",
			url,
			"--json",
			"headRefOid,headRefName,statusCheckRollup",
			"--jq",
			`[.headRefOid, .headRefName, (.statusCheckRollup | map(.conclusion // .state) |
				any(. == "SUCCESS") and all(. == "SUCCESS" or . == "NEUTRAL" or . == "SKIPPED"))] | @tsv`,
		],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 5_000,
			env: { ...process.env, GH_PROMPT_DISABLED: "1" },
		},
	);
	if (result.error || result.status !== 0) return undefined;
	return result.stdout.toString().trimEnd() || undefined;
}

export function deliveryRepository(root: string, configured?: string): string {
	const remote = gitOutput(root, ["remote", "get-url", "origin"])
		?.toString()
		.trim();
	const parts =
		/^(?:https:\/\/|ssh:\/\/git@|git@)([^/:]+)[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
			remote ?? configured ?? "",
		);
	return parts ? `${parts[1]}/${parts[2]}`.toLowerCase() : "";
}

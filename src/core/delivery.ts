import { spawnSync } from "node:child_process";
import { gitOutput, parseRemoteUrl } from "./git.ts";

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

// GitHub's host and path, or only the path when the remote names an SSH alias
// such as github-work.
export function deliveryRepository(root: string, configured?: string): string {
	const remote = gitOutput(root, ["remote", "get-url", "origin"])
		?.toString()
		.trim();
	const url = parseRemoteUrl(
		(remote ?? configured ?? "").replace(
			/^(?:[^@/:\s]+@)?([^@/:\s]{2,}):(?!\/\/)\/?/,
			"ssh://git@$1/",
		),
	);
	if (!url || !["https:", "ssh:"].includes(url.protocol)) return "";
	const path = url.pathname.replace(/\/$/, "").replace(/\.git$/i, "");
	const host = url.hostname.replace(/^(?:ssh|www)\.(?=github\.com$)/i, "");
	return /^\/[\w.-]+\/[\w.-]+$/.test(path)
		? `${host.includes(".") ? host : ""}${path}`.toLowerCase()
		: "";
}

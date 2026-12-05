import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { requireBaseline } from "./baseline.ts";
import { isInheritedSource } from "./characterize.ts";
import { ensureDoc } from "./feature-documents.ts";
import type { StopDecision } from "./feature-stop.ts";
import { gitOutput } from "./git.ts";
import { sha256 } from "./hash.ts";
import { backlogItems, nextBacklogFeature, pendingInputs } from "./inputs.ts";
import {
	runtimeEscalation,
	stageDirectory,
	stagedFeature,
	stagePath,
} from "./layout.ts";
import { migrationUnits } from "./migration-baseline.ts";
import { ensureParityDocuments } from "./migration-parity.ts";
import { type ProjectConfig, readProjectConfig } from "./project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "./raw-log.ts";
import { projectRepos } from "./repos.ts";
import {
	type Feature,
	maxAttempts,
	type RuntimeState,
	readState,
	stateFilePath,
	updateState,
} from "./state.ts";
import { discardTask } from "./task.ts";
import { dropFeatureLocks } from "./task-locks.ts";
import { documentOrder as docOrder } from "./workflow.ts";

export function slugify(name: string): string {
	const slug = name
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/đ/gi, "d")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "feature";
}

export const awaitingCutover = "Awaiting user approval";

// F-numbers that already have a feature document.
function usedFeatureNumbers(projectRoot: string): Set<number> {
	const used = new Set<number>();
	for (const folder of (
		[...docOrder, "design", "implement", "evaluation"] as const
	).map(stageDirectory)) {
		try {
			for (const entry of readdirSync(join(projectRoot, folder))) {
				const match = /^F(\d+)(?:[.-]|$)/i.exec(entry);
				if (match) used.add(Number(match[1]));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return used;
}

// A named feature takes its unused backlog number, or one the backlog does
// not reserve. A migration feature must be a backlog row: its units follow
// the row's ID, so another number would carry another feature's units.
function nextFeatureId(
	projectRoot: string,
	used: Set<number>,
	name: string,
	mode: ProjectConfig["mode"],
) {
	const items = backlogItems(projectRoot);
	const listed = items.find(
		(item) => item.name.trim().toLowerCase() === name.trim().toLowerCase(),
	);
	if (listed && !used.has(Number(listed.id.slice(1)))) return listed.id;
	if (mode === "migration")
		throw new Error(
			listed
				? `${listed.id} ${listed.name} was already started.`
				: `"${name.trim()}" is not in the migration backlog. Open one of: ${items.map((item) => `${item.id} ${item.name}`).join(", ")}.`,
		);
	const max = Math.max(
		0,
		...used,
		...items.map((item) => Number(item.id.slice(1))),
	);
	return `F${String(max + 1).padStart(3, "0")}`;
}

export function setFeature(
	projectRoot: string,
	next: Feature | undefined,
	expected?: Feature,
	beforeSave?: (state: RuntimeState) => void,
) {
	ensureRuntimeDir(projectRoot);
	return updateState(stateFilePath(projectRoot), (state) => {
		if (expected && JSON.stringify(state.feature) !== JSON.stringify(expected))
			return false;
		beforeSave?.(state);
		if (next) state.feature = next;
		else delete state.feature;
		return true;
	});
}

export function openFeature(projectRoot: string): Feature | undefined {
	return readState(stateFilePath(projectRoot)).feature;
}

export function hasSource(root: string, config: ProjectConfig): boolean {
	const source =
		/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|dart|vue|svelte|c|cc|cpp|h|scala|exs?|lua|zig|html|css|sql)$/i;
	function walk(dir: string, prefix: string): boolean {
		return readdirSync(dir, { withFileTypes: true }).some((entry) => {
			const file = prefix + entry.name;
			if (
				entry.name.startsWith(".") ||
				["node_modules", "trume", "vendor", "dist"].includes(entry.name)
			)
				return false;
			return entry.isDirectory()
				? walk(join(dir, entry.name), `${file}/`)
				: entry.isFile() &&
						source.test(file) &&
						isInheritedSource(file, config);
		});
	}
	return projectRepos(root, config).some((repo) => {
		const files = gitOutput(repo.dir, [
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
		]);
		if (!files) return walk(repo.dir, repo.prefix);
		return files
			.toString("utf8")
			.split("\0")
			.some(
				(file) =>
					file &&
					source.test(file) &&
					isInheritedSource(repo.prefix + file, config) &&
					existsSync(join(repo.dir, file)),
			);
	});
}

// New work starts clean. An open feature blocks it; an open fix is replaced
// together with its task (as trume done would close it). Otherwise an
// unfinished task blocks it, and a finished one is dropped, or the new work
// would inherit its phase and test locks.
function assertCanOpenFeature(projectRoot: string, state: RuntimeState): void {
	const current = state.feature;
	if (current?.route === "feature" && current.phase !== "closed")
		throw new Error(
			`Feature ${current.id} (${current.name}) is still open. Finish it, or ask the user in plain words whether to close it and run trume done in their answer turn.`,
		);
	const replacingFix = current?.route === "fix" && current.phase !== "closed";
	if (!replacingFix && state.task && state.task.phase !== "done")
		throw new Error(
			`Task ${state.task.id} is still at step ${state.task.phase.toUpperCase()}. Finish it first.`,
		);
	discardTask(projectRoot, state);
}

export function startFeature(projectRoot: string, name: string): Feature {
	const feature = openNewFeature(projectRoot, name);
	if (!feature) throw new Error("Give the feature a name.");
	return feature;
}

export function startBacklogFeature(projectRoot: string): Feature | undefined {
	return openNewFeature(projectRoot);
}

function openNewFeature(
	projectRoot: string,
	name?: string,
): Feature | undefined {
	ensureRuntimeDir(projectRoot);
	const feature = updateState(
		stateFilePath(projectRoot),
		(state): Feature | undefined => {
			const backlog = name === undefined;
			if (
				backlog &&
				((state.feature && state.feature.phase !== "closed") ||
					(state.task && state.task.phase !== "done"))
			)
				return undefined;
			assertCanOpenFeature(projectRoot, state);
			const used = usedFeatureNumbers(projectRoot);
			const config = readProjectConfig(projectRoot);
			const item = backlog
				? nextBacklogFeature(projectRoot, state.feature?.id)
				: { id: nextFeatureId(projectRoot, used, name, config.mode), name };
			if (!item?.name) return undefined;
			const { id } = item;
			requireBaseline(projectRoot, id);
			const phase = docOrder[0];
			// Every input not yet digested, even when some others already are.
			const initialInputFiles = !used.size
				? pendingInputs(projectRoot).map(({ file }) => file)
				: [];
			const units =
				config.mode === "migration"
					? migrationUnits(projectRoot, id)
					: undefined;
			const feature: Feature = {
				...stagedFeature(id, `${id}-${slugify(item.name)}`),
				name: item.name.trim(),
				route: "feature",
				phase,
				testReqs: {},
				...(initialInputFiles.length && { initialInputFiles }),
				...(units && { migrationUnits: units }),
			};
			if (units) ensureParityDocuments(projectRoot, feature, units);
			ensureDoc(projectRoot, feature, phase);
			state.feature = feature;
			return feature;
		},
	);
	if (!feature) return undefined;
	appendTaskAudit(projectRoot, {
		action: "feature-start",
		taskId: feature.id,
		reason: `started feature ${feature.id}: ${feature.name}`,
		targets: [stagePath(feature, docOrder[0])],
	});
	return feature;
}

export function backlogCloseLine(root: string, closedId?: string): string {
	const item = nextBacklogFeature(root, closedId);
	return item
		? `Next in the backlog: ${item.id} ${item.name}. Say "continue" to start it.`
		: "Say what to build next.";
}

export function startFix(projectRoot: string, goal: string): Feature {
	const fix: Feature = {
		id: "FIX",
		name: goal.trim(),
		route: "fix",
		phase: "implement",
	};
	ensureRuntimeDir(projectRoot);
	updateState(stateFilePath(projectRoot), (state) => {
		assertCanOpenFeature(projectRoot, state);
		state.feature = fix;
	});
	appendTaskAudit(projectRoot, {
		action: "feature-start",
		taskId: "FIX",
		reason: `started fix: ${fix.name}`,
		targets: [],
	});
	return fix;
}

export function closeWork(projectRoot: string): string {
	const current = openFeature(projectRoot);
	if (!current) return "trume: no feature or fix is open.";
	if (
		!setFeature(projectRoot, undefined, current, (state) => {
			// The feature's open plan task closes with it, or the next feature
			// (or a quick fix) would inherit its phase, test lock and file scope.
			// A fix's tasks (trume task start <id>) carry no FIX- prefix.
			if (
				current.route === "fix" ||
				state.task?.id.startsWith(`${current.id}-`)
			)
				discardTask(projectRoot, state);
			if (
				current.phase !== "design" ||
				current.design?.rejections !== maxAttempts
			)
				return;
			const escalation = join(projectRoot, runtimeEscalation);
			if (
				existsSync(escalation) &&
				readFileSync(escalation, "utf8").startsWith(
					`# Design blocked for ${current.id}\n`,
				)
			) {
				rmSync(escalation);
			}
		})
	)
		throw new Error(
			"the active feature changed. Confirm what to close before running trume done again.",
		);
	if (current.route === "feature") dropFeatureLocks(projectRoot, current.id);
	appendTaskAudit(projectRoot, {
		action: current.route === "feature" ? "feature-pause" : "feature-close",
		taskId: current.id,
		reason: `the user closed ${current.route} ${current.id}`,
		targets:
			current.route === "feature" ? [stagePath(current, "implement")] : [],
	});
	return current.route === "fix"
		? `trume: closed fix "${current.name}".`
		: `trume: paused feature ${current.id} (${current.name}).\n${backlogCloseLine(projectRoot)}`;
}

// Remind once per state of what is wrong: the same problem on unchanged
// content lets the agent stop instead of looping. (stop_hook_active cannot
// tell: it is already set by the hook's earlier step-to-step continues.)
export function remindOnce(
	projectRoot: string,
	feature: Feature,
	key: string,
	reason: string,
	explicit = false,
): StopDecision {
	const version = sha256(key);
	if (feature.reminded === version)
		return explicit ? { type: "continue", reason } : { type: "allow" };
	if (!setFeature(projectRoot, { ...feature, reminded: version }, feature))
		return { type: "allow" };
	return { type: "continue", reason };
}

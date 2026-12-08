import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readSkillLessons } from "../core/feedback.ts";
import { sha256 } from "../core/hash.ts";
import { trumeCommand } from "../core/install-paths.ts";
import { taskEscalation } from "../core/layout.ts";
import { readProjectConfig } from "../core/project.ts";
import { appendTaskAudit, ensureRuntimeDir } from "../core/raw-log.ts";
import { canonicalSkills, skillName } from "../core/skill-names.ts";
import {
	resetSkillSessions,
	skillSignalEvidence,
} from "../core/skill-signals.ts";
import { readState, stateFilePath, writeAtomic } from "../core/state.ts";
import { templateAssets } from "../core/template-assets.ts";
import { featureDocs } from "../core/templates.ts";
import { overlayAsset, skillIds } from "./overlay-assets.ts";
import { scoreOverlay } from "./overlay-score.ts";
import {
	type OverlayAsset,
	type OverlayKind,
	overlayKey,
	proposalScoreSchema,
	withOverlayLock,
} from "./overlay-store.ts";

const pendingSchema = z.strictObject({
	draftHash: z.string().regex(/^[a-f0-9]{64}$/),
	// The overlay the draft was scored against; a newer one must be re-proposed.
	baseHash: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	score: proposalScoreSchema,
	reasons: z.array(z.string()),
	proposedAt: z.iso.datetime(),
});

const draftFile = (key: string) => `.trume/overlay-drafts/${key}.md`;

const knownOverlayKeys = new Set([
	...[...skillIds].map((id) => overlayKey({ kind: "skill", id, base: "" })),
	...[
		...Object.keys(templateAssets),
		...Object.keys(featureDocs).map((doc) => `feature/${doc}`),
	].map((id) => overlayKey({ kind: "template", id, base: "" })),
]);

export function improveOverlayInstructions(
	root: string,
	asset: OverlayAsset,
): string {
	const { kind, id } = asset;
	const subject =
		kind === "skill"
			? `skill ${skillName(id, readProjectConfig(root).install)}`
			: `template ${id}`;
	const trume = trumeCommand();
	return `trume: the user asked for a draft improvement to ${subject}. Run \`${trume} overlay evidence ${kind} ${id}\` and read what it prints. Write the full proposed Markdown to \`${draftFile(overlayKey(asset))}\`, following \`${skillName("writing-for-agents", readProjectConfig(root).install)}\`. If the signals come from the model, the environment, or a tool, write \`NO CHANGE: <reason>\` as the first line instead. Run \`${trume} overlay propose ${kind} ${id}\`, then have the independent reviewer check it. Fix and re-review any issues. On a pass, run approve overlay and relay its notice.`;
}

export function overlayEvidence(
	root: string,
	{ kind, id }: OverlayAsset,
): string {
	const lines = kind === "skill" ? skillSignalEvidence(root, id) : [];
	const lessons =
		kind === "skill"
			? readSkillLessons(root)
					.filter((lesson) => lesson.skill === id)
					.sort((a, b) => b.ts.localeCompare(a.ts))
			: [];
	if (lessons.length)
		lines.push(
			...(lines.length ? [""] : []),
			`Lessons for skill ${id}:`,
			...lessons.map(
				({ ts, feature, cue, lesson, evidence }) =>
					`${ts} ${feature ?? "no feature"}: cue: ${cue} | lesson: ${lesson} | evidence: ${evidence}`,
			),
		);
	if (!lines.length)
		lines.push(
			kind === "skill"
				? `No signals recorded for skill ${id}.`
				: "No skill signals for templates.",
		);
	try {
		const state = readState(stateFilePath(root));
		const path = taskEscalation(state.feature, state.task?.id);
		const escalation = readFileSync(join(root, path), "utf8");
		lines.push(
			"",
			`First 40 lines of ${path}:`,
			...escalation.split(/\r?\n/).slice(0, 40),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	lines.push(
		"",
		`Read the current effective content with \`${trumeCommand()} overlay show ${kind} ${id}\`.`,
	);
	return lines.join("\n");
}

function checkDirectory(path: string): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !stat.isDirectory())
		throw new Error(`The overlay directory must be local: ${path}.`);
}

function proposalPath(root: string, asset: OverlayAsset): string {
	// Pending proposals live in the draft's checkout. Approved overlays are shared.
	const runtime = join(root, ".trume");
	const overlays = join(runtime, "overlays");
	const pending = join(overlays, "pending");
	for (const dir of [runtime, overlays, pending]) checkDirectory(dir);
	return join(pending, `${overlayKey(asset)}.json`);
}

function checkedDraftFile(root: string, key: string): string {
	const file = draftFile(key);
	checkDirectory(join(root, ".trume"));
	checkDirectory(dirname(join(root, file)));
	if (lstatSync(join(root, file), { throwIfNoEntry: false })) return file;
	// Keep pending proposals and review records keyed by their original path.
	const legacy = `trume/overlay-drafts/${key}.md`;
	checkDirectory(join(root, "trume"));
	checkDirectory(dirname(join(root, legacy)));
	return lstatSync(join(root, legacy), { throwIfNoEntry: false })
		? legacy
		: file;
}

function readRegularFile(path: string): Buffer | undefined {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isFile())
		throw new Error(
			`An overlay draft or proposal must be a regular file: ${path}.`,
		);
	return readFileSync(path);
}

function hashDraft(bytes: Buffer): string {
	return sha256(bytes);
}

function lineChanges(base: string, candidate: string): string {
	const split = (text: string) =>
		text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
	const oldLines = split(base);
	const newLines = split(candidate);
	const remaining = new Map<string, number>();
	for (const line of oldLines)
		remaining.set(line, (remaining.get(line) ?? 0) + 1);
	let shared = 0;
	for (const line of newLines) {
		const count = remaining.get(line);
		if (!count) continue;
		shared++;
		remaining.set(line, count - 1);
	}
	return `+${newLines.length - shared}/-${oldLines.length - shared} lines`;
}

export function proposeOverlay(
	root: string,
	asset: OverlayAsset,
): {
	code: 0 | 1;
	text: string;
} {
	return withOverlayLock(root, asset, (overlay) => {
		const draft = checkedDraftFile(root, overlayKey(asset));
		const bytes = readRegularFile(join(root, draft));
		if (!bytes) throw new Error(`Overlay draft not found: ${draft}.`);
		// An approved overlay is stored with LF endings, so compare as LF.
		const candidate = canonicalSkills(
			bytes.toString("utf8").replaceAll("\r\n", "\n"),
		);
		const pending = proposalPath(root, asset);
		const firstLine = candidate.split(/\r?\n/, 1)[0] ?? "";
		if (firstLine.startsWith("NO CHANGE:")) {
			const reason = firstLine.slice("NO CHANGE:".length).trim();
			if (!reason) throw new Error("Give a reason on the NO CHANGE: line.");
			rmSync(pending, { force: true });
			appendTaskAudit(root, {
				action: "overlay-no-change",
				skill: asset.id,
				reason,
			});
			return { code: 0, text: `trume: NO CHANGE: ${reason}` };
		}
		const base = overlay.effectiveOverlay();
		// Nothing to approve: approving would only reset the overlay's age.
		if (candidate === base.replaceAll("\r\n", "\n")) {
			rmSync(pending, { force: true });
			return {
				code: 0,
				text: `trume: ${draft} matches the active overlay; nothing to approve.`,
			};
		}
		const { result: score, reasons } = scoreOverlay(
			asset.kind,
			base,
			candidate,
		);
		const text = [
			`trume: overlay score for ${asset.kind} ${asset.id}: ${score} (${lineChanges(base, candidate)}).`,
			...reasons,
		];
		if (score === "blocked") {
			rmSync(pending, { force: true });
			return { code: 1, text: text.join("\n") };
		}
		ensureRuntimeDir(root);
		mkdirSync(dirname(pending), { recursive: true });
		const proposal = {
			draftHash: hashDraft(bytes),
			baseHash: hashDraft(Buffer.from(base)),
			score,
			reasons,
			proposedAt: new Date().toISOString(),
		};
		writeAtomic(pending, `${JSON.stringify(proposal)}\n`);
		text.push(
			`Run the independent reviewer on ${draft}. On a pass, run trume approve overlay ${asset.kind} ${asset.id} and relay its notice.`,
		);
		return { code: 0, text: text.join("\n") };
	});
}

function parseRecord(record: Buffer): unknown {
	try {
		return JSON.parse(record.toString("utf8"));
	} catch {
		return undefined;
	}
}

export function pendingOverlayReviews(root: string): Record<string, string> {
	const pending = join(root, ".trume", "overlays", "pending");
	if (!lstatSync(pending, { throwIfNoEntry: false })?.isDirectory()) return {};
	const entries: [string, string][] = [];
	for (const file of readdirSync(pending)) {
		if (!file.endsWith(".json")) continue;
		const key = file.slice(0, -5);
		if (!knownOverlayKeys.has(key)) continue;
		// A damaged draft or record must not stop unrelated reviews; approve
		// reports it.
		let draft: string;
		let bytes: Buffer | undefined;
		let record: Buffer | undefined;
		try {
			draft = checkedDraftFile(root, key);
			bytes = readRegularFile(join(root, draft));
			record = readRegularFile(join(pending, file));
		} catch {
			continue;
		}
		if (!bytes || !record) continue;
		const proposal = pendingSchema.safeParse(parseRecord(record));
		if (proposal.success && proposal.data.draftHash === hashDraft(bytes))
			entries.push([
				draft,
				createHash("sha256").update(bytes).update(record).digest("hex"),
			]);
	}
	return Object.fromEntries(entries);
}

export function approveOverlay(
	root: string,
	asset: OverlayAsset,
	checkReview?: import("../core/user-turn.ts").CheckDocumentReview,
): string {
	return withOverlayLock(root, asset, (overlay) => {
		const pending = proposalPath(root, asset);
		const record = readRegularFile(pending);
		if (!record)
			throw new Error(
				`No pending overlay proposal for ${asset.kind} ${asset.id}. Ask the agent to propose a draft first.`,
			);
		const proposal = pendingSchema.safeParse(parseRecord(record));
		if (!proposal.success)
			throw new Error(
				`The pending overlay proposal for ${asset.kind} ${asset.id} is damaged. Ask the agent to propose the draft again.`,
			);
		const { draftHash, baseHash, score } = proposal.data;
		if (!baseHash)
			throw new Error(
				"The pending proposal is missing its base hash. Ask the agent to propose the overlay again against the current asset.",
			);
		if (hashDraft(Buffer.from(overlay.effectiveOverlay())) !== baseHash)
			throw new Error(
				"Cannot approve the overlay because the active overlay changed after the draft was scored; ask the agent to propose again.",
			);
		const draft = checkedDraftFile(root, overlayKey(asset));
		const bytes = readRegularFile(join(root, draft));
		if (!bytes || hashDraft(bytes) !== draftHash)
			throw new Error(
				"Cannot approve the overlay because the draft changed after it was scored; ask the agent to propose again.",
			);
		checkReview?.(
			draft,
			createHash("sha256").update(bytes).update(record).digest("hex"),
		);
		overlay.applyOverlay(bytes.toString("utf8"), {
			appliedAt: new Date().toISOString(),
			score,
		});
		rmSync(pending, { force: true });
		rmSync(join(root, draft), { force: true });
		if (asset.kind === "skill") resetSkillSessions(root, asset.id);
		appendTaskAudit(root, {
			action: "overlay-apply",
			skill: asset.id,
			reason: score,
		});
		return `trume: overlay score for ${asset.kind} ${asset.id}: ${score}\ntrume: approved ${draft} after review`;
	});
}

export function rejectOverlayTarget(
	root: string,
	kind: OverlayKind,
	id: string,
): string {
	const target = { kind, id, base: "" };
	const asset = knownOverlayKeys.has(overlayKey(target))
		? overlayAsset(kind, id)
		: target;
	return withOverlayLock(root, asset, () => {
		const draft = checkedDraftFile(root, overlayKey(asset));
		rmSync(proposalPath(root, asset), { force: true });
		rmSync(join(root, draft), { force: true });
		return `trume: rejected the overlay draft for ${asset.kind} ${asset.id}.`;
	});
}

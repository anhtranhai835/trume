import { spawnSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { ensureRuntimeDir } from "../core/raw-log.ts";
import { canonicalSkills } from "../core/skill-names.ts";
import {
	readState,
	stateFilePath,
	withFileLock,
	writeAtomic,
} from "../core/state.ts";

export type OverlayKind = "skill" | "template";
export type OverlayAsset = { kind: OverlayKind; id: string; base: string };
export const proposalScoreSchema = z.enum(["better", "unclear", "worse"]);
const overlaySchema = z.strictObject({
	base: z.string(),
	content: z.string().min(1),
	appliedAt: z.iso.datetime().optional(),
	score: proposalScoreSchema.optional(),
});
type SavedOverlay = z.infer<typeof overlaySchema>;
type Approval = Pick<SavedOverlay, "appliedAt" | "score">;

export class OverlayConflict extends Error {
	constructor({ kind, id }: OverlayAsset, reason?: string) {
		const show = `trume overlay show ${kind} ${id}`;
		super(
			`Overlay conflict for ${kind} ${id}. ${reason ? `${reason} ` : ""}Use \`${show} --saved\` and \`${show} --base\` to inspect both versions. Apply a resolved copy or run \`trume overlay rollback ${kind} ${id}\` to use the new bundled version.`,
		);
	}
}

export function overlayKey({ kind, id }: OverlayAsset): string {
	if (!/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(id)) {
		throw new Error("Invalid overlay asset ID.");
	}
	return `${kind}--${id.replaceAll("/", "_")}`;
}

function overlayOwner(root: string): string {
	// Task worktrees belong to the same project as their parent checkout.
	return readState(stateFilePath(root)).parent?.root ?? root;
}

function overlayDirectory(owner: string, location: "trume" | ".trume"): string {
	const parent = join(owner, location);
	const dir = join(parent, "overlays");
	for (const path of [parent, dir]) {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat && !stat.isDirectory()) {
			throw new Error("The trume overlay store must be a local directory.");
		}
	}
	return dir;
}

function overlayPaths(owner: string, file: string) {
	return {
		owner,
		path: join(overlayDirectory(owner, "trume"), file),
		legacy: join(overlayDirectory(owner, ".trume"), file),
	};
}

type OverlayPaths = ReturnType<typeof overlayPaths>;

function assetPaths(root: string, asset: OverlayAsset): OverlayPaths {
	return overlayPaths(overlayOwner(root), `${overlayKey(asset)}.json`);
}

function withStoreLock<T>({ owner, legacy }: OverlayPaths, run: () => T): T {
	ensureRuntimeDir(owner);
	mkdirSync(dirname(legacy), { recursive: true });
	return withFileLock(legacy, `${basename(legacy)} overlay`, run);
}

function needsMigration({ path, legacy }: OverlayPaths): boolean {
	return (
		!lstatSync(path, { throwIfNoEntry: false }) &&
		Boolean(lstatSync(legacy, { throwIfNoEntry: false }))
	);
}

// Caller holds the same runtime lock used for overlay writes.
function migrateOverlay(paths: OverlayPaths): void {
	if (!needsMigration(paths)) return;
	const { path, legacy } = paths;
	if (!lstatSync(legacy).isFile())
		throw new Error("An overlay must be a regular file.");
	mkdirSync(dirname(path), { recursive: true });
	writeAtomic(path, readFileSync(legacy), true);
	rmSync(legacy, { force: true });
}

function legacyOverlays(owner: string): OverlayPaths[] {
	const directory = overlayDirectory(owner, ".trume");
	if (!lstatSync(directory, { throwIfNoEntry: false })) return [];
	return readdirSync(directory, { withFileTypes: true })
		.filter(
			(file) =>
				file.isFile() &&
				/^(?:skill|template)--[a-z0-9_-]+\.json$/.test(file.name),
		)
		.map((file) => overlayPaths(owner, file.name));
}

export function duplicateLegacyOverlays(owner: string): string[] {
	return legacyOverlays(owner).flatMap(({ path, legacy }) =>
		lstatSync(path, { throwIfNoEntry: false }) ? [legacy] : [],
	);
}

export function migrateLegacyOverlays(root: string, preview: boolean) {
	const moves = legacyOverlays(overlayOwner(root)).filter(needsMigration);
	if (!preview) {
		for (const paths of moves)
			withStoreLock(paths, () => migrateOverlay(paths));
	}
	return moves;
}

function readOverlay(path: string): SavedOverlay | undefined {
	try {
		if (!lstatSync(path).isFile())
			throw new Error("An overlay must be a regular file.");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const text = readFileSync(path, "utf8");
	try {
		return overlaySchema.parse(JSON.parse(text));
	} catch {
		throw new Error(
			`${path} is not a valid overlay. Fix the file or run trume overlay rollback for it.`,
		);
	}
}

export function savedOverlay(
	root: string,
	asset: OverlayAsset,
	{ readOnly = false }: { readOnly?: boolean } = {},
): SavedOverlay | undefined {
	const paths = assetPaths(root, asset);
	return readOnly
		? (readOverlay(paths.path) ?? readOverlay(paths.legacy))
		: readStoredOverlay(paths);
}

function readStoredOverlay(paths: OverlayPaths): SavedOverlay | undefined {
	if (needsMigration(paths)) {
		return withStoreLock(paths, () => {
			migrateOverlay(paths);
			return readOverlay(paths.path);
		});
	}
	return readOverlay(paths.path);
}

function mergeOverlay(
	saved: SavedOverlay,
	base: string,
	asset: OverlayAsset,
): string {
	if (saved.content === saved.base || saved.content === base) return base;
	const temp = mkdtempSync(join(tmpdir(), "trume-overlay-"));
	const names = ["project.md", "previous.md", "bundled.md"] as const;
	// Mixed CRLF/LF inputs would conflict on every line.
	const lf = (text: string) => text.replaceAll("\r\n", "\n");
	try {
		writeFileSync(join(temp, names[0]), lf(saved.content));
		writeFileSync(join(temp, names[1]), lf(saved.base));
		writeFileSync(join(temp, names[2]), lf(base));
		const result = spawnSync("git", ["merge-file", "-p", ...names], {
			cwd: temp,
			encoding: "utf8",
			timeout: 10_000,
			maxBuffer:
				Buffer.byteLength(saved.content) + Buffer.byteLength(base) + 1_048_576,
			windowsHide: true,
		});
		if (result.status === 0) return result.stdout;
		if (result.status !== null && result.status >= 1 && result.status <= 127)
			throw new OverlayConflict(asset);
		throw new Error(
			`Could not rebase ${asset.kind} ${asset.id} with git merge-file: ${result.error?.message ?? (result.stderr?.trim() || "Git returned an error")}`,
		);
	} finally {
		for (const name of names) rmSync(join(temp, name), { force: true });
		rmdirSync(temp);
	}
}

function saveOverlay(path: string, overlay: SavedOverlay): void {
	writeAtomic(path, `${JSON.stringify(overlay)}\n`);
}

function rebaseOverlay(
	path: string,
	asset: OverlayAsset,
	save = (overlay: SavedOverlay) => saveOverlay(path, overlay),
): string | undefined {
	const saved = readOverlay(path);
	if (!saved) return undefined;
	const base = asset.base;
	if (saved.base === base) return saved.content;
	const content = mergeOverlay(saved, base, asset);
	if (!content.trim())
		throw new OverlayConflict(asset, "The merged content is empty.");
	save({ ...saved, base, content });
	return content;
}

export function activeOverlay(
	root: string,
	asset: OverlayAsset,
): string | undefined {
	const paths = assetPaths(root, asset);
	const saved = readStoredOverlay(paths);
	if (!saved) return undefined;
	if (saved.base === asset.base) return saved.content;
	return withStoreLock(paths, () => rebaseOverlay(paths.path, asset));
}

export function effectiveOverlay(
	root: string,
	asset: OverlayAsset,
	previewRebase?: (path: string) => void,
): string {
	if (previewRebase) {
		const paths = assetPaths(root, asset);
		const { path, legacy } = paths;
		if (needsMigration(paths)) {
			previewRebase(path);
			return rebaseOverlay(legacy, asset, () => {}) ?? asset.base;
		}
		return rebaseOverlay(path, asset, () => previewRebase(path)) ?? asset.base;
	}
	return activeOverlay(root, asset) ?? asset.base;
}

// Draft operations keep the proposal and overlay together under this lock.
export function withOverlayLock<T>(
	root: string,
	asset: OverlayAsset,
	operation: (overlay: {
		effectiveOverlay: () => string;
		applyOverlay: (content: string, approval?: Approval) => void;
	}) => T,
): T {
	const paths = assetPaths(root, asset);
	const { path } = paths;
	return withStoreLock(paths, () =>
		operation({
			effectiveOverlay: () => {
				migrateOverlay(paths);
				return rebaseOverlay(path, asset) ?? asset.base;
			},
			applyOverlay: (content, approval) => {
				if (!content.trim())
					throw new Error("An overlay must contain Markdown.");
				migrateOverlay(paths);
				mkdirSync(dirname(path), { recursive: true });
				saveOverlay(path, {
					base: asset.base,
					content: canonicalSkills(content.replaceAll("\r\n", "\n")),
					...approval,
				});
			},
		}),
	);
}

export function applyOverlay(
	root: string,
	asset: OverlayAsset,
	content: string,
): void {
	if (!content.trim()) throw new Error("An overlay must contain Markdown.");
	withOverlayLock(root, asset, (overlay) => overlay.applyOverlay(content));
}

export function rollbackOverlay(root: string, asset: OverlayAsset): void {
	const paths = assetPaths(root, asset);
	const { path, legacy } = paths;
	if (!lstatSync(path, { throwIfNoEntry: false }) && !needsMigration(paths))
		return;
	withStoreLock(paths, () => {
		// Explicit rollback must not bring a superseded legacy copy back into use.
		rmSync(legacy, { force: true });
		rmSync(path, { force: true });
	});
}

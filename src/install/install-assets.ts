import { isUtf8 } from "node:buffer";
import {
	lstatSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import pluginPackage from "../../plugin/package.json" with { type: "json" };
import { sha256 } from "../core/hash.ts";
import {
	isInstallAsset,
	isProjectSkillPath,
	skillDir,
	vendorDir,
} from "../core/install-paths.ts";
import type { InstallMode } from "../core/project.ts";
import { nameSkills, skillIds, skillName } from "../core/skill-names.ts";
import type { HookCli } from "../hooks/types.ts";
import { bundledSkills } from "../overlays/overlay-assets.ts";

export const trumeVersion = pluginPackage.version;
export const vendorEntry = `${vendorDir}/dist/trume.js`;
export const vendorManifest = `${vendorDir}/.trume-files.json`;
export const linkSkillInventory = ".trume/skill-install.json";
const versionMarker = ".trume-version";
// Link installs before the skill inventory used these rendered skill files.
// Match their exact bytes so an edited copy stays with its owner.
const legacySkillDigests: Record<string, string> = {
	"trume-debug/SKILL.md":
		"8b02e36ea6add52a451a6ee4b78cf0060ddf37d9f356f12191d99e29d796352b",
	"trume-plan/SKILL.md":
		"4ef107f395cd2e6f21c36f392c3a1aa153249d737d8cd07a939587e381075950",
	"trume-tdd/SKILL.md":
		"0265fe81b2d7aec66394274208fc99119e5cad4cf955587ea53362a09efe1565",
};
export const installDigest = (content: string | Buffer) => {
	const bytes = typeof content === "string" ? Buffer.from(content) : content;
	return sha256(
		isUtf8(bytes) ? bytes.toString("utf8").replaceAll("\r\n", "\n") : bytes,
	);
};

type Assets = Map<string, Buffer>;
type Inventory = Record<string, string>;

type AssetPlan = {
	write: Assets;
	keep: string[];
	remove: Map<string, string>;
};

function localFilePath(root: string, path: string): string | undefined {
	const parts = path.split("/");
	let target = root;
	for (const [index, part] of parts.entries()) {
		target = join(target, part);
		const stat = lstatSync(target, { throwIfNoEntry: false });
		if (
			stat &&
			!(index === parts.length - 1 ? stat.isFile() : stat.isDirectory())
		)
			return undefined;
	}
	return target;
}

export function localProjectFile(root: string, path: string): string {
	const target = localFilePath(root, path);
	if (target === undefined)
		throw new Error(`Expected a local file at ${path}.`);
	return target;
}

export function readAsset(
	root: string,
	path: string,
	skipNonlocal = false,
): Buffer | undefined {
	const target = skipNonlocal
		? localFilePath(root, path)
		: localProjectFile(root, path);
	if (target === undefined) return undefined;
	try {
		return readFileSync(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function listFiles(directory: string, prefix = ""): string[] {
	return readdirSync(join(directory, prefix), { withFileTypes: true })
		.flatMap((entry) => {
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) return listFiles(directory, path);
			return entry.isFile() ? [path] : [];
		})
		.sort();
}

const skillsDirectory = () => fileURLToPath(bundledSkills());
const skillPrefix = `${vendorDir}/skills/`;

function bundledInventory(): Inventory | undefined {
	// When the source is another vendored runtime, exclude any user files
	// added alongside its base skills.
	const parent = dirname(skillsDirectory().replace(/[/\\]$/, ""));
	return basename(parent) === "vendor" && basename(dirname(parent)) === "trume"
		? readInstallInventory(dirname(dirname(parent)))
		: undefined;
}

function bundledSkillPaths(): string[] {
	const inventory = bundledInventory();
	return inventory
		? Object.keys(inventory)
				.filter((path) => path.startsWith(skillPrefix))
				.map((path) => path.slice(skillPrefix.length))
		: listFiles(skillsDirectory());
}

function skillCopies(
	root: string,
	clis: readonly HookCli[],
	refreshOnly: boolean,
): Assets {
	const result: Assets = new Map();
	const outdated = new Map<string, string[]>();
	for (const id of skillIds) {
		const name = skillName(id, "link");
		const folders = clis
			.map((cli) => `${skillDir[cli]}/${name}`)
			.filter(
				(folder) =>
					!refreshOnly ||
					readAsset(root, `${folder}/${versionMarker}`)?.toString().trim() !==
						trumeVersion ||
					!lstatSync(localProjectFile(root, `${folder}/SKILL.md`), {
						throwIfNoEntry: false,
					}),
			);
		if (folders.length) outdated.set(id, folders);
	}
	if (!outdated.size) return result;

	for (const path of bundledSkillPaths()) {
		const slash = path.indexOf("/");
		const id = path.slice(0, slash);
		const folders = outdated.get(id);
		if (!folders) continue;
		const file = path.slice(slash + 1);
		const bytes = readFileSync(join(skillsDirectory(), path));
		let contents = bytes;
		if (isUtf8(bytes)) {
			let text = nameSkills(bytes.toString("utf8"), "link").replace(
				/\.\.\/([a-z][\w-]*)\//g,
				(link, sibling: string) =>
					skillIds.has(sibling) ? `../${skillName(sibling, "link")}/` : link,
			);
			if (file === "SKILL.md") {
				text = text.replace(
					/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/,
					(frontmatter) =>
						frontmatter.replace(
							/^name:[ \t]*[^\r\n]+/m,
							`name: ${skillName(id, "link")}`,
						),
				);
			}
			contents = Buffer.from(text);
		}
		for (const folder of folders) result.set(`${folder}/${file}`, contents);
	}
	for (const folders of outdated.values()) {
		for (const folder of folders)
			result.set(
				`${folder}/${versionMarker}`,
				Buffer.from(`${trumeVersion}\n`),
			);
	}
	return result;
}

function bundleFiles(): Assets {
	const directory = new URL(
		import.meta.url.endsWith(".ts") ? "../../plugin/dist/" : "./",
		import.meta.url,
	);
	const files: Assets = new Map();
	const inventory = bundledInventory();
	if (inventory) {
		const dist = `${vendorDir}/dist/`;
		for (const path of Object.keys(inventory)) {
			if (path.startsWith(dist))
				files.set(
					path,
					readFileSync(new URL(path.slice(dist.length), directory)),
				);
		}
		return files;
	}
	// Bun's output graph describes real static and dynamic imports. Starting at
	// the entry point leaves stale chunks from previous builds out of the copy.
	const { outputs } = JSON.parse(
		readFileSync(new URL(".trume-bundle.json", directory), "utf8"),
	) as {
		outputs: Record<
			string,
			{ imports: { path: string; external?: boolean }[] }
		>;
	};
	const visit = (file: string) => {
		const path = `${vendorDir}/dist/${file}`;
		if (files.has(path)) return;
		const contents = readFileSync(new URL(file, directory));
		files.set(path, contents);
		const output = outputs[`./${file}`];
		if (!output)
			throw new Error(
				`Missing ${file} in the trume bundle graph. Rebuild with bun run build.`,
			);
		for (const dependency of output.imports) {
			if (dependency.external) continue;
			const chunk = /^\.\/([\w.-]+\.js)$/.exec(dependency.path)?.[1];
			if (!chunk)
				throw new Error(
					`Invalid chunk in the trume bundle graph: ${dependency.path}`,
				);
			visit(chunk);
		}
	};
	visit("trume.js");
	return files;
}

function vendorFiles(): Assets {
	const files = bundleFiles();
	files.set(
		`${vendorDir}/package.json`,
		Buffer.from(
			`${JSON.stringify({ type: "module", private: true, version: trumeVersion }, null, 2)}\n`,
		),
	);
	for (const file of bundledSkillPaths()) {
		files.set(
			`${skillPrefix}${file}`,
			readFileSync(join(skillsDirectory(), file)),
		);
	}
	return files;
}

export function readInstallInventory(
	root: string,
	manifest = vendorManifest,
	owns = isInstallAsset,
): Inventory | undefined {
	const contents = readAsset(root, manifest);
	if (!contents) return undefined;
	const files: unknown = JSON.parse(contents.toString("utf8"));
	if (files && typeof files === "object" && !Array.isArray(files)) {
		const entries = Object.entries(files);
		if (
			entries.every(
				([path, digest]) =>
					owns(path) &&
					path !== manifest &&
					path
						.split("/")
						.every((part) => !part.endsWith(".") && /^[\w.-]+$/.test(part)) &&
					typeof digest === "string" &&
					/^[a-f0-9]{64}$/.test(digest),
			)
		)
			return Object.fromEntries(entries);
	}
	throw new Error(`Invalid trume file inventory in ${manifest}.`);
}

export function planAssets(
	root: string,
	install: InstallMode,
	previous: InstallMode,
	operation: "init" | "upgrade" | "refresh",
	clis: readonly HookCli[],
	dropped: readonly HookCli[] = [],
): AssetPlan {
	const plan: AssetPlan = { write: new Map(), keep: [], remove: new Map() };
	const belongsTo = (path: string, hosts: readonly HookCli[]) =>
		hosts.some((cli) => path.startsWith(`${skillDir[cli]}/`));
	// Hosts share skill folders: a dropped host's folder stays while a kept
	// host still reads it.
	const droppedPath = (path: string) =>
		belongsTo(path, dropped) && !belongsTo(path, clis);
	if (install === "plugin") {
		// The plugin brings its own skills. Remove the copies an earlier link or
		// vendor install left (project.yaml may already say plugin), keeping any
		// file the user changed.
		if (operation === "refresh") return plan;
		for (const [inventoryPath, inventory] of [
			[vendorManifest, readInstallInventory(root)],
			[
				linkSkillInventory,
				readInstallInventory(root, linkSkillInventory, isProjectSkillPath),
			],
		] as const) {
			// Without .trume/ the record of the link copies is lost, but unchanged
			// copies of this version can still be told by their content.
			const files =
				inventory ??
				(inventoryPath === linkSkillInventory && previous === "link"
					? Object.fromEntries(
							[...skillCopies(root, [...clis, ...dropped], false)].map(
								([path, bytes]) => [path, installDigest(bytes)],
							),
						)
					: undefined);
			if (!files) continue;
			for (const [path, digest] of Object.entries(files)) {
				const contents = readAsset(root, path, droppedPath(path));
				if (contents && installDigest(contents) === digest)
					plan.remove.set(path, digest);
				else if (contents) plan.keep.push(path);
			}
			const record = readAsset(root, inventoryPath);
			if (record) plan.remove.set(inventoryPath, installDigest(record));
		}
		return plan;
	}
	const activeAsset = (path: string) =>
		!isProjectSkillPath(path) || belongsTo(path, clis);
	const vendorFilesOnDisk =
		previous === "vendor" && operation !== "refresh"
			? readInstallInventory(root)
			: undefined;
	const linkFilesOnDisk =
		previous === "link"
			? readInstallInventory(root, linkSkillInventory, isProjectSkillPath)
			: undefined;
	const vendorPaths = Object.keys(vendorFilesOnDisk ?? {});
	const cloneFiles =
		install === "vendor" &&
		operation === "init" &&
		vendorFilesOnDisk &&
		!vendorPaths.some((path) => droppedPath(path)) &&
		clis.every((cli) => vendorPaths.some((path) => belongsTo(path, [cli])))
			? Object.fromEntries(
					Object.entries(vendorFilesOnDisk).filter(([path]) =>
						activeAsset(path),
					),
				)
			: undefined;
	const missing =
		cloneFiles &&
		Object.entries(cloneFiles).filter(([path]) => !readAsset(root, path));
	if (cloneFiles && !missing?.length) {
		plan.keep.push(...Object.keys(cloneFiles), vendorManifest);
		return plan;
	}

	// Retire the vendored runtime on any switch to link. An upgrade also leaves
	// the old tracked skill paths deleted; link copies are generated on the next
	// init or SessionStart.
	const retiringVendor = vendorFilesOnDisk && install === "link";
	const files: Assets =
		retiringVendor && operation === "upgrade"
			? new Map()
			: skillCopies(root, clis, operation === "refresh");
	if (install === "vendor") {
		for (const [path, bytes] of vendorFiles()) files.set(path, bytes);
		if (
			missing?.some(([path, digest]) => {
				const contents = files.get(path);
				return !contents || installDigest(contents) !== digest;
			})
		)
			throw new Error(
				"The vendored install is incomplete. Restore it from Git or run trume upgrade.",
			);
	}

	const fillingLink =
		install === "link" && previous === "link" && operation === "init";
	const currentSkillFolders = new Set(
		[...skillIds].map((id) => skillName(id, "link")),
	);
	const isRetiredSkill = (path: string) =>
		isProjectSkillPath(path) &&
		!currentSkillFolders.has(path.split("/")[2] ?? "");
	const shouldRetireLinkPath = (path: string) =>
		operation === "refresh" ? isRetiredSkill(path) : !files.has(path);
	const linkInventory: Inventory = Object.fromEntries(
		Object.entries(linkFilesOnDisk ?? {}).filter(
			([path]) => belongsTo(path, clis) && !shouldRetireLinkPath(path),
		),
	);
	const installed: Inventory = {};
	const knownFiles = { ...vendorFilesOnDisk, ...linkFilesOnDisk };
	const skillClashes = new Set<string>();
	for (const [path, bytes] of files) {
		if (!isProjectSkillPath(path) || !path.endsWith("/SKILL.md")) continue;
		const folder = dirname(path).replaceAll("\\", "/");
		const current = readAsset(root, path);
		if (
			current &&
			!current.equals(bytes) &&
			!Object.hasOwn(knownFiles, path) &&
			!readAsset(root, `${folder}/${versionMarker}`)
		)
			skillClashes.add(folder);
	}
	for (const [path, bytes] of files) {
		const current = readAsset(root, path);
		if (cloneFiles && !Object.hasOwn(cloneFiles, path)) continue;
		const digest = installDigest(bytes);
		if (isProjectSkillPath(path)) {
			const folder = path.split("/", 3).join("/");
			const trackedFolder = Object.hasOwn(
				knownFiles,
				`${folder}/${versionMarker}`,
			);
			if (
				skillClashes.has(folder) ||
				(current &&
					!current.equals(bytes) &&
					trackedFolder &&
					!Object.hasOwn(knownFiles, path))
			) {
				if (current) plan.keep.push(path);
				continue;
			}
		}
		if (current?.equals(bytes)) {
			installed[path] = digest;
			if (install === "link") linkInventory[path] = digest;
			plan.keep.push(path);
			continue;
		}
		if ((cloneFiles || fillingLink) && current) {
			plan.keep.push(path);
			continue;
		}
		if (
			current &&
			path.startsWith(`${vendorDir}/`) &&
			!Object.hasOwn(vendorFilesOnDisk ?? {}, path)
		)
			throw new Error(`Cannot install trume over the existing file ${path}.`);
		plan.write.set(path, bytes);
		installed[path] = digest;
		if (install === "link") linkInventory[path] = digest;
	}

	const remove = (path: string, digest: string) => {
		const contents = readAsset(root, path, droppedPath(path));
		if (contents && installDigest(contents) === digest)
			plan.remove.set(path, digest);
		else if (contents) plan.keep.push(path);
	};
	for (const [path, digest] of Object.entries(vendorFilesOnDisk ?? {})) {
		if (files.has(path)) continue;
		if (droppedPath(path) || (!cloneFiles && activeAsset(path)))
			remove(path, digest);
	}
	for (const [path, bytes] of skillCopies(root, dropped, false)) {
		if (Object.hasOwn(vendorFilesOnDisk ?? {}, path) || belongsTo(path, clis))
			continue;
		const known = linkFilesOnDisk?.[path];
		const current = !known && readAsset(root, path, true);
		const currentDigest = current ? installDigest(current) : undefined;
		const legacy = legacySkillDigests[path.split("/").slice(2).join("/")];
		remove(
			path,
			known ??
				(currentDigest && legacy === currentDigest
					? legacy
					: installDigest(bytes)),
		);
	}
	for (const [path, digest] of Object.entries(linkFilesOnDisk ?? {})) {
		if (
			(droppedPath(path) ||
				(belongsTo(path, clis) && shouldRetireLinkPath(path))) &&
			!plan.remove.has(path)
		)
			remove(path, digest);
	}
	const retireInventory = retiringVendor
		? vendorManifest
		: install === "vendor" && linkFilesOnDisk
			? linkSkillInventory
			: undefined;
	const retired = retireInventory && readAsset(root, retireInventory);
	if (retireInventory && retired)
		plan.remove.set(retireInventory, installDigest(retired));

	const record = (path: string, inventory: Inventory) => {
		const bytes = Buffer.from(`${JSON.stringify(inventory, null, 2)}\n`);
		if (readAsset(root, path)?.equals(bytes)) plan.keep.push(path);
		else plan.write.set(path, bytes);
	};
	if (
		install === "link" &&
		(Object.keys(linkInventory).length || linkFilesOnDisk)
	)
		record(linkSkillInventory, linkInventory);
	if (install === "vendor" && !cloneFiles) {
		record(vendorManifest, installed);
	}
	return plan;
}

export function removeInstallFiles(
	root: string,
	files: ReadonlyMap<string, string>,
): string[] {
	const removed: string[] = [];
	for (const [path, digest] of files) {
		const contents = readAsset(root, path);
		if (!contents || installDigest(contents) !== digest) continue;
		const target = localProjectFile(root, path);
		rmSync(target, { force: true });
		removed.push(path);
		let parent = dirname(target);
		while (isInstallAsset(relative(root, parent).replaceAll("\\", "/"))) {
			try {
				rmdirSync(parent);
			} catch (error) {
				if (
					!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(
						(error as NodeJS.ErrnoException).code ?? "",
					)
				)
					throw error;
				break;
			}
			parent = dirname(parent);
		}
	}
	return removed;
}

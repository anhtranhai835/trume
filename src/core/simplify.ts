import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { localProjectFile } from "./install-assets.ts";
import { writeAtomic } from "./state.ts";

type SavedFile = {
	path: string;
	bytes: string;
	mode: number;
};

function backupPath(root: string, id: string): string {
	return localProjectFile(root, `.trume/simplify-${id}.json`);
}

function productPath(root: string, path: string): string {
	if (
		/[\\:]/.test(path) ||
		path.split("/").some((part) => !part || part === "." || part === "..")
	)
		throw new Error(`Invalid task file path: ${path}`);
	return localProjectFile(root, path);
}

// Save the green CODE version, including files that Git has never tracked.
export function saveSimplification(
	root: string,
	paths: readonly string[],
): string {
	const files: SavedFile[] = paths.map((path) => {
		const file = productPath(root, path);
		return {
			path,
			bytes: readFileSync(file).toString("base64"),
			mode: lstatSync(file).mode & 0o777,
		};
	});
	const id = randomUUID();
	writeAtomic(backupPath(root, id), JSON.stringify(files));
	return id;
}

export function revertSimplification(
	root: string,
	id: string,
	paths: readonly string[],
): void {
	const files = JSON.parse(
		readFileSync(backupPath(root, id), "utf8"),
	) as SavedFile[];
	if (
		files.length !== paths.length ||
		files.some(({ path }, index) => path !== paths[index])
	)
		throw new Error("The simplification backup does not match the task.");
	for (const { path, bytes, mode } of files) {
		const target = productPath(root, path);
		const stat = lstatSync(target, { throwIfNoEntry: false });
		const saved = Buffer.from(bytes, "base64");
		if (!stat || !readFileSync(target).equals(saved)) {
			// SIMPLIFY may have removed the folder along with the file.
			mkdirSync(dirname(target), { recursive: true });
			writeAtomic(target, saved);
		}
		if ((lstatSync(target).mode & 0o777) !== mode) chmodSync(target, mode);
	}
}

export function removeSimplification(root: string, id: string): void {
	rmSync(join(root, ".trume", `simplify-${id}.json`), { force: true });
}

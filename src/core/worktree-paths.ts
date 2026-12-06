import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Never follow a task directory that was replaced with a symlink or junction.
export function workspaceDirectory(root: string, target: string): boolean {
	// A trailing slash ("api/") would skip the check of "api" itself, and lstat
	// of "file/" throws ENOTDIR on POSIX.
	const path = resolve(target);
	const parent = dirname(path);
	if (path !== root && (path === parent || !workspaceDirectory(root, parent)))
		return false;
	const entry = lstatSync(path, { throwIfNoEntry: false });
	return !entry || entry.isDirectory();
}

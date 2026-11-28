import {
	appendFileSync,
	lstatSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const feedbackFile = "trume/FEEDBACK.md";

export function ensureFeedbackFile(root: string): void {
	const path = join(root, feedbackFile);
	if (!lstatSync(dirname(path)).isDirectory()) {
		throw new Error("The trume folder must be a directory inside the project.");
	}
	try {
		writeFileSync(path, "# trume feedback\n\n", {
			encoding: "utf8",
			flag: "wx",
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

export function appendFeedback(root: string, text: string): string {
	const message = text.trim().replace(/\s+/g, " ");
	if (!message) throw new Error('Usage: trume feedback "<text>"');
	ensureFeedbackFile(root);
	const path = join(root, feedbackFile);
	if (!lstatSync(path).isFile()) {
		throw new Error(`${feedbackFile} must be a regular file.`);
	}
	const current = readFileSync(path, "utf8");
	const separator = current && !current.endsWith("\n") ? "\n" : "";
	appendFileSync(path, `${separator}- ${message}\n`, "utf8");
	return `trume: appended feedback to ${feedbackFile}.`;
}

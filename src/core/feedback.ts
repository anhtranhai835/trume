import {
	appendFileSync,
	lstatSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { runtimeEscalation, stageDirectory } from "./layout.ts";
import { relativePackagePath } from "./project.ts";
import { ensureRuntimeDir } from "./raw-log.ts";
import { skillIds } from "./skill-names.ts";
import { skillOwner } from "./skill-signals.ts";
import { readState, stateFilePath } from "./state.ts";

export const feedbackFile = "trume/FEEDBACK.md";
const lessonFile = ".trume/skill-lessons.md";

// A lesson about one trume skill, read by the session that improves the skill.
export type SkillLesson = {
	ts: string;
	skill: string;
	feature?: string;
	cue: string;
	lesson: string;
	evidence: string;
};

// Lazy fields keep a `|` inside the evidence, such as a shell pipe. Each field
// must start with a character other than a space or `|`, so none is empty.
const lessonInput =
	/^skill:\s*(\S+)\s*\|\s*cue:\s*([^\s|].*?)\s*\|\s*lesson:\s*([^\s|].*?)\s*\|\s*evidence:\s*([^\s|].*)$/i;
const lessonLine =
	/^- (\S+Z) skill:(\S+)(?: feature:(\S+))? \| cue: (.+?) \| lesson: (.+?) \| evidence: (.+)$/;
const implementation = `${stageDirectory("implement")}/`;
const evidenceHelp =
	"Evidence must start with an existing project-relative path to a review report under .trume/reviews/ or the feature's implementation folder, a task or runtime escalation file, or .trume/last-test.log.";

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

function openFeature(root: string): string | undefined {
	try {
		const feature = readState(stateFilePath(root)).feature;
		// A closed feature has no work left to attach a lesson to.
		return feature?.phase === "closed" ? undefined : feature?.id;
	} catch {
		// A broken state file must not stop the user from leaving feedback.
		return undefined;
	}
}

function hasLessonEvidence(root: string, evidence: string): boolean {
	// The path can contain spaces, and a note can follow its extension.
	for (const end of evidence.matchAll(/\.(?:md|log)(?= |$)/g)) {
		const pathEnd = (end.index ?? 0) + end[0].length;
		const path = relativePackagePath(evidence.slice(0, pathEnd));
		if (!path) continue;
		const taskRecord =
			path.startsWith(implementation) &&
			/^[^/]+\/[\w.-]+-(?:escalation|review(?:-\d+)?)\.md$/.test(
				path.slice(implementation.length),
			);
		if (
			path !== runtimeEscalation &&
			path !== ".trume/last-test.log" &&
			!/^\.trume\/reviews\/.+\.md$/.test(path) &&
			!taskRecord
		)
			continue;
		try {
			const file = join(realpathSync(root), path);
			if (lstatSync(file).isFile() && realpathSync(file) === file) return true;
		} catch {
			// A missing or unreadable file cannot serve as evidence.
		}
	}
	return false;
}

function lessonEntry(root: string, message: string): string {
	const match = lessonInput.exec(message);
	const skill = match?.[1]?.toLowerCase();
	const evidence = match?.[4];
	if (!match || !skill || !evidence)
		throw new Error(
			`A skill lesson needs every field: trume feedback "skill:<skill> | cue: <...> | lesson: <...> | evidence: <...>". ${evidenceHelp}`,
		);
	if (!skillIds.has(skill))
		throw new Error(
			`Unknown skill "${skill}". Use one of: ${[...skillIds].join(", ")}.`,
		);
	if (!hasLessonEvidence(root, evidence)) throw new Error(evidenceHelp);
	const feature = openFeature(root);
	return `${new Date().toISOString()} skill:${skill}${feature ? ` feature:${feature}` : ""} | cue: ${match[2]} | lesson: ${match[3]} | evidence: ${evidence}`;
}

// The log with the lines another checkout added; the file is append-only.
export function withFeedback(current: string, other: string): string {
	const known = new Set(current.split(/\r?\n/));
	const added = other.split(/\r?\n/).filter((line) => line && !known.has(line));
	if (!added.length) return current;
	const separator = current && !current.endsWith("\n") ? "\n" : "";
	return `${current}${separator}${added.join("\n")}\n`;
}

export function appendFeedback(root: string, text: string): string {
	const message = text.trim().replace(/\s+/g, " ");
	if (!message) throw new Error('Usage: trume feedback "<text>"');
	const isLesson = /^skill:/i.test(message);
	const entry = isLesson ? lessonEntry(root, message) : message;
	const file = isLesson ? lessonFile : feedbackFile;
	const targetRoot = isLesson ? skillOwner(root) : root;
	if (isLesson) ensureRuntimeDir(targetRoot);
	else ensureFeedbackFile(root);
	const path = join(targetRoot, file);
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) {
		throw new Error(`${file} must be a regular file.`);
	}
	const current = stat ? readFileSync(path, "utf8") : "";
	const separator = current && !current.endsWith("\n") ? "\n" : "";
	appendFileSync(path, `${separator}- ${entry}\n`, "utf8");
	return `trume: appended feedback to ${file}.`;
}

function readLessonFile(path: string): string {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
	return text;
}

export function readSkillLessons(root: string): SkillLesson[] {
	const owner = skillOwner(root);
	// Existing lessons in the shared feedback log still count.
	const text = `${readLessonFile(join(owner, feedbackFile))}\n${readLessonFile(join(owner, lessonFile))}`;
	return text.split(/\r?\n/).flatMap((line) => {
		const match = lessonLine.exec(line);
		if (!match) return [];
		const [, ts, skill, feature, cue, lesson, evidence] = match;
		// A hand-edited line can name a skill that has no overlay asset.
		if (!ts || !skill || !skillIds.has(skill) || !cue || !lesson || !evidence)
			return [];
		return [{ ts, skill, ...(feature && { feature }), cue, lesson, evidence }];
	});
}

// Lessons repeat when two features hit the same problem since the skill's
// overlay was last applied; lessons recorded outside a feature never count.
export function skillLessonReport(
	lessons: SkillLesson[],
	appliedAt: (skill: string) => string | undefined,
): string[] {
	const counts = new Map<string, { total: number; features: Set<string> }>();
	for (const { ts, skill, feature } of lessons) {
		if (!feature) continue;
		const since = appliedAt(skill);
		if (since && ts < since) continue;
		const count = counts.get(skill) ?? { total: 0, features: new Set() };
		count.total++;
		count.features.add(feature);
		counts.set(skill, count);
	}
	return [...counts.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.flatMap(([skill, { total, features }]) =>
			features.size >= 2
				? [
						`Skill ${skill} should be reviewed (${total} lessons across ${features.size} features).`,
					]
				: [],
		);
}

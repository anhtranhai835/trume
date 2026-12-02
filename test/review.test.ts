import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resume } from "../src/core/commands.ts";
import type { HookEvent } from "../src/core/event.ts";
import {
	handleSubagentStart,
	handleSubagentStop,
	handleSubagentToolFailure,
	parseReviewVerdict,
	reviewedDocument,
} from "../src/core/review.ts";
import {
	readState,
	stateFilePath,
	updateState,
	writeAtomic,
} from "../src/core/state.ts";
import { hashFile } from "../src/core/task.ts";

describe("parseReviewVerdict", () => {
	test("parses unambiguous VERDICT lines and frontmatter", () => {
		expect(parseReviewVerdict("## Summary\nOK\n\nVERDICT: pass\n")).toBe(
			"pass",
		);
		expect(parseReviewVerdict("verdict: fail")).toBe("fail");
		expect(parseReviewVerdict("- **VERDICT**: `pass`")).toBe("pass");
		expect(parseReviewVerdict("**VERDICT: pass**")).toBe("pass");
		expect(parseReviewVerdict("`VERDICT: fail`")).toBe("fail");
		expect(parseReviewVerdict("- VERDICT: fail.")).toBe("fail");
		expect(parseReviewVerdict("**VERDICT:** pass")).toBe("pass");
		expect(parseReviewVerdict("## VERDICT: fail")).toBe("fail");
		expect(parseReviewVerdict("> VERDICT: pass")).toBe("pass");
		expect(parseReviewVerdict("No VERDICT: pass here")).toBeNull();
		expect(parseReviewVerdict("---\nverdict: pass\n---\nOK")).toBe("pass");
		expect(parseReviewVerdict("Looks good without verdict line")).toBeNull();
		expect(parseReviewVerdict("VERDICT: pass\nVERDICT: fail")).toBeNull();
		expect(parseReviewVerdict(undefined)).toBeNull();
	});

	test("ignores quoted earlier verdicts and fenced examples", () => {
		expect(
			parseReviewVerdict("Last round:\n> VERDICT: fail\n\nVERDICT: pass"),
		).toBe("pass");
		expect(
			parseReviewVerdict("Format:\n```\nVERDICT: fail\n```\nVERDICT: pass"),
		).toBe("pass");
	});
});

describe("reviewedDocument", () => {
	test("reads the path through Markdown decoration", () => {
		const path = "trume/03-specs/F001-login.md";
		for (const line of [
			`Reviewed: ${path}`,
			`**Reviewed:** \`${path}\``,
			`- Reviewed: ${path}`,
			`> Reviewed: "${path}"`,
		])
			expect(reviewedDocument(`${line}\nVERDICT: pass`)).toBe(path);
		expect(reviewedDocument("```\nReviewed: x.md\n```")).toBeUndefined();
	});
});

describe("handleSubagentStop", () => {
	let root: string;
	let statePath: string;
	let lockedTestPath: string;
	let lockedHash: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "trume-review-"));
		mkdirSync(join(root, "trume"), { recursive: true });
		mkdirSync(join(root, ".trume"), { recursive: true });
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(
			join(root, "trume", "project.yaml"),
			[
				"schemaVersion: 1",
				"commands:",
				"  test: bun test",
				"models:",
				"  claude:",
				"    strong: sonnet",
				"    small: haiku",
				"    debugger: opus",
				"  codex:",
				"    strong: gpt-6.2-sol",
				"    small: gpt-6-luna",
				"    debugger: gpt-6.2-sol",
			].join("\n"),
		);
		lockedTestPath = join(root, "test", "mul.test.ts");
		writeFileSync(lockedTestPath, "// REQ-1\n");
		lockedHash = hashFile(lockedTestPath);
		statePath = stateFilePath(root);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function seedTask(phase: "code" | "review", reviewAttempts = 0) {
		writeAtomic(
			statePath,
			`${JSON.stringify({
				attempts: {},
				task: {
					id: "T01",
					phase,
					reqs: ["REQ-1"],
					baseTestSnapshots: {},
					lockedTests: { "test/mul.test.ts": lockedHash },
					reviewStatus: "pending",
					reviewAttempts,
				},
			})}\n`,
		);
	}

	function subagentStopEvent(
		overrides: Partial<Extract<HookEvent, { kind: "subagent-stop" }>>,
	): Extract<HookEvent, { kind: "subagent-stop" }> {
		return {
			cli: "claude",
			sessionId: "sess-1",
			cwd: root,
			kind: "subagent-stop",
			agentId: "agent-1",
			agentType: "reviewer",
			stopHookActive: false,
			...overrides,
		};
	}

	function writeClaudeTranscript(name: string, models: string[]): string {
		const path = join(root, `${name}.jsonl`);
		writeFileSync(
			path,
			models
				.map((model) =>
					JSON.stringify({
						type: "assistant",
						message: { role: "assistant", model, content: [] },
					}),
				)
				.join("\n"),
		);
		return path;
	}

	test.each(["code", "review", undefined] as const)(
		"saves Claude debugger advice without changing task state (phase: %s)",
		(phase) => {
			if (phase) seedTask(phase);
			const before = readState(statePath);
			const agentType = "debugger";
			const diagnosticEvent = subagentStopEvent({ agentType });
			const advice = join(root, ".trume", "advice.md");
			writeFileSync(advice, "old advice\n");
			expect(
				handleSubagentStart(
					{ ...diagnosticEvent, kind: "subagent-start" },
					root,
				),
			).toEqual({ type: "allow" });
			expect(readState(statePath)).toEqual(before);
			handleSubagentToolFailure(
				{
					cli: "claude",
					kind: "tool-post",
					sessionId: diagnosticEvent.sessionId,
					cwd: root,
					tool: {
						name: "Agent",
						kind: "other",
						input: { subagent_type: agentType },
						writes: [],
					},
					result: { ok: false, error: "debugger unavailable" },
				},
				root,
			);
			expect(readState(statePath)).toEqual(before);
			expect(
				handleSubagentStop(
					{
						...diagnosticEvent,
						agentTranscriptPath: writeClaudeTranscript("debugger", [
							"claude-opus-4-6",
						]),
						lastMessage: "## Advice\nCheck the input.",
					},
					root,
				),
			).toEqual({ type: "allow" });
			const document = readFileSync(advice, "utf8");
			expect(document).toStartWith("---\ntemplate: advice\n");
			expect(document).toMatch(/^date: \d{4}-\d{2}-\d{2}$/m);
			expect(document).toContain("model: claude-opus-4-6\n");
			expect(document).toContain("agent: debugger\n");
			expect(document.includes("task: T01\n")).toBe(phase !== undefined);
			expect(document).toEndWith(
				"---\n\n# Debugger diagnosis\n\n## Advice\nCheck the input.\n",
			);
			expect(readState(statePath)).toEqual(before);
			expect(existsSync(statePath)).toBe(phase !== undefined);
			const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
			expect(JSON.parse(audit)).toMatchObject({
				action: "advice",
				taskId: phase ? "T01" : "-",
			});
		},
	);

	test.each([false, true])(
		"allows a wrong-model Codex debugger and audits it without saving advice (task: %s)",
		(hasTask) => {
			if (hasTask) seedTask("review");
			const before = readState(statePath);
			expect(
				handleSubagentStop(
					subagentStopEvent({
						cli: "codex",
						agentType: "debugger",
						model: "gpt-6-luna",
						lastMessage: "## Advice\nSkip it.",
					}),
					root,
				),
			).toEqual({ type: "allow" });
			expect(existsSync(join(root, ".trume", "advice.md"))).toBe(false);
			expect(readState(statePath)).toEqual(before);
			const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
			expect(JSON.parse(audit)).toMatchObject({
				action: "model-mismatch",
				taskId: hasTask ? "T01" : "-",
			});
		},
	);

	test("ignores an empty debugger response", () => {
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "codex",
					agentType: "debugger",
					model: "gpt-6.2-sol",
					lastMessage: "  \n  ",
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(existsSync(join(root, ".trume", "advice.md"))).toBe(false);
		expect(existsSync(join(root, ".trume", "audit.jsonl"))).toBe(false);
	});

	test("records codeVerifiedBy for implementer only when actual model matches small tier", () => {
		seedTask("code");

		// Codex implementer with wrong model -> fail-closed
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "codex",
					agentType: "implementer",
					model: "gpt-6.2-sol",
				}),
				root,
			),
		).toEqual({ type: "allow" });
		let task = readState(statePath).task;
		expect(task?.codeVerifiedBy).toBeUndefined();
		expect(task?.implementerRejectedReason).toContain("gpt-6-luna");

		// Codex implementer with matching small model -> records codeVerifiedBy
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "codex",
					agentType: "implementer",
					model: "gpt-6-luna",
				}),
				root,
			),
		).toEqual({ type: "allow" });
		task = readState(statePath).task;
		expect(task?.codeVerifiedBy).toMatchObject({
			agentType: "implementer",
			model: "gpt-6-luna",
		});
		expect(task?.implementerRejectedReason).toBeUndefined();

		// Claude implementer missing transcript or wrong model -> fail-closed
		seedTask("code");
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "implementer",
					agentTranscriptPath: writeClaudeTranscript("bad-impl", [
						"claude-sonnet-5-5",
					]),
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.codeVerifiedBy).toBeUndefined();
		expect(readState(statePath).task?.implementerRejectedReason).toContain(
			"haiku",
		);

		// Claude implementer valid haiku transcript -> records codeVerifiedBy
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "implementer",
					agentTranscriptPath: writeClaudeTranscript("ok-impl", [
						"claude-haiku-5-5",
					]),
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.codeVerifiedBy).toMatchObject({
			agentType: "implementer",
			model: "claude-haiku-5-5",
		});
	});

	test("ignores unrelated subagent types and rejects wrong-model reviewer fail-closed", () => {
		seedTask("review");

		// Unrelated subagent
		handleSubagentStop(
			subagentStopEvent({
				cli: "claude",
				agentType: "Explore",
				lastMessage: "VERDICT: pass",
			}),
			root,
		);
		expect(readState(statePath).task?.phase).toBe("review");

		// Claude reviewer running haiku instead of sonnet -> fail-closed
		handleSubagentStop(
			subagentStopEvent({
				cli: "claude",
				agentType: "reviewer",
				agentTranscriptPath: writeClaudeTranscript("bad-rev", [
					"claude-haiku-5-5",
				]),
				lastMessage: "VERDICT: pass",
			}),
			root,
		);
		expect(readState(statePath).task?.phase).toBe("review");
		expect(readState(statePath).task?.reviewRejectedReason).toContain("sonnet");
		expect(
			existsSync(join(root, ".trume", "reviews", "T01", "review-1.md")),
		).toBe(false);

		// Codex reviewer running gpt-6-luna instead of gpt-6.2-sol -> fail-closed
		handleSubagentStop(
			subagentStopEvent({
				cli: "codex",
				agentType: "reviewer",
				model: "gpt-6-luna",
				lastMessage: "VERDICT: pass",
			}),
			root,
		);
		expect(readState(statePath).task?.phase).toBe("review");
		expect(readState(statePath).task?.reviewRejectedReason).toContain(
			"gpt-6.2-sol",
		);
	});

	test("prompts reviewer once when verdict is missing, and fails closed on stopHookActive", () => {
		seedTask("review");
		const revTranscript = writeClaudeTranscript("rev-noverdict", [
			"claude-sonnet-5-5",
		]);
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "reviewer",
					agentTranscriptPath: revTranscript,
					lastMessage: "Looks fine.",
					stopHookActive: false,
				}),
				root,
			),
		).toMatchObject({ type: "continue" });
		expect(readState(statePath).task?.phase).toBe("review");

		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "reviewer",
					agentTranscriptPath: revTranscript,
					lastMessage: "Still no verdict.",
					stopHookActive: true,
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.phase).toBe("review");
		expect(readState(statePath).task?.reviewRejectedReason).toContain(
			"VERDICT",
		);
	});

	test("ignores a verdict from a reviewer run other than the one the task waits for", () => {
		seedTask("review");
		handleSubagentStart(
			{
				cli: "claude",
				sessionId: "sess-1",
				cwd: root,
				kind: "subagent-start",
				agentId: "agent-current",
				agentType: "reviewer",
			},
			root,
		);
		const late = subagentStopEvent({
			agentId: "agent-late",
			agentTranscriptPath: writeClaudeTranscript("rev-late", [
				"claude-sonnet-5-5",
			]),
			lastMessage: "## Summary\nGood.\n\nReviewed: task T01\nVERDICT: pass",
		});
		handleSubagentStop(late, root);
		expect(readState(statePath).task?.phase).toBe("review");
		handleSubagentStop({ ...late, agentId: "agent-current" }, root);
		expect(readState(statePath).task?.phase).toBe("done");
	});

	test("writes review-1.md and marks task done+approved on valid pass, and rejects tampered locked tests", () => {
		seedTask("review");
		const revTranscript = writeClaudeTranscript("rev-pass", [
			"claude-sonnet-5-5",
		]);

		// Tampered locked test blocks pass
		writeFileSync(lockedTestPath, "// tampered\n");
		handleSubagentStop(
			subagentStopEvent({
				cli: "claude",
				agentType: "reviewer",
				agentTranscriptPath: revTranscript,
				lastMessage: "## Summary\nGood.\n\nVERDICT: pass",
			}),
			root,
		);
		expect(readState(statePath).task?.phase).toBe("review");
		expect(readState(statePath).task?.reviewRejectedReason).toContain("locked");

		// Restore locked test -> pass writes review-1.md and completes task
		writeFileSync(lockedTestPath, "// REQ-1\n");
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "reviewer",
					agentTranscriptPath: revTranscript,
					lastMessage: "## Summary\nClean.\n\nVERDICT: pass",
				}),
				root,
			),
		).toEqual({ type: "allow" });

		const state = readState(statePath);
		expect(state.task?.phase).toBe("done");
		expect(state.task?.reviewStatus).toBe("approved");
		expect(state.task?.reviewAttempts).toBe(1);
		expect(state.task?.lastReviewFile).toBe(".trume/reviews/T01/review-1.md");
		expect(state.task?.reviewRejectedReason).toBeUndefined();
		const reviewDoc = readFileSync(
			join(root, ".trume", "reviews", "T01", "review-1.md"),
			"utf8",
		);
		expect(reviewDoc).toContain("verdict: pass");
		expect(reviewDoc).toContain("VERDICT: pass");
	});

	test("bounces back to code on the first failed review and escalates on the second", () => {
		seedTask("review", 0);
		for (const attempt of [1]) {
			handleSubagentStop(
				subagentStopEvent({
					cli: "codex",
					agentType: "reviewer",
					model: "gpt-6.2-sol",
					lastMessage: `## Summary\nHardcoded.\n\nVERDICT: fail`,
				}),
				root,
			);
			const task = readState(statePath).task;
			expect(task?.phase).toBe("code");
			expect(task?.reviewStatus).toBe("failed");
			expect(task?.reviewAttempts).toBe(attempt);
			expect(task?.lastReviewFile).toBe(
				`.trume/reviews/T01/review-${attempt}.md`,
			);
			expect(task?.codeVerifiedBy).toBeUndefined();
			seedTask("review", attempt);
		}

		// The next failed review blocks the task.
		handleSubagentStop(
			subagentStopEvent({
				cli: "codex",
				agentType: "reviewer",
				model: "gpt-6.2-sol",
				lastMessage: "## Summary\nStill broken.\n\nVERDICT: fail",
			}),
			root,
		);
		const task = readState(statePath).task;
		expect(task?.phase).toBe("blocked");
		// Resuming after escalation.md is deleted goes back to CODE.
		expect(task?.blockedFrom).toBe("code");
		expect(task?.reviewStatus).toBe("failed");
		expect(task?.reviewAttempts).toBe(2);
		expect(
			existsSync(join(root, ".trume", "reviews", "T01", "review-2.md")),
		).toBe(true);
		const escalation = readFileSync(
			join(root, ".trume", "escalation.md"),
			"utf8",
		);
		expect(escalation).toContain("T01");
		expect(escalation).toContain("REVIEW");
	});

	test("records feature task reviews and escalation in the implementation stage", () => {
		const directory = "trume/06-implementation/F001-login";
		for (const attempt of [1, 2]) {
			seedTask("review", attempt - 1);
			updateState(statePath, (state) => {
				state.feature = {
					id: "F001",
					name: "Login",
					dir: directory,
					route: "feature",
					phase: "implement",
				};
				if (state.task) state.task.id = "F001-T01";
			});
			handleSubagentStop(
				subagentStopEvent({
					cli: "codex",
					model: "gpt-6.2-sol",
					lastMessage: "## Summary\nIncomplete.\n\nVERDICT: fail",
				}),
				root,
			);
			const file = `${directory}/T01-review${attempt === 1 ? "" : `-${attempt}`}.md`;
			expect(readState(statePath).task?.lastReviewFile).toBe(file);
			expect(readFileSync(join(root, file), "utf8")).toContain("VERDICT: fail");
		}
		const escalation = join(root, directory, "T01-escalation.md");
		expect(readFileSync(escalation, "utf8")).toContain("T01-review-2.md");
		expect(resume(root)).toContain("back at step code");
		expect(existsSync(escalation)).toBe(false);
	});

	test("tracks activeSubagent on SubagentStart, keeps it on verdict-missing continue, and clears on SubagentStop or Agent PostToolUseFailure", () => {
		seedTask("code");

		// Ignores unrelated subagent type
		expect(
			handleSubagentStart(
				{
					cli: "claude",
					sessionId: "sess-1",
					cwd: root,
					kind: "subagent-start",
					agentId: "agent-exp",
					agentType: "Explore",
				},
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.activeSubagent).toBeUndefined();

		// Records activeSubagent for implementer in code phase
		expect(
			handleSubagentStart(
				{
					cli: "claude",
					sessionId: "sess-1",
					cwd: root,
					kind: "subagent-start",
					agentId: "agent-impl",
					agentType: "implementer",
				},
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.activeSubagent).toMatchObject({
			agentId: "agent-impl",
			agentType: "implementer",
			role: "implementer",
			waited: false,
		});

		// Main-thread Agent PostToolUseFailure clears activeSubagent and records rejected reason
		handleSubagentToolFailure(
			{
				cli: "claude",
				sessionId: "sess-1",
				cwd: root,
				kind: "tool-post",
				tool: {
					name: "Agent",
					kind: "other",
					input: { subagent_type: "implementer", prompt: "fix" },
					writes: [],
				},
				result: { ok: false, error: "API error 404: model_not_found" },
			},
			root,
		);
		expect(readState(statePath).task?.activeSubagent).toBeUndefined();
		expect(readState(statePath).task?.implementerRejectedReason).toContain(
			"model_not_found",
		);

		// SubagentStart for reviewer in review phase, kept during verdict continue, cleared on final SubagentStop
		seedTask("review");
		handleSubagentStart(
			{
				cli: "claude",
				sessionId: "sess-1",
				cwd: root,
				kind: "subagent-start",
				agentId: "agent-rev",
				agentType: "reviewer",
			},
			root,
		);
		expect(readState(statePath).task?.activeSubagent).toMatchObject({
			agentId: "agent-rev",
			role: "reviewer",
			waited: false,
		});

		const revTranscript = writeClaudeTranscript("rev-active", [
			"claude-sonnet-5-5",
		]);
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentId: "agent-rev",
					agentType: "reviewer",
					agentTranscriptPath: revTranscript,
					lastMessage: "Missing verdict.",
					stopHookActive: false,
				}),
				root,
			),
		).toMatchObject({ type: "continue" });
		expect(readState(statePath).task?.activeSubagent).toMatchObject({
			agentId: "agent-rev",
			role: "reviewer",
		});

		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentId: "agent-rev",
					agentType: "reviewer",
					agentTranscriptPath: revTranscript,
					lastMessage: "All good.\n\nReviewed: task T01\nVERDICT: pass",
					stopHookActive: true,
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.phase).toBe("done");
		expect(readState(statePath).task?.activeSubagent).toBeUndefined();
	});
});

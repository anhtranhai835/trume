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
import { resume } from "../src/core/project-commands.ts";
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
import { hashFile } from "../src/core/test-lock.ts";
import type { HookEvent } from "../src/hooks/event.ts";
import { runCli } from "./fixtures/cli.ts";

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

	test("REQ-1 a quoted earlier verdict does not replace an unreadable own verdict", () => {
		for (const own of ["fail — 2 blockers", "fail (2 blockers)"])
			expect(
				parseReviewVerdict(`> VERDICT: pass\n\nVERDICT: ${own}`),
			).toBeNull();
	});
});

describe("reviewedDocument", () => {
	test("REQ-1 R6-01: a plain verdict cannot use a quoted document", () => {
		const path = "trume/03-specs/F001-login.md";
		const quote = `> Reviewed: ${path}\n> VERDICT: fail`;
		for (const [message, verdict, document] of [
			[quote, "fail", path],
			[`${quote}\nVERDICT: pass`, "pass", undefined],
		] as const) {
			expect(parseReviewVerdict(message)).toBe(verdict);
			expect(reviewedDocument(message)).toBe(document);
		}
	});

	test("HTML comments cannot supply a review verdict or subject", () => {
		const message =
			"Waiting for clarification.\n<!--\nReviewed: task T01\nVERDICT: pass\n-->";
		expect([parseReviewVerdict(message), reviewedDocument(message)]).toEqual([
			null,
			undefined,
		]);
	});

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

	test("prefers the reviewer's own line over a quoted earlier review", () => {
		expect(
			reviewedDocument(
				"Last round:\n> Reviewed: trume/a.md\n> VERDICT: fail\n\nReviewed: trume/b.md\nVERDICT: pass",
			),
		).toBe("trume/b.md");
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
					...(phase === "review" && {
						reviewFingerprint: null,
						reviewerRuns: { "agent-1": true },
					}),
				},
			})}\n`,
		);
	}

	function startAgent(
		agentType: "implementer" | "reviewer",
		agentId = "agent-1",
	) {
		handleSubagentStart(
			{
				cli: "claude",
				sessionId: "sess-1",
				cwd: root,
				kind: "subagent-start",
				agentId,
				agentType,
			},
			root,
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

	test("ignores an untracked document verdict in a fresh project", () => {
		rmSync(join(root, ".trume"), { recursive: true });
		const decision = handleSubagentStop(
			subagentStopEvent({
				stopHookActive: true,
				lastMessage: "Reviewed: trume/03-specs/F001.md\nVERDICT: pass",
			}),
			root,
		);
		expect(decision).toEqual({ type: "allow" });
		expect(readState(statePath).documentReviews).toBeUndefined();
	});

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
			expect(readState(statePath)).toEqual(
				phase ? { ...before, debuggerRuns: { "agent-1": "T01" } } : before,
			);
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
			expect(
				handleSubagentStop(
					{
						...diagnosticEvent,
						lastMessage: "## Advice\nCheck the input.",
					},
					root,
				),
			).toEqual({ type: "allow" });
			const document = readFileSync(advice, "utf8");
			expect(document).toStartWith("---\ntemplate: advice\n");
			expect(document).toMatch(/^date: \d{4}-\d{2}-\d{2}$/m);
			expect(document).toContain("model: unknown\n");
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

	test("a late debugger result stays with its task and keeps the open task's advice", () => {
		seedTask("code");
		const debuggerEvent = subagentStopEvent({ agentType: "debugger" });
		handleSubagentStart({ ...debuggerEvent, kind: "subagent-start" }, root);
		updateState(statePath, (state) => {
			if (state.task) state.task = { ...state.task, id: "T02" };
		});
		const advice = join(root, ".trume", "advice.md");
		writeFileSync(advice, "T02 advice\n");
		handleSubagentStop(
			{ ...debuggerEvent, lastMessage: "## Advice\nFor T01." },
			root,
		);
		expect(readFileSync(advice, "utf8")).toBe("T02 advice\n");
		expect(readState(statePath).debuggerRuns).toBeUndefined();
		const audit = readFileSync(join(root, ".trume", "audit.jsonl"), "utf8");
		expect(JSON.parse(audit)).toMatchObject({
			action: "advice",
			taskId: "T01",
		});
	});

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

	test("records the model reported by the implementer hook", () => {
		seedTask("code");
		startAgent("implementer");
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
		const task = readState(statePath).task;
		expect(task?.codeVerifiedBy).toMatchObject({
			agentType: "implementer",
			model: "gpt-6-luna",
		});
		expect(task?.implementerRejectedReason).toBeUndefined();

		seedTask("code");
		startAgent("implementer");
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "implementer",
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.codeVerifiedBy).toMatchObject({
			agentType: "implementer",
			model: "unknown",
		});
	});

	test("ignores unrelated subagent types during review", () => {
		seedTask("review");
		handleSubagentStop(
			subagentStopEvent({
				cli: "claude",
				agentType: "Explore",
				lastMessage: "VERDICT: pass",
			}),
			root,
		);
		expect(readState(statePath).task?.phase).toBe("review");
	});

	test("prompts reviewer once when verdict is missing, and fails closed on stopHookActive", () => {
		seedTask("review");
		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "reviewer",
					lastMessage: "Reviewed: task T01\nLooks fine.",
					stopHookActive: false,
				}),
				root,
			),
		).toMatchObject({
			type: "continue",
			reason: expect.stringMatching(/Next:.*Reviewed: task T01.*VERDICT:/),
		});
		expect(readState(statePath).task?.phase).toBe("review");

		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentType: "reviewer",
					lastMessage: "Reviewed: task T01\nStill no verdict.",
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

	test("keeps a registered task reviewer on task review when the retry only adds a verdict", () => {
		seedTask("review");
		const stop = subagentStopEvent({
			lastMessage: "Reviewed: task T01\nLooks fine.",
		});
		expect(handleSubagentStop(stop, root).type).toBe("continue");
		handleSubagentStop(
			{ ...stop, stopHookActive: true, lastMessage: "VERDICT: pass" },
			root,
		);
		expect(readState(statePath).task?.phase).toBe("done");
	});

	test("a document reviewer retry cannot finish a task without naming it", () => {
		seedTask("review");
		const document = "trume/03-specs/F001-login.md";
		updateState(statePath, (state) => {
			state.documentReviewRuns = { "agent-1": { [document]: "a".repeat(64) } };
		});
		const stop = subagentStopEvent({
			lastMessage: `Reviewed: ${document}\nLooks fine.`,
		});
		expect(handleSubagentStop(stop, root).type).toBe("continue");
		expect(
			handleSubagentStop(
				subagentStopEvent({
					lastMessage: `Reviewed: ${document} (revision 2)\nVERDICT: pass`,
				}),
				root,
			).type,
		).toBe("continue");
		handleSubagentStop(
			{ ...stop, stopHookActive: true, lastMessage: "VERDICT: pass" },
			root,
		);
		expect(readState(statePath).task?.phase).toBe("review");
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
			lastMessage: "## Summary\nGood.\n\nReviewed: task T01\nVERDICT: pass",
		});
		handleSubagentStop(late, root);
		expect(readState(statePath).task?.phase).toBe("review");
		handleSubagentStop({ ...late, agentId: "agent-current" }, root);
		expect(readState(statePath).task?.phase).toBe("done");
	});

	test("ignores a verdict from a reviewer that did not start in this review", () => {
		seedTask("code");
		startAgent("reviewer");
		updateState(statePath, (state) => {
			if (state.task) {
				state.task.phase = "review";
				state.task.reviewFingerprint = null;
			}
		});
		for (const lastMessage of [
			"Good.\n\nVERDICT: pass",
			"Reviewed: task T01\nGood.\n\nVERDICT: pass",
		]) {
			handleSubagentStop(subagentStopEvent({ lastMessage }), root);
			expect(readState(statePath).task?.phase).toBe("review");
		}
		expect(existsSync(join(root, ".trume", "reviews", "T01"))).toBe(false);
	});

	test("ignores an implementer that started before the task entered CODE", () => {
		seedTask("code");
		updateState(statePath, (state) => {
			if (state.task) state.task.phase = "test";
		});
		startAgent("implementer");
		updateState(statePath, (state) => {
			if (state.task) state.task.phase = "code";
		});
		const stop = subagentStopEvent({ agentType: "implementer" });
		handleSubagentStop(stop, root);
		expect(readState(statePath).task?.codeVerifiedBy).toBeUndefined();
		startAgent("implementer", "agent-2");
		handleSubagentStop({ ...stop, agentId: "agent-2" }, root);
		expect(readState(statePath).task?.codeVerifiedBy).toMatchObject({
			agentId: "agent-2",
		});
	});

	test("writes review-1.md and marks task done+approved on valid pass, and rejects tampered locked tests", () => {
		seedTask("review");

		// Tampered locked test blocks pass
		writeFileSync(lockedTestPath, "// tampered\n");
		handleSubagentStop(
			subagentStopEvent({
				cli: "claude",
				agentType: "reviewer",
				lastMessage: "Reviewed: task T01\nGood.\n\nVERDICT: pass",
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
					lastMessage: "Reviewed: task T01\nClean.\n\nVERDICT: pass",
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

	test("reads the verdict from the SubagentHandback report, not the closing text", () => {
		seedTask("review");
		const transcript = join(root, "reviewer.jsonl");
		const entry = (content: unknown[]) =>
			JSON.stringify({
				type: "assistant",
				message: { role: "assistant", content },
			});
		writeFileSync(
			transcript,
			[
				entry([{ type: "text", text: "Reading the diff." }]),
				entry([
					{
						type: "tool_use",
						name: "SubagentHandback",
						input: { message: "Reviewed: task T01\nClean.\n\nVERDICT: pass" },
					},
				]),
				JSON.stringify({
					type: "user",
					message: {
						role: "user",
						content: [{ type: "tool_result", content: "Accepted." }],
					},
				}),
				entry([{ type: "text", text: "Report delivered." }]),
			].join("\n"),
		);
		expect(
			handleSubagentStop(
				subagentStopEvent({
					lastMessage: "Report delivered.",
					agentTranscriptPath: transcript,
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.phase).toBe("done");
		expect(
			readFileSync(
				join(root, ".trume", "reviews", "T01", "review-1.md"),
				"utf8",
			),
		).toContain("Clean.");
	});

	test("uses the latest reviewer turn after a handback requests a retry", () => {
		seedTask("review");
		const transcript = join(root, "reviewer-retry.jsonl");
		const handback = {
			type: "assistant",
			message: {
				role: "assistant",
				content: [
					{
						type: "tool_use",
						name: "SubagentHandback",
						input: { message: "Reviewed: task T01\nLooks fine." },
					},
				],
			},
		};
		const stop = subagentStopEvent({ agentTranscriptPath: transcript });
		writeFileSync(transcript, JSON.stringify(handback));
		expect(handleSubagentStop(stop, root).type).toBe("continue");
		const lastMessage = "Reviewed: task T01\nVERDICT: pass";
		writeFileSync(
			transcript,
			[
				handback,
				{
					type: "user",
					message: { role: "user", content: "The hook requested a verdict." },
				},
				{
					type: "assistant",
					message: { role: "assistant", content: lastMessage },
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n"),
		);
		handleSubagentStop({ ...stop, stopHookActive: true, lastMessage }, root);
		expect(readState(statePath).task?.phase).toBe("done");
	});

	test("skips handback lines that are blank or not transcript entries", () => {
		seedTask("review");
		const transcript = join(root, "reviewer-skip.jsonl");
		const handback = (input: unknown) =>
			JSON.stringify({
				type: "assistant",
				message: {
					role: "assistant",
					content: [{ type: "tool_use", name: "SubagentHandback", input }],
				},
			});
		writeFileSync(
			transcript,
			[
				handback({ message: "Reviewed: task T01\nClean.\n\nVERDICT: pass" }),
				handback({ message: "  " }),
				"SubagentHandback is not json",
			].join("\n"),
		);
		expect(
			handleSubagentStop(
				subagentStopEvent({
					lastMessage: "Report delivered.",
					agentTranscriptPath: transcript,
				}),
				root,
			),
		).toEqual({ type: "allow" });
		expect(readState(statePath).task?.phase).toBe("done");
	});

	test.each([
		["T01", true],
		["task `F001-T01` (Support tabs)", true],
		["the task F001-T01: Support tabs", true],
		["F002-T01", false],
		["task F001-T012", false],
	])("REQ-1 the subject %s names task F001-T01: %p", (subject, matches) => {
		seedTask("review", 0);
		updateState(statePath, (state) => {
			if (state.task) state.task.id = "F001-T01";
		});
		handleSubagentStop(
			subagentStopEvent({
				lastMessage: `Reviewed: ${subject}\n\nVERDICT: fail`,
			}),
			root,
		);
		expect(readState(statePath).task?.phase).toBe(matches ? "code" : "review");
	});

	test.each(["pass", "fail"])(
		"a stale %s review does not use a review attempt",
		(verdict) => {
			seedTask("review", 1);
			updateState(statePath, (state) => {
				if (state.task) state.task.reviewFingerprint = "0".repeat(64);
			});
			expect(
				handleSubagentStop(
					subagentStopEvent({
						lastMessage: `Reviewed: task T01\n\nVERDICT: ${verdict}`,
					}),
					root,
				),
			).toMatchObject({
				type: "continue",
				reason: expect.stringContaining("code changed"),
			});
			const task = readState(statePath).task;
			expect(task?.phase).toBe("code");
			expect(task?.reviewAttempts).toBe(1);
			expect(task?.reviewFingerprint).toBeUndefined();
		},
	);

	test("bounces back to code on the first failed review and escalates on the second", async () => {
		seedTask("review", 0);
		for (const attempt of [1]) {
			handleSubagentStop(
				subagentStopEvent({
					cli: "codex",
					agentType: "reviewer",
					model: "gpt-6.2-sol",
					lastMessage: "Reviewed: task T01\nHardcoded.\n\nVERDICT: fail",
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
			for (const cli of ["claude", "codex"]) {
				const invoke = (event: object) =>
					runCli(
						root,
						["hook", cli],
						JSON.stringify({
							cwd: root,
							session_id: cli,
							transcript_path: join(root, "transcript.jsonl"),
							...event,
						}),
					);
				const startup = await invoke({
					hook_event_name: "SessionStart",
					source: "startup",
				});
				expect(startup.stdout).toContain("The last review failed.");
				expect(startup.stdout).not.toContain("skill lesson");
				const prompt = {
					hook_event_name: "UserPromptSubmit",
					prompt: "Apply the review fixes.",
				};
				const retry = await invoke(prompt);
				expect(retry.stdout).toContain(
					"Reusable rule? Log a skill lesson citing the review report. Project-specific? Fix trume/glossary.md, trume/component-catalog.md or an ADR in this fix.",
				);
				expect(retry.stdout).toContain(".trume/reviews/T01/review-1.md");
				expect((await invoke(prompt)).stdout).toBe("");
			}
			seedTask("review", attempt);
		}

		// The next failed review blocks the task.
		handleSubagentStop(
			subagentStopEvent({
				cli: "codex",
				agentType: "reviewer",
				model: "gpt-6.2-sol",
				lastMessage: "Reviewed: task T01\nStill broken.\n\nVERDICT: fail",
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
		const { stdout } = await runCli(
			root,
			["hook", "claude"],
			JSON.stringify({
				cwd: root,
				session_id: "next",
				transcript_path: join(root, "transcript.jsonl"),
				hook_event_name: "SessionStart",
				source: "startup",
			}),
		);
		expect(stdout).toContain("read .trume/escalation.md");
	});

	test("keeps every review report after a resumed task passes", () => {
		const review = (verdict: "pass" | "fail") =>
			handleSubagentStop(
				subagentStopEvent({
					cli: "codex",
					model: "gpt-6.2-sol",
					lastMessage: `Reviewed: task T01
Checked.

VERDICT: ${verdict}`,
				}),
				root,
			);
		for (const attempt of [0, 1]) {
			seedTask("review", attempt);
			review("fail");
		}
		expect(readState(statePath).task?.phase).toBe("blocked");
		expect(resume(root)).toContain("back at step code");
		updateState(statePath, (state) => {
			if (state.task) {
				state.task.phase = "review";
				state.task.reviewerRuns = { "agent-1": true };
			}
		});
		review("pass");
		const reports = join(root, ".trume", "reviews", "T01");
		expect(readFileSync(join(reports, "review-1.md"), "utf8")).toContain(
			"VERDICT: fail",
		);
		expect(readFileSync(join(reports, "review-2.md"), "utf8")).toContain(
			"VERDICT: fail",
		);
		expect(readFileSync(join(reports, "review-3.md"), "utf8")).toContain(
			"VERDICT: pass",
		);
		expect(readState(statePath).task).toMatchObject({
			phase: "done",
			reviewAttempts: 1,
			lastReviewFile: ".trume/reviews/T01/review-3.md",
		});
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
					lastMessage: "Reviewed: task F001-T01\nIncomplete.\n\nVERDICT: fail",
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

		// Main-thread Agent PostToolUseFailure clears activeSubagent and records rejected reason.
		const failure: Extract<HookEvent, { kind: "tool-post" }> = {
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
		};
		handleSubagentToolFailure(failure, root);
		expect(readState(statePath).task?.activeSubagent).toBeUndefined();
		expect(readState(statePath).task?.implementerRejectedReason).toContain(
			"model_not_found",
		);

		// SubagentStart for reviewer in review phase, kept during verdict continue, cleared on final SubagentStop
		seedTask("review");
		const beforeLateFailure = readState(statePath);
		handleSubagentToolFailure(failure, root);
		expect(readState(statePath)).toEqual(beforeLateFailure);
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

		expect(
			handleSubagentStop(
				subagentStopEvent({
					cli: "claude",
					agentId: "agent-rev",
					agentType: "reviewer",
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

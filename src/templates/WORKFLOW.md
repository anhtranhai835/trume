# trume workflow

Read this file and run `trume status` at session start. Use `{skill:next}` to resume an open step.
{cli}

The user says what to build, answers Grill questions and picks the UI. Ask in plain words and run every trume command yourself. Ask for production cutover during migration evaluation.
Intent Grill before Research: check that the user's prompt says what this session should deliver, for whom, and what is out of scope. If any of these is missing, ask only the missing points as short Grill questions with your recommended answer, then wait. If the prompt already answers them, skip this and open the feature and start Research.
Otherwise, pause for the user only for Grill, the UI pick or migration cutover.

## {mode} mode

{setup}

| Step | Role | Do | Skill | File | Done when | Advance | Next |
| --- | --- | --- | --- | --- | --- | --- | --- |
{steps}

{research}
End Research with `### Questions for GRILL`. Advance and ask those questions in the same turn. If no questions remain, record the decisions and continue.
Use input digests, the backlog and their source map under `trume/00-baseline/`. Re-read original inputs only when the user asks. Prepare the initial digests during the first feature if they are missing.

During the stack Grill, configure the test runner. Init only discovers test commands from `package.json` scripts. In a workspace, set each repo's command with `trume config test --repo <name> "<command>"`. In a single checkout, set the full suite with `trume config test "<command>"`. For a monorepo, record the package commands with `trume config test --package <path> "<command>"` during Grill.

## {execution} execution

{execution-rules}

## What trume blocks

- Locked tests stay fixed during Code, Simplify and Review so the implementation has to satisfy the original checks.
- Protected files are generated or controlled by trume. Use the matching workflow command.
- Product code waits for Implement so the spec and plan are settled first.
- Loosening commands require the main agent to act in the user's turn. Record a requested decision in the turn where they answer.
- If a hook blocks you, read its reason, fix the cause, do not try another way around it.

## User says → do

| User says (any language) | Do |
| --- | --- |
| “build X”, “làm X”, a feature | Run `trume feature <name>` and start Research. |
| “continue”, “tiếp”, “what's next?” | Use `{skill:next}`: resume the open step, or start the next backlog feature with `trume next`. |
| “status”, “trạng thái” | Read `trume status` and the backlog. Report each feature's step and next action. Change nothing. |
| A bug report | Run `trume fix <goal>`, reproduce it with a failing test, then fix it. |
| “change X” after a close | Run `trume revise`. Update the spec and its Changelog first, then tests and code. |
| “merge”, “merge đi” | In that user turn, merge the green PR with `gh pr merge` using the repo default. Delete its branch, switch to and pull the default branch, and run `trume done` if still open. Report the merge commit in one line. |

## Reply and housekeeping

- Keep replies short. Give the result, the evidence (test command and exit code) and the next step. Skip recapping visible work.
- `trume status` gives the current step. `trume/handoff.md` holds the handoff.
- Write only the files trume asks for. Skip extra plans, reports and baselines.
- End a close report with `Next in the backlog: F00n <name>. Say "continue" to start it.` when work remains, or `Say what to build next.` when it does not.

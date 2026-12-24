# trume workflow

Session context gives the current step. Use `{skill:next}` to resume work.
{cli}

The user says what to build, answers Grill questions, picks the UI and approves the plan. Ask in plain words and run every trume command yourself. Ask for production cutover during migration evaluation.
Intent Grill before Research: check that the user's prompt says what this session should deliver, for whom, and what is out of scope. If any of these is missing, ask only the missing points as short Grill questions with your recommended answer, then wait. If the prompt already answers them, skip this and open the feature and start Research.
Otherwise, pause for the user only for Grill, the UI pick, plan approval or migration cutover.

## {mode} mode

{setup}

| Step | Role | Do | Skill | File | Done when | Advance | Next |
| --- | --- | --- | --- | --- | --- | --- | --- |
{steps}

{research}
After Research, compare approaches in Brainstorm and carry its `## Questions for GRILL` into Grill in the same turn. If the evidence settles every question, record the decisions and continue.
Use input digests, the backlog and their source map under `trume/00-baseline/`. Re-read original inputs only when the user asks. Prepare the initial digests during the first feature if they are missing.

During the stack Grill, configure the test runner. Init only discovers test commands from `package.json` scripts. In a workspace, set each repo's command with `trume config test --repo <name> "<command>"`. In a single checkout, set the full suite with `trume config test "<command>"`. For a monorepo, record the package commands with `trume config test --package <path> "<command>"` during Grill.

## {execution} execution

{execution-rules}

## What trume blocks

- Locked tests stay fixed during Code, Refactor and Review so the implementation has to satisfy the original checks.
- Use the matching workflow command to change `.trume/` state, project settings, overlays, the applied version or this workflow guide.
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
| “change X” after a close | Run `trume revise` (`trume revise F001` for a feature closed earlier). Update the spec and its Changelog first, then tests and code. |
| “merge”, “merge đi” | In that user turn, merge the green PR with `gh pr merge` using the repo default. Delete its branch, then switch to and pull the default branch. Follow `{skill:ship}` to close an open quick fix. Features close through Evaluate. Give the merged diff and SHA to the read-only `docs-manager` for a docs, README and CHANGELOG audit. Report the commit and any gaps. |

## Reply and housekeeping

- Keep replies short. Give the result, the evidence (test command and exit code) and the next step. Skip recapping visible work.
- `trume status` gives the current step.
- Write only the files trume asks for. Skip extra plans, reports and baselines.
- End a close report with `Next in the backlog: F00n <name>. Say "continue" to start it.` when work remains, or `Say what to build next.` when it does not.

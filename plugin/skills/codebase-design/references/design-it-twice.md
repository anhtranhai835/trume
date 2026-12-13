# Design it twice

When the user wants to explore alternative interfaces for a module, generate independent designs. Uses the codebase-design terms: **module**, **interface**, **seam**, **adapter**, **leverage**.

## 1. Frame the problem space

Before starting subagents, write the user an explanation of the problem space:

- the constraints any new interface must satisfy;
- the dependencies it relies on and their category (`deepening.md`);
- a rough code sketch that makes the constraints concrete, not a proposal.

Show it to the user, then go straight to step 2. The user reads while the subagents work.

## 2. Start subagents

In multi mode, use three fresh subagents in parallel when the host allows it. In single mode, sketch each design from a separate brief. Each must produce a materially different interface. Give each brief the file paths, coupling, dependency category, what sits behind the seam, the terms of `trume/glossary.md` and one design constraint:

- Agent 1: "Minimize the interface: 1-3 entry points at most. Maximize leverage per entry point."
- Agent 2: "Maximize flexibility: support many use cases and extension."
- Agent 3: "Optimize for the most common caller: make the default case trivial."
- Agent 4 (if it applies): "Design around ports and adapters for cross-seam dependencies."

Each subagent returns:

1. the interface: types, methods, parameters, plus invariants, ordering and error modes;
2. a usage example showing how callers use it;
3. what the implementation hides behind the seam;
4. the dependency strategy and adapters;
5. trade-offs: where leverage is high and where it is thin.

## 3. Present and compare

Present the designs one after another, then compare them in prose by **depth**, **locality** and **seam placement**. Give your own recommendation: which design is strongest and why. If parts of different designs combine well, propose a hybrid. Be opinionated: the user wants a strong read, not a menu. In a feature, the chosen interface goes into the spec's Interface Contracts and the Grill's Decisions.

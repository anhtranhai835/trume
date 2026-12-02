# Information hierarchy, completion criteria and splitting

## Information hierarchy

A document is built from two content types: **steps** (the ordered actions the agent performs) and **reference** (definitions, rules, facts consulted on demand). They mix freely: all steps (a recipe), all reference (a review's rules), or both. The core decision is where each piece sits on the **information hierarchy**, ranked by how immediately the agent needs it:

1. **In-file step**: the primary tier, what the agent does, in order.
2. **In-file reference**: consulted on demand. Often a flat peer-set (every rule of a review on one rung), which is fine.
3. **Disclosed reference**: pushed into a separate file, reached by a context pointer, loaded only when the pointer fires. It ranges from a sibling file in the same folder to fully external reference any document can point at.

Push too little down and the top bloats; push too much and you hide material the agent needs.

**Progressive disclosure** is the move down the ladder, out of the main file and behind a pointer, so the top stays legible. It protects the hierarchy more than it saves tokens. The cleanest test is branching: inline what every branch needs; push behind a pointer what only some branches reach. In-file reference that should be disclosed buries the steps and turns attending to them into a coin flip.

**Co-location** decides what sits beside a piece once its rung is chosen. Keep a concept's definition, rules and caveats under one heading, so reading one part brings its neighbours with it. The document should read like documentation written for the agent. (Distinct from duplication: that repeats one meaning in two places; scattering fragments one meaning across many.)

**Sprawl** is the failure mode: a document simply too long, even when every line is live and unique. Attention thins across the excess. The cure is the ladder: disclose reference behind pointers and split by branch or sequence so each path carries only what it needs.

## Steps and completion criteria

Every step ends on a **completion criterion**, the condition that tells the agent the work is done. Two properties make it a lever:

- **Clarity**: can the agent tell done from not done? A vague bound ("understanding reached") invites **premature completion**: ending the step early because the visible later steps pull attention. Defend in order: sharpen the bound first; only if it stays fuzzy and you observe the rush, hide the later steps by splitting the sequence. Hiding only works across a real context boundary (a hand-off or a subagent); an inline call leaves the later steps in context.
- **Demand**: how much it requires. "Every modified model accounted for" forces thorough work where "produce a change list" does not. Demand drives **legwork**, the digging latent in the wording, and binds flat reference too ("every rule applied").

The strongest criteria are both checkable and exhaustive.

## When to split

Splitting one document into two spends one of the two loads, so split only when the cut earns it:

- **By sequence**: split a run of steps where the later steps tempt the agent to rush the current one. Beware the reverse: merging sequences exposes each step to what follows and invites premature completion.
- **By invocation** (skills only): see `skill-mechanics.md`.

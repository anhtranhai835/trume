# Skill mechanics

What changes when the document is a skill: the description, the invocation choice and router skills. Everything else about writing it is in the writing-for-agents skill.

## Invocation

Two choices, trading the two loads:

- A **model-invoked** skill keeps a `description`, so the agent can fire it on its own and other skills can reach it. The user can still type its name. The description is the skill's top-level context pointer and stays loaded at all times: permanent context load in exchange for discovery. A model-invoked skill that is all reference is also a home for reference several skills share. Write a model-facing description carrying the trigger branches (the pointer rules apply in full).
- A **user-invoked** skill hides the description from the agent: only the human typing its name can start it, and no other skill can. Zero context load, but the human is the index that must remember it. Set `disable-model-invocation: true` where the CLI supports it; the description becomes a one-line human-facing summary.

Pick model invocation only when the agent must reach the skill on its own, or another skill must. If it only ever fires by hand, make it user-invoked.

Shared reference that two user-invoked skills both need can live in neither: with no descriptions, neither can fire the other. Put it in a plain file both point at.

## Splitting by invocation

Split off a model-invoked skill when a distinct leading word should trigger it on its own (a word you actually use in prompts), or another skill must reach it. The new always-loaded description costs context load, so that independent reach must be worth it.

## Router skills

When user-invoked skills multiply past what the human can remember, a **router skill** cures the cognitive load: one user-invoked skill that names the others and when to reach for each. It can only hint, never fire them.

## In trume

Keep skills named by hooks, the workflow or another skill available to the model. Put the phase or leading action in the description so the pointer is recognizable. Use the `trume:<id>` spelling in bundled text so link and vendor installs can render the local spelling. Let the host handle invocation and permissions.

---
name: predict
description: "trume's risk forecast before a big change: five separate lenses (design, abuse, cost, user, skeptic) read the proposal, then one verdict GO, CAUTION or STOP with the risks for the grill. Use before a major feature, refactor or architecture change; skip it for small or already-decided work."
---

# Predict (trume)

Read-only: forecast and report; never edit code, never decide for the user.

1. **Read** the proposal (the user's words, or the feature's `trume/01-research/<Fxxx-slug>.md` and `trume/02-grill/<Fxxx-slug>.md`) and the code it touches.
2. **Five lenses, one at a time.** Write each lens's notes before reading the next, so one view does not color another:
   - **Design:** does it fit the current structure, what new coupling or shared state it adds, what breaks when it grows.
   - **Abuse:** how a hostile or careless caller misuses it, which data it exposes, which permission check it relies on.
   - **Cost:** time per request, memory, queries per page, download size, money spent on outside services.
   - **User:** what the person sees when it works, when it is empty, when it fails, and whether it works by keyboard.
   - **Skeptic:** what happens if we do not build it, the smallest change that gets most of the value, the belief most likely false.
3. **Merge.** Note where four or five lenses agree. For each real disagreement, say which side costs more if ignored, and why.
4. **Verdict:**
   - `STOP` when one finding has no workable answer: data exposure or bypassed permission, a structure that would need a rewrite, a cost the user cannot accept, or a false belief the whole plan rests on.
   - `CAUTION` when every concern has a named mitigation.
   - `GO` otherwise.
5. **Report** in chat:

```markdown
## Verdict: CAUTION
### Agreed
- …
### Disagreements
| Topic | Views | Call |
### Risks
| Risk | Severity | Mitigation |
### Recommendations
1. …
```

Inside a feature, pass the unsettled product risks to `trume:grill` in `trume/02-grill/<Fxxx-slug>.md`. Resolve technical questions from the evidence and reversible defaults. The verdict is advisory.

# Leading words and pruning

## Leading words

A **leading word** is a compact concept already in the model's pretraining that the agent thinks with while running the document (_lesson_, _fog of war_, _tracer bullets_). Repeated as a token, never as a sentence, it builds a distributed definition and anchors a whole region of behaviour in few tokens. Coining your own works if you define it clearly, but a made-up word recruits no priors: reach for an existing word first.

It anchors twice. In the body (_execution_), the agent reaches for the same behaviour every time the word appears, and inside flat reference it focuses attention on a class of thing to look for. In a pointer (_invocation_), when the same word lives in your prompts, docs and code, the agent links that shared language to the material and reaches it more reliably.

Hunt for passages that collapse into one word:

- "fast, deterministic, low-overhead" → _tight_ (a _tight_ loop).
- "a loop you believe in" → _red_, turning a fuzzy gate into a binary state (the loop goes _red_ on the bug, or it does not).

**Negation** is the failure mode beside this lever: steering by prohibition drags the forbidden behaviour into context and makes it more available. State the target behaviour ("write one-line comments") so the banned one is never spoken. A prohibition earns its place only as a hard guardrail that cannot be phrased positively, and even then pair it with the positive target.

## Pruning

- Keep each meaning in a **single source of truth**, so changing a behaviour is a one-place edit. **Duplication** costs maintenance and tokens and inflates a meaning's prominence past its real rank.
- The **environment** is a source of truth too (`package.json` scripts, config files, directory layout, `--help` output). A document that restates it is a **cache**, earning its load only when the lookup is expensive. Cache what the agent cannot find by looking: the unwritten convention, the reason behind a choice, the gotcha no config confesses.
- Check every line for **relevance**: does it still bear on what the document does? Lines lose relevance as exposition, as a branch that should be disclosed, or by going stale. Without pruning, the default fate is **sediment**: stale layers that settle because adding feels safe and removing feels risky.
- Hunt **no-ops** sentence by sentence: an instruction the model already obeys by default pays load to say nothing. The test (does it change behaviour versus the default?) is settled by running the document, not by debate. Delete the whole failing sentence rather than trimming it. The test also grades leading words: one too weak to beat the default (_be thorough_) is a no-op; the fix is a stronger word (_relentless_).

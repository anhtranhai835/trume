# Build a repeatable check

Write down the entry point, environment, input, expected result and observed difference. Start with an existing test, a CLI invocation or a saved input that exercises the same path. A runnable check should expose the specific error, wrong result or timing change. Record its invocation and the evidence it produced with secrets removed.

Remove one input or setup dependency at a time and keep reductions that preserve the failure. For intermittent failures, repeat with the same seed, order or load and report the frequency. For a slowdown, measure the same workload on a working version and the regressed version under comparable conditions. Reuse the original scenario after the fix.

Use a saved log or sanitized trace when the failure only occurs elsewhere. State what you could verify and which access or evidence would make the result repeatable.

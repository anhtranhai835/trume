# Build a repeatable check

Write down the entry point, environment, input, expected result and observed difference. Start with a failing test at the agreed seam or an existing check, then try a CLI fixture, an HTTP or browser script, or replay of a sanitized trace. A minimal harness, seeded property loop, comparison with a working version or bisect can help when the symptom requires it. If a person must drive the UI, give them one repeatable sequence and capture only the output needed to run the loop again.

Use one repeatable command, run it in the permitted environment, and record its invocation and output with secrets removed. It should fail on the specific error, wrong result or timing change and pass when that symptom is gone. Narrow the scope and pin time, randomness, input and storage as needed to make it fast and deterministic.

Remove one input or setup dependency at a time and keep reductions that preserve the failure. For an intermittent failure, repeat the trigger or vary load and order to expose the timing window, then record the rate at a fixed seed and setup. For a slowdown, measure the same workload on the working and regressed versions under comparable conditions. Reuse the original scenario after the fix.

Use a saved log or sanitized trace when the failure only occurs elsewhere. State what you could verify and which access or evidence would make the result repeatable.

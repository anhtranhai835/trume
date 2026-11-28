# Where the tests attach

A test seam is a public place where the feature's behavior can be seen from outside: an exported function, an API route, a CLI command, a screen's rendered output.

- Reuse a seam the codebase already tests through before adding a new one.
- Attach as high as possible while the behavior is still visible there. Aim for a single seam per feature; add another only when one cannot see everything.
- For each seam you pick, write one line on what a test there will notice and what it will not.
- If a test at that seam would have to stub the project's own modules, it sits too low. Move up until only outside dependencies (network, clock, randomness, third-party services) need doubles.
- If no seam is clearly right, that is a product decision: ask it in Grill rather than guessing in the spec.

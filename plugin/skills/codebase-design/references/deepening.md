# Deepening

How to deepen a cluster of shallow modules safely, given its dependencies. Uses the codebase-design terms: **module**, **interface**, **seam**, **adapter**.

## Dependency categories

Classify the dependencies of a candidate. The category decides how the deepened module is tested across its seam.

1. **In-process.** Pure computation, in-memory state, no I/O. Always deepenable: merge the modules and test through the new interface directly. No adapter needed.
2. **Local-substitutable.** Dependencies with local test stand-ins (PGLite for Postgres, an in-memory filesystem). Deepenable if the stand-in exists; the suite runs with the stand-in. The seam is internal: no port at the module's external interface.
3. **Remote but owned (ports and adapters).** Your own services across a network (microservices, internal APIs). Define a **port** at the seam. The deep module owns the logic; the transport is injected as an adapter. Tests use an in-memory adapter, production an HTTP, gRPC or queue adapter. Recommend it like this: "Define a port at the seam, implement an HTTP adapter for production and an in-memory adapter for testing, so the logic sits in one deep module even though it is deployed across a network."
4. **True external (mock).** Third-party services you do not control (payments, messaging). The deepened module takes the external dependency as an injected port; tests provide a mock adapter.

## Seam discipline

- **One adapter means a hypothetical seam; two adapters make a real one.** Add a port only when at least two adapters are justified, usually production and test. A single-adapter seam is just indirection.
- **Internal vs external seams.** A deep module can keep internal seams for its own tests. Keep them out of the interface even when tests use them.

## Testing: replace, don't layer

- Identify cases the tests at the deepened interface make redundant. Plan their retirement in TEST while preserving existing files and required traceability. If tests are already locked, follow the reopening procedure in `trume:tdd`.
- Write new tests at the deepened module's interface: the interface is the test surface.
- Assert on observable outcomes through the interface, not internal state.
- Tests should survive internal refactors because they describe behaviour. A test that must change with the implementation is testing past the interface.

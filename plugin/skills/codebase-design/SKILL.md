---
name: codebase-design
description: "Design deep modules, interfaces, and seams. Use for interface contracts, plan file maps, and opportunities to improve testability."
metadata:
  author: trume
  tags: [trume, interfaces]
---

# Codebase design (trume)

Design **deep modules**: a lot of behaviour behind a small interface, placed at a clean seam, testable through that interface. The aim is leverage for callers, locality for maintainers and testability for everyone. Use these terms exactly; consistent language is the point. Use the project's own domain terms from `trume/glossary.md` for what the modules are about.

## Terms

- **Module**: anything with an interface and an implementation, at any scale: a function, class, package or slice across tiers. _Avoid_: unit, component, service.
- **Interface**: everything a caller must know to use the module correctly: the type signature, plus invariants, ordering constraints, error modes, required configuration and performance characteristics. _Avoid_: API, signature.
- **Implementation**: the body of code inside a module. Use **adapter** when discussing what fills a seam and **implementation** when discussing the code that does the work.
- **Depth**: leverage at the interface: how much behaviour a caller or test can exercise per unit of interface it must learn. **Deep** = much behaviour behind a small interface; **shallow** = an interface nearly as complex as the implementation.
- **Seam**: a place where behaviour can change without editing that place; where a module's interface lives. Where to put it is its own decision. _Avoid_: boundary.
- **Adapter**: a concrete thing that satisfies an interface at a seam. It names a role, not a size.
- **Leverage**: what callers get from depth: one implementation pays back across many call sites and tests.
- **Locality**: what maintainers get from depth: change, bugs, knowledge and verification concentrate in one place.

## Principles

- **Depth belongs to the interface.** A deep module may be built from small swappable parts; they are just not part of its interface. It can keep **internal seams** for its own tests besides the **external seam** at its interface.
- **The deletion test.** Imagine deleting the module. If complexity vanishes, it was a pass-through. If it reappears across many callers, it earned its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. If a feature test needs private state, revisit the interface with `trume:tdd` and agree on the seam in Spec or Plan.
- **One adapter is a hypothetical seam; two adapters make a real one.** Add a seam only where something actually varies across it.
- When designing an interface, ask: can it have fewer methods, simpler parameters, more complexity hidden inside?

## Going deeper

- Testable interfaces, deep vs shallow pictures and rejected framings: `references/testability.md`.
- Deepening a cluster of shallow modules given its dependencies: `references/deepening.md`.
- Exploring several radically different interfaces: `references/design-it-twice.md`.
- Surveying a codebase for deepening opportunities during Research: `references/architecture-survey.md`.

<!-- Adapted from codebase-design and improve-codebase-architecture in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

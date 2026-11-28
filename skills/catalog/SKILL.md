---
name: catalog
description: "Build or refresh trume/component-catalog.md: the shared UI components, services and functions the implementer must reuse instead of rewriting. Use when the catalog is missing in a repo that has code (inherit baseline, research), or when the user asks to rescan it."
---

# Component catalog (trume)

Index reusable code in `trume/component-catalog.md`. Use this full scan during `trume:research` for `trume/01-research/<Fxxx-slug>.md` or `trume/00-baseline/baseline.md`. The implementer adds entries during Code and the reviewer checks for reuse.

1. **Files.** List the source files of every repo (`git ls-files`; every repo under `repos:` in `trume/project.yaml` when it has them). Skip tests, generated, vendored and build output.
2. **What is common.** Add an item only when one holds:
   - it lives in a shared place (`shared/`, `common/`, `components/ui/`, `lib/`, `utils/`, `core/`, a shared workspace package);
   - two or more features or modules import it (count importers by searching the import path or symbol, not from memory);
   - a design or research verdict marks it reuse or extend.
   Never add page-level screens, one-off helpers used by one file, tests or generated code.
3. **Kinds.** `UI component` (also route guards and wrappers that render), `Shared service` (API clients, auth, mail, storage, audit log, client state stores), `Shared function` (formatting, validation, mapping, hooks that only compute).
4. **Write** each item in the format of `references/entry-format.md`: one block per item, sections per kind, A–Z by name inside each section (re-sort the whole section on every run).
5. **Keep it true.** Record what the code does now, not what a plan intends. Remove an entry whose symbol is gone (search for it first; if it moved, update the path). Two items doing the same job: keep both and add `Duplicate of: <name>` to the newer one.
6. Update `updated:` and `last_scan: full` at the top. Never change product code here.

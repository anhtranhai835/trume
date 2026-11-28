# Design smells to report

Use these when the repository has no rule of its own. Report each as a possible smell with a suggested fix; it never fails a review by itself, and a written repository standard that allows the pattern overrides it. The names follow Martin Fowler's catalogue in *Refactoring*.

| Smell | What you see | Suggested fix |
| --- | --- | --- |
| Unclear name | The name hides what the value or function is for | Rename; if no honest name fits, rethink the split |
| Copied logic | The same steps appear in two hunks or files | Pull them into one function both call |
| Feature envy | A function works mostly on another module's data | Move it next to that data |
| Travelling fields | The same group of values is always passed together | Give the group its own type |
| Bare primitives | A plain string or number stands for a domain idea | Introduce a small named type |
| Repeated branching | The same `switch` on the same kind of value in several places | One lookup table or one polymorphic call |
| Scattered edits | One change needs edits in many unrelated files | Gather the parts that change together |
| Mixed reasons | One module changes for several unrelated reasons | Split it by reason |
| Unused flexibility | Options, hooks or layers the spec does not ask for | Remove them |
| Long navigation | `a.b().c().d()` chains to reach a value | Ask the nearest object for it directly |
| Pass-through layer | A wrapper that only forwards calls | Call the real target |
| Ignored inheritance | A subclass uses little of its parent | Compose instead of inheriting |

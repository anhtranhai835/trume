# UI review heuristics

Review one screen at a time: a preview option, or a screenshot or the code of the built screen. Check each heuristic and record one finding per problem.

1. **States:** empty, loading, error, success, no permission.
2. **Accessibility:** text contrast, focus and tab order, labels and alt text, touch target size.
3. **Navigation:** a way out, back, and where the user is (title, breadcrumb or active menu item).
4. **Consistency:** the other screens, and the design system or `DESIGN.md` if present.
5. **Content:** clear labels; every error message says how to fix it.
6. **Responsive:** narrow and wide viewports.
7. **Visual quality:** matches the visual brief in `grill-ui.md` and `DESIGN.md`; uses only the tokens; one focal point and one primary action; type, spacing and alignment follow the scale; none of the bans in `trume:ui-craft`'s craft floor. A screen that looks generated or breaks the brief is `major`.

## Severity

- `blocker`: the user cannot finish the task, or the screen fails a basic accessibility need.
- `major`: the user can finish, but with difficulty or a high chance of error.
- `minor`: polish or consistency.

## Output

```markdown
| ID | Screen | Heuristic | Severity | Finding | Fix |
| --- | --- | --- | --- | --- | --- |
| UR-1 | Orders list | States | blocker | No error state when loading fails | Show an error message with a retry button |
```

## Blockers

A blocker stops the design: fix it in the preview and review the screen again, or ask the user to accept it and write `accepted by user` in the Fix column. In a code review, an open blocker (not fixed and not accepted by the user) is a Spec failure.

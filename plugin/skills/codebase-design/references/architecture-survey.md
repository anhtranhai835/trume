# Survey for deepening opportunities

Start from the user's area of concern or use recent churn to focus the search. Read the domain glossary and relevant ADRs. Follow normal callers and their tests to find where a concept sprawls across modules, a seam leaks details or an interface forces callers to coordinate several steps. Apply the deletion test to a suspected pass-through, and identify the outcome that is hard to verify today.

In the current Research document, cite the files, explain the friction, and sketch what the code around the seam looks like now and what a deeper module would own. A small before-and-after diagram can show where callers, change and tests would concentrate. Rank candidates by leverage, locality, testability and delivery cost. If a candidate would reopen an ADR, cite it and explain what changed.

Take the selected candidate into Brainstorm and Grill for interface alternatives and domain decisions. Plan the migration and the new test seam before changing code. Review smells in the current diff during REVIEW and carry wider opportunities into a separate feature.

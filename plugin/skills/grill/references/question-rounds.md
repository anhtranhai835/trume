# Question rounds

2. **Map a design tree.** Each decision branches into the decisions that hang off it. The **frontier** is every open decision whose prerequisites are settled. A question that depends on another question still open belongs to a later round.
3. **Ask the whole frontier in one round**, in the user's language and plain words. Number each question, give the options, your recommended answer and why, and word it so "yes" accepts the recommendation. When the CLI has a question tool with choices, ask through it with the recommended option first; otherwise write the numbered questions in chat. Wait for the answers, recompute the frontier and ask the next round. A pending lookup only holds the questions downstream of it.

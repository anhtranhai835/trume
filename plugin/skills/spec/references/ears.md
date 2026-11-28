# EARS requirement patterns

Each requirement is one line with exactly one SHALL. Keywords in UPPERCASE.

| Pattern | Template | Use for |
| --- | --- | --- |
| Ubiquitous | THE <system> SHALL <response>. | Always true |
| Event-driven | WHEN <trigger>, THE <system> SHALL <response>. | Reaction to an event |
| State-driven | WHILE <state>, THE <system> SHALL <response>. | Behavior during a state |
| Unwanted behavior | IF <unwanted condition>, THEN THE <system> SHALL <response>. | Errors, invalid input |
| Optional feature | WHERE <feature is present>, THE <system> SHALL <response>. | Configurable parts |

Examples:

- `- REQ-1: WHEN a user submits valid credentials, THE SYSTEM SHALL create a session that lasts 30 minutes.`
- `- REQ-2: IF a user fails to log in 5 times within 10 minutes, THEN THE SYSTEM SHALL lock the account for 15 minutes.`
- `- REQ-3: THE SYSTEM SHALL answer login requests within 300 ms for 95% of requests.`

Rules:

- Avoid words that cannot be measured: fast, friendly, appropriate, reasonable. Give numbers.
- One behavior per REQ; split "and" into two REQs.
- Every IF … THEN requirement becomes an edge case a task must test.

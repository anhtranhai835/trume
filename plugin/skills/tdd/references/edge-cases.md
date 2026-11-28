# Edge cases worth a test

Before writing a task's tests, walk the lenses below against its REQs. For each lens that applies, name the one to three inputs or situations most likely to break the code; write a test only for the ones a REQ owns. A case no REQ owns is a question for the user, never a speculative test. Say in one line which lenses you skipped.

| Lens | Ask |
| --- | --- |
| Who calls | Does the result change for an anonymous caller, a new account, an admin, a disabled account, an automated client? |
| What comes in | Empty, missing, too long, wrong type, non-ASCII, text that looks like code or a query? |
| How much | None, exactly one, the page or batch limit, far more than expected? |
| When | Two calls at once, a call that times out, a retry of a call that already succeeded? |
| Where it stops | Cancelled half way, restarted after a crash, run for the first time, run twice? |
| What fails below | A store, service or disk that errors, answers slowly, or saves only part of the data? |
| Who may | An expired or missing credential, the wrong role, a link shared with someone else? |
| What is stored | Duplicates, records that point at deleted ones, mixed encodings? |
| Who else talks | A message delivered twice, an older or newer peer version, a partner that is down? |
| What must be kept | A request to delete a user's data, an action that must leave an audit entry, personal data that must not leak? |
| Where it runs | Another timezone or locale, a small or slow device, keyboard or screen-reader use? |
| The money and limits | Zero, negative or rounding amounts, discounts that combine, the edge of a quota? |

A pure function usually needs only "What comes in", "How much" and "The money and limits".

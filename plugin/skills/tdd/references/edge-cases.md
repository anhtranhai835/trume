# Select cases at the public interface

Start from each requirement and the outcome a caller can observe. Pick the smallest cases that would expose a wrong implementation.

| When a requirement involves | Check |
| --- | --- |
| Inputs and limits | The empty case, the boundary value and the first value past it when those outcomes differ. |
| Access and visibility | The relevant caller or role, including denied access and what remains visible. |
| Time, retries or concurrency | Expiry and repeated, overlapping or interrupted work when those change the result. |
| Storage or external services | Missing or older records and errors that affect the promised result, saved state or recovery. |
| Display and input modes | The specified locale, time zone, keyboard or other states a caller must be able to use. |

In Spec, record the required outcome and resolve open choices before numbering the behavior. In TEST, cover the cases the task owns at its agreed interface. Bring a newly discovered product decision back to the spec.

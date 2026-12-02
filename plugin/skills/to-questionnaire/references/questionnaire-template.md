# Questionnaire template

Frame the document as a **discovery questionnaire**: the user lacks context, the recipient holds it.

```md
# <Questionnaire title>

**Purpose:** why this questionnaire exists and the decision riding on it.

**From:** <the user>, **To:** <the recipient>, **How your answers will be used:** <where they go>

## Context

One paragraph orienting a recipient who was not in the user's head. Enough to answer well, not a page.

## How to answer

Deadline and rough effort. Partial answers and "I don't know" are useful: flag anything you are unsure of rather than skipping it.

## <Theme heading>

### What load is the system expected to handle at launch?

_Why this matters: it decides whether we provision for burst traffic now or defer it._

>

## Anything else?

Anything we did not ask that we should know?
```

- One `##` section per theme, questions most important first.
- Every question is one idea, never compound, with an answer stub (`>`) directly beneath.
- Add a one-line _Why this matters_ only where the question could be misread or invite a throwaway answer.

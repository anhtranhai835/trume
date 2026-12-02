# Glossary format

`trume/glossary.md` holds the project's domain language. Create it when the first term is settled.

```md
# {Project name}

{One or two sentences: what this domain is and why it exists.}

## Language

**Order**:
A request from a **Customer** to buy one or more products.
_Avoid_: Purchase, transaction

**Invoice**:
A request for payment for an **Order**, sent to its **Customer** after delivery.
_Avoid_: Bill, payment request

**Customer**:
A person or organization that places an **Order**.
_Avoid_: Client, buyer, account
```

## Rules

- **Be opinionated.** When several words exist for one concept, pick the best one and list the others under `_Avoid_`.
- **Keep definitions tight.** One or two sentences. Define what it is, not what it does.
- **Bold other glossary terms inside a definition**, and let the sentence say how the two relate.
- **Only terms specific to this project.** General programming concepts (timeouts, error types, utility patterns) stay out even when the code uses them a lot.
- **Group terms under subheadings** when natural clusters emerge. A flat list is fine for one cohesive area.
- In a workspace with several repos, keep one glossary and add a subheading per bounded area when the same word means different things in different repos.

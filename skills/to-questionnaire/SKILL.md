---
name: to-questionnaire
description: "Use when another person must answer a Grill question. Turn it into a questionnaire saved under trume/questionnaires/."
metadata:
  author: trume
  tags: [trume, questionnaire]
---

# To questionnaire (trume)

Turn something the user cannot answer alone into a **questionnaire**: a Markdown document they hand to one person to fill in async, or fill out together in a meeting. The recipient holds knowledge the user lacks; the questionnaire pulls it out of them.

Ask about the recipient and the decision the answers must support. Use the open Grill item and its context to target what only the recipient can answer.

1. **Who is it going to?** In one exchange, ask the recipient's role, expertise and relationship to the user. This fixes the tone and how much context the document must carry. Done when you know who the recipient is and what they know that the user does not.
2. **What do you need back?** In one exchange, ask for the specific decisions or facts the user cannot settle alone. Done when you have a concrete list of what the user must be able to do or decide afterwards.
3. **Write the questionnaire** in the recipient's language using `references/questionnaire-template.md`. Use the context, answer deadline and rough effort the user can give. Save it to `trume/questionnaires/<slug>.md` (slug from the topic) and report the path. Check that every item from step 2 has a question and that each question can be answered without reading the chat.
4. Keep the affected Grill decision open. When answers come back, cite the questionnaire for each settled decision with source `doc` and return unresolved points to the next Grill round.

Order questions most important first, since async may give only one pass. Group them under `##` theme headings once there are more than a handful. Each question is one idea, with an answer stub beneath it.

## Troubleshooting

- **The user cannot name a recipient:** ask who owns the system or decision; without one, keep the question in Grill.
- **A question fails the no-chat test:** put the missing context in the document, not in the chat.
- **Answers come back partial or contradictory:** settle only what they support and return the rest to the next Grill round.

<!-- Adapted from to-questionnaire in mattpocock/skills 1.3.2 (MIT). See NOTICE. -->

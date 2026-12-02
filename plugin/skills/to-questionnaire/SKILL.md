---
name: to-questionnaire
description: "Turn a decision the user cannot answer alone into a questionnaire for someone else to fill in, saved under trume/questionnaires/. Use when a Grill question needs knowledge another person holds."
---

# To questionnaire (trume)

Turn something the user cannot answer alone into a **questionnaire**: a Markdown document they hand to one person to fill in async, or fill out together in a meeting. The recipient holds knowledge the user lacks; the questionnaire pulls it out of them.

**Grill the send, not the subject.** Ask the user only about the send, which they can always answer: who it goes to and what they need back. The questions in the document then target the **gap** between what the recipient knows and what the user needs.

1. **Who is it going to?** In one exchange, ask the recipient's role, expertise and relationship to the user. This fixes the tone and how much context the document must carry. Done when you know who the recipient is and what they know that the user does not.
2. **What do you need back?** In one exchange, ask for the specific decisions or facts the user cannot settle alone. Done when you have a concrete list of what the user must be able to do or decide afterwards.
3. **Write the questionnaire** aimed at that gap, in the structure of `references/questionnaire-template.md`, in the recipient's language. Save it to `trume/questionnaires/<slug>.md` (slug from the topic) and report the path. Done when the file exists and every item from step 2 has a question.
4. When the answers come back, bring them into the Grill: record each settled decision with source doc and cite the questionnaire.

Order questions most important first, since async may give only one pass. Group them under `##` theme headings once there are more than a handful. Each question is one idea, with an answer stub beneath it.

<!-- Adapted from mattpocock/skills (MIT, Copyright (c) 2026 Matt Pocock); see NOTICE. -->

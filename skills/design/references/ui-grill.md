# UI grill

Settle how the product should look and feel before any preview exists. A vague brief ("clean and modern") produces generic UI, so every answer must end as a concrete choice.

Ask in up to three short rounds, at most four questions per round, in the user's language. Give each question 2–4 named options, put your recommendation first and say why in one line. Use the host's choice UI (buttons) when it has one. Skip a question that the spec, `DESIGN.md`, the existing UI or brand files already answer, and say where the answer came from.

## Round 1: purpose and feel

1. **Main job of the screen:** what the user must do in the first 10 seconds (scan data, fill a form, read, buy, compare).
2. **Audience and context:** who, on which device first (phone, laptop, big monitor), how often (daily tool or one-time visit).
3. **Feel in three words:** offer contrasting sets, e.g. calm/precise/quiet, bold/loud/energetic, warm/friendly/soft, premium/editorial/restrained, playful/bright/rounded.
4. **References:** sites or apps the user likes, and one they dislike. Ask what exactly they like (the type, the density, the colors, the motion). A screenshot or URL beats adjectives.

## Round 2: visual language

5. **Style family:** offer named families that fit the feel, for example:
   - Minimal editorial: large type, lots of white space, almost no borders.
   - Dense product tool: compact rows, tables, side navigation, keyboard first.
   - Soft and friendly: rounded corners, light tinted surfaces, illustrations.
   - Bold and graphic: strong color blocks, big headings, high contrast.
   - Dark technical: dark surfaces, mono accents, glowing data.
6. **Color:** light, dark or both; one brand accent or a fuller palette; any colors that are required or banned.
7. **Typography:** a pairing that matches the family (e.g. a characterful display face with a plain text face, a single neutral sans, a serif for reading). Name real fonts.
8. **Density and shape:** compact, comfortable or airy; sharp, slightly rounded or very rounded corners; flat or with depth (shadows, layers).

## Round 3: detail and limits

9. **Motion:** none, subtle (hover, fades), or expressive (page transitions, animated data). Always respect reduced motion.
10. **Imagery and icons:** photos, illustrations, icons only, or data as the visual; one icon set.
11. **Content reality:** the longest real labels and numbers, the empty case, languages (long Vietnamese or German words, RTL).
12. **Hard limits:** framework or component library already used, accessibility level, brand guide, browsers to support.

## Record

Write the result under `## Answers` in `grill-ui.md` as a visual brief, one row per decision, with the source (`user`, `doc`, `code`, `assumed`):

| Topic | Choice | Source |
| --- | --- | --- |
| Feel | calm, precise, quiet | user |
| Style family | Dense product tool | user |
| Type | Inter Tight display, Inter text, 14px base | assumed |

Then turn the brief into three directions under `## Directions`. Each direction differs in layout and navigation **and** in visual language (style family, type, color, density), has a short name, and names the reference it borrows from. Three color variants of one layout are not three directions.

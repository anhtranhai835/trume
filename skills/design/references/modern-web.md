# Modern web build rules

Use the platform before a library. Follow the project's framework and component library when it has one; these rules fill the gaps.

## HTML

- Semantic elements first: `header`, `nav`, `main`, `section`, `article`, `aside`, `footer`, `button` for actions, `a` for navigation. No clickable `div`.
- Native controls before custom widgets: `<dialog>` for modals, `<details>` for disclosure, `popover` for menus and tooltips, `<input type="date|email|tel|number|search">` with `autocomplete` and `inputmode`.
- Every input has a visible `<label>`; errors are linked with `aria-describedby` and announced. Use ARIA only when no native element fits.
- One `h1` per page and no skipped heading levels. Set `lang` on `<html>`.

## CSS

- Layout with grid and flexbox and `gap`; no float layouts or margin hacks.
- Fluid sizes with `clamp()` for type and spacing; container queries (`@container`) for components that live in several widths; media queries only for page layout.
- Tokens as custom properties; colors in `oklch()`; light and dark with `color-scheme` and `light-dark()` or a `[data-theme]` switch.
- Use `:has()`, `:focus-visible`, nesting, cascade layers (`@layer`) and logical properties (`margin-inline`, `padding-block`) where they remove code.
- Respect `prefers-reduced-motion` and `prefers-contrast`; use `accent-color` to theme native controls.
- View transitions (`view-transition-name`, `document.startViewTransition`) for page or state changes when the brief asks for motion.

## Performance

- Targets: LCP under 2.5s, INP under 200ms, CLS under 0.1 on a mid-range phone.
- Images: `srcset`/`sizes`, AVIF or WebP, explicit `width` and `height`, `loading="lazy"` below the fold, `fetchpriority="high"` on the hero image.
- Fonts: at most two families, WOFF2, `font-display: swap`, preload only the one used above the fold, a size-matched fallback to avoid layout shift.
- Ship less JavaScript: render on the server when the framework allows, split by route, load heavy widgets on interaction. No library for what the platform does.

## React and similar frameworks

- Keep state as low as possible and derive values instead of syncing them with effects. An effect is for talking to the outside world.
- Server components or server rendering for data; client components only where there is interaction.
- Show loading with suspense boundaries or skeletons, and errors with error boundaries, per section rather than for the whole page.
- Stable `key`s from data, never array indexes for lists that change.
- Forms: native validation attributes first, then a schema shared with the server; disable submit only while submitting.

## Safety

- Never render untrusted HTML without sanitizing; prefer text rendering.
- Send a Content-Security-Policy, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff` and `Referrer-Policy` from the server.
- Keep secrets on the server; nothing in client bundles or `NEXT_PUBLIC_`/`VITE_` variables is private.

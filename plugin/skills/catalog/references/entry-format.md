# Catalog format

```markdown
---
updated: 2026-11-27
last_scan: full
---

# Component catalog

## UI components

### Button
- Path: `src/components/ui/Button.tsx:12` (prefix the repo key, `web:src/...`, when trume/project.yaml has `repos:`)
- API: `variant: "primary" | "secondary" = "primary"`, `size: "sm" | "md"`, `loading?: boolean`, `onClick`
- Use for: every action button; do not style a raw `<button>`.
- Used by: checkout, profile
- Sketch:
  ```
  [ Save ]  [ Cancel ]  [ ⟳ Saving… ]
  ```

## Shared services

### MailService
- Path: `src/services/mail.ts:8`
- API: `send(to: string, template: TemplateId, data: object): Promise<void>`; writes `mail_log`
- Use for: every outgoing email.
- Used by: signup, invoices

## Shared functions

### formatMoney
- Path: `src/lib/format.ts:3`
- API: `formatMoney(minor: number, currency: string): string`
- Use for: showing any amount; amounts are integer minor units.
- Used by: cart, invoices
```

- **API:** UI components list props (name, type, required, default), variants and states; services list public methods with signatures, side effects and the tables they write; functions list signature and return value.
- **Use for:** one rule telling a developer when to pick this item over new code.
- **Used by:** from the import search.
- **Sketch:** UI components only, an ASCII sketch of variants and states in at most 8 lines; omit it for components with no visual part.

# Test doubles

Replace only what the test cannot control: anything outside the process or outside the code's say.

| Replace | Keep real |
| --- | --- |
| Outbound HTTP, mail, SMS, payment gateways | Your own modules and classes |
| The clock, timers, random and UUID sources | Pure helpers and domain rules |
| A shared database, when a local test database is not practical | In-memory data structures |
| Files outside a temp folder the test creates | Validation, mapping, formatting |

Working rules:

- Before you stub a dependency, read what it really does. Stub the slow or external part only; anything the result depends on stays real. If in doubt, first run the test once with the real dependency.
- A double has one job per test. Give the success, failure and malformed-response cases their own fixtures instead of one double with branches.
- Check arguments, call counts or order on a double only when they are part of the agreed contract (for example "the invoice is emailed once"). Otherwise assert on what the code under test returns or stores.
- Never assert that a double exists or was set up; that proves nothing about the product.

Make dependencies easy to swap by passing them in:

```typescript
// Swappable: the sender is a parameter
export async function sendReceipt(order: Order, mailer: Mailer) {
  await mailer.send(order.email, receiptText(order));
}

// Not swappable: the sender is built inside
export async function sendReceipt(order: Order) {
  const mailer = new SmtpMailer(process.env.SMTP_URL);
  await mailer.send(order.email, receiptText(order));
}
```

Expose one narrow function per outside call (`loadPatient`, `postInvoice`) rather than a general `request(path, options)`, so each double returns a single shape.

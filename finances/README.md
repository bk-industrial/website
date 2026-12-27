# BKIA Finances

https://shop.bkindustrial.art/finances (the old finances.bkindustrial.art forwards): private finances dashboard for Brooklyn Industrial Arts.
Everything is behind an emailed sign-in link. Admins see everything; members see only their own
balance and expenses. No member data lives in this repo: it is all in D1.

It keeps its own ledger, built from sources (bank payment alerts, landlord invoices, receipts,
member replies), and checks it against the board's shared sheet (the Cost Log), so anyone can
see where the two agree before relying on either.

- Admin nav, one item per job: `/` Home (what needs you this month) · `/dues` who hasn't paid ·
  `/expenses` · `/invoices` · `/more`. Under More: `/fund` Board update (the Fund balance, flex dues
  pay the rent gap, electricity, internet and shop costs) · `/landlord` · `/deposits` · `/compare`
  vs the sheet · `/members` · `/ledger` · `/import` · `/admin`
- `/expenses` review queue for receipts members forward to **expenses@bkindustrial.art** or
  upload on `/me/expenses`. Known, verified senders with a readable total under the limit are
  approved automatically and credited against what they owe; everything else waits for an admin.
- `/invoices` the monthly member invoice (rules editable on `/invoices/rules`). The worker never
  sends it: it is put in a draft for a person to send.

Every change and approval is kept in a change history, admins can download everything (CSV, JSON and
receipts) from `/admin`, and the database is backed up every night. [docs/backups.md](docs/backups.md) has the details
and how to restore.

The words on every page, the sign-in email and the invoice email's fixed sentences are in
`src/text.json`. [TEXT.md](TEXT.md) says how to edit them by hand.

## How it runs

Cloudflare Worker `bkia-finances` (`src/index.js`) on the custom domain:

- **D1** `bkia-finances` (`schema.sql`)
- **KV** `bkia-finances-receipts` for receipt files
- **KV** `bkia-finances-backups` for nightly backups and receipt copies
- **send_email** for sign-in links only, from `finances@mail.bkindustrial.art` (Cloudflare Email Sending subdomain)
- **Email Routing** rule: `expenses@bkindustrial.art` → this worker's `email` handler
- **Cron** every 15 minutes: applies `staged_imports`, recomputes member invoices

Monthly updates arrive as JSON (format in `src/import.js`) either pasted on `/import` or inserted
into the `staged_imports` table through the D1 API, which the cron applies.

Pushes to `main` that touch `finances/` deploy through Cloudflare Workers Builds
(root `finances`, `npx wrangler@4 deploy`).

## Tests

No npm installs needed. Node 22:

```
node --test test/*.test.mjs
```

Tests use `test/d1shim.mjs` (D1 on `node:sqlite`) and invented data only.

# BKIA Shop

https://shop.bkindustrial.art: members scan a QR code on a machine or supply bin to
report that something is low, out, broken or unsafe. Admins get an email for each new
report and see everything on the public dashboard.

- `/` pick any machine or supply
- `/s/<slug>` the page each QR code opens (manual, safety page, report buttons)
- `/dashboard` open machine problems, and what was handled in the last 30 days
- `/list` the shopping list; signed-in admins check off what they bought
- `/qr` printable label sheet (`?f=machine`, `?f=supply`, `?slug=<slug>` for one label)
- `/admin` emailed sign-in link; edit items, alert emails and admins, mark reports handled

## How it runs

A Cloudflare Worker (`src/index.js`) on the `shop.bkindustrial.art` custom domain:

- **D1** database `bkia-shop` (`schema.sql`, starter items in `seed/`)
- **KV** namespace `bkia-shop-photos` for report photos (kept 120 days)
- **Email Routing** `send_email` binding: alerts and sign-in links come from
  `shop-alerts@bkindustrial.art`. Cloudflare only delivers to addresses verified in the
  bkindustrial.art Email Routing settings, so every alert email and admin must be verified there.
- **shop@bkindustrial.art**: an Email Routing rule sends this address to the worker's `email`
  handler, which forwards to the `shop_inbox` list (editable in Admin). Alerts addressed to
  shop@ are delivered straight to that list.

Pushes to `main` that touch `shop/` deploy through Cloudflare Workers Builds
(root directory `shop`, `npm ci`, `npx wrangler deploy`). The Hugo site deploys separately
through Cloudflare Pages.

Keep the `/s/<slug>` URLs stable: they are printed on the labels in the shop.

## Words on the pages

Every word people see, emails included, is in `src/text.json`, so it can be edited by hand without
touching the code. [TEXT.md](TEXT.md) says how. `src/text.js` reads it: `t()` for HTML (escapes the
values it fills in), `tHtml()` when a value is markup built in code, `tPlain()` for titles and email.

## Tests

```
node --test test/*.test.mjs
```

No installs needed (Node 22+). `test/d1shim.mjs` runs D1 on `node:sqlite`, and `test/hooks.mjs` stubs
`cloudflare:email` and `qrcode-generator`. The tests render every page with invented data, check that
every text key exists and is used, that no page shows an unfilled `{placeholder}`, and that no English is
written straight into `src/*.js` (`test/not-text.json` lists the strings that only look like English).

## Local development

```
npm ci
npx wrangler d1 execute bkia-shop --local --file schema.sql
npx wrangler d1 execute bkia-shop --local --file seed/items.sql
npx wrangler dev
```

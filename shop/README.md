# BKIA Shop

https://shop.bkindustrial.art — members scan a QR code on a machine or supply bin to
report that something is low, out, broken or unsafe. Admins get an email for each new
report and see everything on the public dashboard.

- `/` pick any machine or supply
- `/s/<slug>` the page each QR code opens (manual, safety page, report buttons)
- `/dashboard` open reports, and what was handled in the last 30 days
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

## Local development

```
npm ci
npx wrangler d1 execute bkia-shop --local --file schema.sql
npx wrangler d1 execute bkia-shop --local --file seed/items.sql
npx wrangler dev
```

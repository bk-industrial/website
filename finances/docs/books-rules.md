# Books rules and routine steps

The bookkeeping rules and the scheduled routines' steps hold member names and amounts, so they are
not kept in this public repo. They live in the dashboard's private D1 database (`bkia-finances`,
the `database_id` in `wrangler.toml`), table `settings`:

| key | what it holds |
|---|---|
| `books_rules` | How the shared sheet's Cost Log and Cost Split are kept, the BKIA Fund rules, the member invoice rules |
| `routines` | What the weekly sync, monthly invoice draft and sheet booking routines do, and the staged-import payload format |
| `invoice_rules` | The invoice settings the worker uses (JSON; also editable at /invoices/rules) |
| `fund_opening` | The Fund's opening balance (JSON) |

A routine reads them with the Cloudflare connector:

```
POST /accounts/{account}/d1/database/{database_id}/query
{"sql": "SELECT key, value FROM settings WHERE key IN ('books_rules', 'routines')"}
```

Read both before doing anything else. When a rule changes, update the setting (bound parameters,
`INSERT ... ON CONFLICT(key) DO UPDATE`), not this file.

# Records: history, downloads and backups

Everything here stays in Cloudflare or in an admin's own download. Nothing about members goes in this repo.

## Change history

Every change and approval goes in the `audit_log` table: who, when, what kind of change, what it touched and the values.
Edits record each changed field as before and after. Admins see it at Admin → Change history
(`/finances/admin/history`), and each expense links to its own.

Logged: expenses coming in, approved (by an admin or by the app), changed, rejected and reopened; ledger entries
added, changed and deleted; members added and changed; dues set or filled in; imports; admins added and removed;
invoice settings, status, notes and recomputes; changes to automatic approval; downloads and manual backups.

Not logged: changes made straight to the database through Cloudflare's API (the weekly routine stages its changes
as imports, and those are logged). D1 Time Travel still covers those (below).

## Downloads

On Admin → Records:

- Download everything: a zip with `csv/` (one file per table, amounts in cents), `backup.json` (the whole
  database in the backup format) and `receipts/` (every receipt file, one folder per expense).
- One table as CSV.

Sign-in tokens and sessions are never included.

## Backups

- Nightly: the worker saves `snap/YYYY-MM-DD.json` to the KV namespace `bkia-finances-backups` at 3 AM
  New York time, and copies each receipt there once. It keeps the last 35 days and the 1st of every month.
  Admin shows the last backup and warns if it is more than a day and a half old. Back up now runs one by hand.
- D1 Time Travel: Cloudflare keeps a point-in-time history of the database for the last 30 days.
  `wrangler d1 time-travel restore bkia-finances --timestamp=<when>` puts the live database back to that moment.

## Restoring

`tools/restore.mjs` loads a backup (a nightly `snap/*.json` or the `backup.json` from a download) into an empty
D1 database and checks every table's row count afterwards. It refuses a database that already has members.

```
node tools/restore.mjs backup.json --check
CLOUDFLARE_API_TOKEN=... node tools/restore.mjs backup.json --account <account id> --database <new database id>
```

To replace the live database: restore into a new database, check it, then point `database_id` in `wrangler.toml`
at it and push. Receipts are in the backup namespace under the same keys as in `bkia-finances-receipts`.

The tests load a backup into a fresh database and compare every row (`test/records.test.mjs`).

Restores tried on a real copy:

- Dec 25, 2026: that day's backup went into a new, temporary D1 database. All 13 tables matched the backup's row counts, and the ledger total matched the live database to the cent. The copy was deleted afterwards.

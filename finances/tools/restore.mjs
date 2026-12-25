// Load a finances backup into an empty D1 database. See docs/backups.md.
//   CLOUDFLARE_API_TOKEN=... node tools/restore.mjs <backup.json> --account <account id> --database <database id>
//   node tools/restore.mjs <backup.json> --check     (reads the file and prints the row counts; touches nothing)
// It builds the tables from schema.sql, then inserts every row. It stops if the target already has members,
// so it can't be pointed at the live database by mistake.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { restoreStatements, TABLES } from "../src/records.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
if (!file) { console.error("usage: node tools/restore.mjs <backup.json> --account <id> --database <id> | --check"); process.exit(2); }
const snap = JSON.parse(readFileSync(file, "utf8"));
const stmts = restoreStatements(snap);
console.log(`backup taken ${snap.taken_at}: ${stmts.length} rows`);
for (const t of TABLES) if (snap.counts[t] !== undefined) console.log(`  ${t}: ${snap.counts[t]}`);
if (args.includes("--check")) process.exit(0);

const account = opt("account"), database = opt("database"), token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !database || !token) { console.error("need --account, --database and CLOUDFLARE_API_TOKEN"); process.exit(2); }
const api = async (body) => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.success) throw new Error(JSON.stringify(j.errors));
  return j.result;
};
const has = await api({ sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'members'" });
if (has[0].results.length) {
  const n = await api({ sql: "SELECT COUNT(*) AS n FROM members" });
  if (n[0].results[0].n > 0) { console.error("the target database already has members; restore only into an empty one"); process.exit(1); }
}
await api({ sql: readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8") });
for (let i = 0; i < stmts.length; i += 50) await api({ batch: stmts.slice(i, i + 50) });
const counts = {};
for (const t of TABLES) if (snap.counts[t] !== undefined) counts[t] = (await api({ sql: `SELECT COUNT(*) AS n FROM ${t}` }))[0].results[0].n;
const bad = Object.entries(counts).filter(([t, n]) => n !== snap.counts[t]);
console.log(bad.length ? `MISMATCH: ${JSON.stringify(bad)}` : "restored: every table has the same row count as the backup");
process.exit(bad.length ? 1 : 0);

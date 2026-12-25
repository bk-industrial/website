// Records: the $100 automatic approval limit, the change history, downloads, backups and restore. Invented data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEnv, makeD1 } from "./d1shim.mjs";
import worker from "../src/index.js";
import { decide } from "../src/expenses.js";
import { snapshot, restoreStatements, csv, zip, crc32, runBackup, maybeBackup, TABLES, audit } from "../src/records.js";

const SCHEMA = fileURLToPath(new URL("../schema.sql", import.meta.url));
const BASE = "https://shop.bkindustrial.art/finances";

function mkCtx() {
  const p = [];
  return { waitUntil(x) { p.push(x); }, passThroughOnException() {}, async flush() { await Promise.all(p); } };
}
async function call(env, path, { method = "GET", form, cookie, origin = BASE } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (method === "POST" && origin) headers.origin = origin;
  let body;
  if (form) { body = new URLSearchParams(form).toString(); headers["content-type"] = "application/x-www-form-urlencoded"; }
  const ctx = mkCtx();
  const res = await worker.fetch(new Request(BASE + path, { method, headers, body, redirect: "manual" }), env, ctx);
  await ctx.flush();
  return res;
}
async function signIn(env, email) {
  await call(env, "/login", { method: "POST", form: { email } });
  const tok = env.__sent[env.__sent.length - 1].text.match(/verify\?t=([a-f0-9]{64})/)[1];
  const res = await call(env, "/verify", { method: "POST", form: { t: tok } });
  return res.headers.get("set-cookie").split(";")[0];
}
async function setup() {
  const env = makeEnv(SCHEMA);
  await env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status) VALUES ('Test Member A', 'Member A', 'a@example.com', 'full', 75000, 'amex_zelle', 'active')").run();
  await env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status) VALUES ('Test Member B', 'Member B', 'b@example.com', 'flex', 40000, 'direct_ach', 'active')").run();
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  return env;
}
const ok = { memberId: 1, verified: true, guessed: false, category: "shop_project", personal: false };

test("automatic approval stops at $100 by default", async () => {
  const env = await setup();
  assert.equal((await decide(env, { ...ok, cents: 10000 })).status, "approved");
  const over = await decide(env, { ...ok, cents: 10001 });
  assert.equal(over.status, "review");
  assert.match(over.reason, /\$100\.00/);
});

test("admins can change the limit, and the change is in the history", async () => {
  const env = await setup();
  const cookie = await signIn(env, "admin@example.com");
  const page = await (await call(env, "/expenses", { cookie })).text();
  assert.match(page, /up to \$100\.00/);
  assert.match(page, /name="max" value="100\.00"/);
  const res = await call(env, "/settings/auto-approve", { method: "POST", cookie, form: { on: "1", max: "60" } });
  assert.equal(res.status, 303);
  assert.equal((await decide(env, { ...ok, cents: 7000 })).status, "review");
  const bad = await call(env, "/settings/auto-approve", { method: "POST", cookie, form: { on: "1", max: "lots" } });
  assert.match(bad.headers.get("location"), /auto=bad/);
  const off = await call(env, "/settings/auto-approve", { method: "POST", cookie, form: { max: "60" } });
  assert.equal(off.status, 303);
  assert.equal((await decide(env, { ...ok, cents: 100 })).status, "review");
  const rows = (await env.DB.prepare("SELECT actor, action, detail FROM audit_log ORDER BY id").all()).results;
  assert.deepEqual(rows.map((r) => r.action), ["auto_approve_changed", "auto_approve_changed"]);
  assert.equal(rows[0].actor, "admin@example.com");
  assert.deepEqual(JSON.parse(rows[0].detail), { max_cents: [10000, 6000] });
  assert.deepEqual(JSON.parse(rows[1].detail), { on: [true, false] });
  // a cross-site post is refused
  const cross = await call(env, "/settings/auto-approve", { method: "POST", cookie, origin: "https://evil.example", form: { on: "1", max: "9999" } });
  assert.equal(cross.status, 403);
});

test("approvals, edits and member changes land in the history", async () => {
  const env = await setup();
  const cookie = await signIn(env, "admin@example.com");
  await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, from_email, sender_verified, vendor, purchase_date, cents, category, status) VALUES (1, 'email', 'a@example.com', 1, 'Hardware Store', '2026-12-10', 25000, 'shop_project', 'review')").run();
  assert.equal((await call(env, "/expenses/1/approve", { method: "POST", cookie, form: { member_id: "1", amount: "250.00" } })).status, 303);
  assert.equal((await call(env, "/expenses/1/approve", { method: "POST", cookie, form: { member_id: "1", amount: "240.00" } })).status, 303);
  assert.equal((await call(env, "/expenses/1/reopen", { method: "POST", cookie, form: { go: "1" } })).status, 303);
  assert.equal((await call(env, "/expenses/1/reject", { method: "POST", cookie, form: { note: "duplicate" } })).status, 303);
  await call(env, "/members/2", { method: "POST", cookie, form: { name: "Test Member B", dues: "450", type: "flex", pays_by: "direct_ach", status: "active" } });
  const rows = (await env.DB.prepare("SELECT actor, action, target, detail FROM audit_log ORDER BY id").all()).results;
  assert.deepEqual(rows.map((r) => r.action), ["expense_approve", "expense_edit", "expense_reopen", "expense_reject", "member_edit"]);
  assert.ok(rows.every((r) => r.actor === "admin@example.com"));
  assert.deepEqual(JSON.parse(rows[1].detail).cents, [25000, 24000]);
  assert.deepEqual(JSON.parse(rows[4].detail).dues_cents, [40000, 45000]);
  const hist = await (await call(env, "/admin/history?target=expense:1", { cookie })).text();
  assert.match(hist, /Expense approved/);
  assert.match(hist, /Expense rejected/);
  assert.doesNotMatch(hist, /Member changed/);
  assert.match(hist, /\$250\.00 → \$240\.00/);
});

test("an expense the app approves on its own is logged as the app's", async () => {
  const env = await setup();
  const cookie = await signIn(env, "a@example.com");
  const fd = new FormData();
  for (const [k, v] of Object.entries({ vendor: "Paint Shop", description: "Primer", amount: "42.00", category: "shop_project" })) fd.append(k, v);
  fd.append("file", new Blob(["%PDF-1.4\n%%EOF\n"], { type: "application/pdf" }), "r.pdf");
  const ctx = mkCtx();
  const res = await worker.fetch(new Request(BASE + "/me/expenses", { method: "POST", headers: { cookie, origin: BASE }, body: fd, redirect: "manual" }), env, ctx);
  assert.equal(res.status, 303);
  const rows = (await env.DB.prepare("SELECT actor, action FROM audit_log ORDER BY id").all()).results;
  assert.deepEqual(rows, [{ actor: "a@example.com", action: "expense_received" }, { actor: "auto", action: "expense_approve" }]);
});

test("members can't reach downloads, backups or the history", async () => {
  const env = await setup();
  const cookie = await signIn(env, "a@example.com");
  for (const p of ["/admin/history", "/admin/export.zip", "/admin/export.json", "/admin/export.csv?table=members"]) {
    const res = await call(env, p, { cookie });
    assert.equal(res.status, 303, p);
    assert.match(res.headers.get("location"), /\/me$/);
  }
  assert.equal((await call(env, "/admin/backup", { method: "POST", cookie, form: { go: "1" } })).status, 303);
  assert.equal((await call(env, "/admin/export.zip")).status, 401, "signed out gets the sign-in page");
});

test("CSV quotes what it must and keeps formulas from running", () => {
  const out = csv(["a", "b", "c"], [{ a: 'say "hi", ok', b: "=SUM(A1)", c: -500 }, { a: null, b: "line\nbreak", c: 0 }]);
  assert.equal(out, 'a,b,c\r\n"say ""hi"", ok",\'=SUM(A1),-500\r\n,"line\nbreak",0\r\n');
});

test("the zip opens with standard tools", () => {
  const files = [{ name: "README.txt", data: "hello" }, { name: "receipts/expense-1/1-r.pdf", data: new Uint8Array([1, 2, 3, 255]) }];
  const dir = mkdtempSync(join(tmpdir(), "bkia-zip-"));
  writeFileSync(join(dir, "t.zip"), zip(files));
  const list = execFileSync("unzip", ["-l", join(dir, "t.zip")]).toString();
  assert.match(list, /README\.txt/);
  assert.match(list, /receipts\/expense-1\/1-r\.pdf/);
  assert.match(execFileSync("unzip", ["-t", join(dir, "t.zip")]).toString(), /No errors detected/);
  assert.equal(execFileSync("unzip", ["-p", join(dir, "t.zip"), "README.txt"]).toString(), "hello");
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("download everything has every table, the backup and the receipts", async () => {
  const env = await setup();
  await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, cents, status) VALUES (1, 'upload', 1200, 'approved')").run();
  await env.RECEIPTS.put("receipt/1/abc", new Uint8Array([9, 9, 9]).buffer, { metadata: { expense_id: 1 } });
  await env.DB.prepare("INSERT INTO expense_files (expense_id, kv_key, filename, content_type, bytes) VALUES (1, 'receipt/1/abc', '../odd name.pdf', 'application/pdf', 3)").run();
  const cookie = await signIn(env, "admin@example.com");
  const res = await call(env, "/admin/export.zip", { cookie });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition"), /attachment; filename="bkia-finances-\d{8}\.zip"/);
  const dir = mkdtempSync(join(tmpdir(), "bkia-exp-"));
  writeFileSync(join(dir, "e.zip"), Buffer.from(await res.arrayBuffer()));
  const list = execFileSync("unzip", ["-Z1", join(dir, "e.zip")]).toString().trim().split("\n");
  for (const tb of TABLES) assert.ok(list.includes(`csv/${tb}.csv`), tb);
  assert.ok(list.includes("backup.json"));
  assert.ok(list.includes("receipts/expense-1/1-_odd_name.pdf"), list.join(","));
  assert.ok(!list.some((n) => /sessions|login_tokens/.test(n)), "sign-in secrets stay out");
  const members = execFileSync("unzip", ["-p", join(dir, "e.zip"), "csv/members.csv"]).toString();
  assert.match(members, /Test Member A/);
  const one = await call(env, "/admin/export.csv?table=ledger", { cookie });
  assert.equal(one.status, 200);
  assert.match(one.headers.get("content-type"), /text\/csv/);
  assert.equal((await call(env, "/admin/export.csv?table=sessions", { cookie })).status, 303, "only listed tables");
  const acts = (await env.DB.prepare("SELECT action FROM audit_log").all()).results.map((r) => r.action);
  assert.deepEqual(acts, ["export_zip", "export_csv"]);
});

test("a backup restores into a fresh database row for row", async () => {
  const env = await setup();
  await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, cents, status) VALUES (1, 'upload', 1200, 'approved')").run();
  await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, cents, account, source, source_ref, expense_id) VALUES ('2026-12-01', '2026-12', 'expense', 1, 1200, 'member_paid', 'receipt', 'expense:1', 1)").run();
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (1, '2026-12', 75000)").run();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('invoice_rules', '{\"a\":1}')").run();
  await audit(env, "admin@example.com", "member_edit", "member:1", { dues_cents: [1, 2] });
  const snap = await snapshot(env);
  const fresh = makeD1(SCHEMA);
  for (const s of restoreStatements(JSON.parse(JSON.stringify(snap)))) await fresh.prepare(s.sql).bind(...s.params).run();
  const again = await snapshot({ DB: fresh });
  assert.deepEqual(again.counts, snap.counts);
  assert.deepEqual(again.tables, snap.tables);
  assert.throws(() => restoreStatements({ format: "something else" }));
});

test("the nightly backup runs once a night, copies receipts once and keeps 35 days plus the 1st of each month", async () => {
  const env = await setup();
  await env.RECEIPTS.put("receipt/1/abc", new Uint8Array([1]).buffer, { metadata: { expense_id: 1 } });
  await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, cents, status) VALUES (1, 'upload', 100, 'approved')").run();
  await env.DB.prepare("INSERT INTO expense_files (expense_id, kv_key, content_type, bytes) VALUES (1, 'receipt/1/abc', 'application/pdf', 1)").run();
  await env.BACKUPS.put("snap/2020-01-01.json", "{}");
  await env.BACKUPS.put("snap/2020-01-02.json", "{}");
  // 2am in New York: too early
  assert.deepEqual(await maybeBackup(env, new Date("2026-12-26T07:00:00Z")), { skipped: "early" });
  const first = await maybeBackup(env, new Date("2026-12-26T09:00:00Z"));
  assert.equal(first.copied, 1);
  assert.equal(first.pruned, 1);
  assert.deepEqual(await maybeBackup(env, new Date("2026-12-26T09:15:00Z")), { skipped: "done" });
  const keys = [...env.BACKUPS._m.keys()].sort();
  assert.ok(keys.includes("snap/2020-01-01.json"), "the 1st of the month stays");
  assert.ok(!keys.includes("snap/2020-01-02.json"), "old daily one goes");
  assert.ok(keys.includes("receipt/1/abc"));
  const forced = await runBackup(env, { force: true });
  assert.equal(forced.copied, 0, "a receipt is copied once");
  const day = keys.find((k) => /^snap\/\d{4}-\d{2}-\d{2}\.json$/.test(k) && !k.startsWith("snap/2020"));
  const snap = JSON.parse(env.BACKUPS._m.get(day).v);
  assert.equal(snap.counts.members, 2);
  assert.ok((await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_backup_at'").first()).value);
  const cookie = await signIn(env, "admin@example.com");
  const admin = await (await call(env, "/admin", { cookie })).text();
  assert.match(admin, /Last backup/);
  assert.match(admin, /Download everything/);
  const dl = await call(env, `/admin/backups/${day.slice(5, 15)}.json`, { cookie });
  assert.equal(dl.status, 200);
  assert.equal(JSON.parse(await dl.text()).format, "bkia-finances-backup");
});

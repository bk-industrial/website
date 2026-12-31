// CORE tests: sign-in, access control, import, comparison, dashboard pages. Invented data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { makeEnv, decodeMime } from "./d1shim.mjs";
import worker from "../src/index.js";
import { applyImport, classifySheetRow, normDate, signedCents, processStaged } from "../src/import.js";
import { loadData, duesFor, compareFor, duesStatus, landlordFor, depositsFor, defaultPeriod } from "../src/views.js";
import { readFileSync } from "node:fs";
// Wording comes from text.json, which admins edit by hand, so tests read it from there instead of copying it.
const TEXT = JSON.parse(readFileSync(new URL("../src/text.json", import.meta.url), "utf8"));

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
  const before = env.__sent.length;
  await call(env, "/login", { method: "POST", form: { email } });
  assert.equal(env.__sent.length, before + 1, "a sign-in mail was sent");
  const text = env.__sent[env.__sent.length - 1].text;
  const t = text.match(/verify\?t=([a-f0-9]{64})/)[1];
  const res = await call(env, "/verify", { method: "POST", form: { t } });
  assert.equal(res.status, 303);
  const c = res.headers.get("set-cookie");
  assert.match(c, /HttpOnly; Secure; SameSite=Lax/);
  return c.split(";")[0];
}

const FIXTURE = {
  source: "test",
  members: [
    { name: "Test Member A", short: "Member A", email: "a@example.com", type: "full", dues: 750, pays_by: "amex_zelle", status: "active", deposit: 750, split_weight: 1, aliases: ["MEMBER A LLC"] },
    { name: "Test Member B", short: "Member B", email: "b@example.com", type: "flex", dues: "400", pays_by: "direct_ach", status: "active", deposit: 400 },
    { name: "Test Member C", short: "Member C", email: "c@example.com", type: "flex", dues: 300, pays_by: "sofi_zelle", status: "left", deposit: 300 },
    { name: "Test Member D", short: "Member D", type: "full", dues: 500, pays_by: "amex_zelle", status: "active" },
  ],
  expected: [
    { member: "Test Member A", period: "2026-11", amount: 750 },
    { member: "Member B", period: "2026-11", amount: 400 },
    { member: "Test Member D", period: "2026-11", amount: 500 },
    { member: "Test Member A", period: "2026-10", amount: 750 },
  ],
  ledger: [
    { date: "2026-10-30", period: "2026-11", kind: "dues", member: "Test Member A", amount: 700, account: "amex_business", source: "zelle_alert", ref: "t-a-nov-1" },
    { date: "2026-11-02", period: "2026-11", kind: "dues_offset", member: "Test Member A", amount: "50.00", account: "member_paid", source: "gabe", ref: "t-a-nov-2", confidence: "inferred" },
    { date: "2026-11-03", period: "2026-11", kind: "dues", member: "MEMBER A LLC", amount: 0.5, account: "sofi_personal", personal: true, ref: "t-a-nov-3" },
    { date: "2026-10-25", period: "2026-11", kind: "landlord_invoice", amount: 5000, suite: "332", invoice_no: "9001", line: "rent", account: "other", source: "invoice", ref: "inv-9001-rent" },
    { date: "2026-10-25", period: "2026-11", kind: "landlord_invoice", amount: 300, suite: "332", invoice_no: "9001", line: "electricity", source: "invoice", ref: "inv-9001-elec" },
    { date: "2026-11-12", period: "2026-11", kind: "landlord_payment", counterparty: "Landlord Co", amount: 5300, account: "sofi_personal", personal: 1, ref: "pay-nov" },
    { date: "2026-05-01", kind: "deposit_in", member: "Test Member A", amount: 750, account: "amex_business", ref: "dep-a" },
    { date: "2026-05-01", kind: "deposit_in", member: "Test Member C", amount: 300, account: "amex_business", ref: "dep-c" },
    { date: "2026-10-03", period: "2026-10", kind: "dues", member: "Test Member A", amount: 750, account: "amex_business", ref: "t-a-oct" },
    { date: "not a date", kind: "dues", member: "Test Member A", amount: 1 },
    { date: "2026-11-01", kind: "dues", member: "Nobody Known", amount: 1 },
    { date: "2026-11-01", kind: "teleport", amount: 1 },
    { date: "2026-11-01", kind: "dues", amount: -5 },
  ],
  sheet: {
    replace_from: "2026-01-01", synced_at: "2026-12-20T10:00:00Z",
    rows: [
      { date: "11/1/26", description: "November26 Rent", from: "Member A", to: "Gabe", method: "Zelle", amount: "700.50", category: "Rent" },
      { date: "11/1/26", description: "Nov26 Rent", from: "Member D", to: "Gabe", amount: "500", category: "Rent" },
      { date: "11/1/26", description: "nov 26 rent", from: "Someone Unknown", to: "Gabe", amount: "100" },
      { date: "11/12/26", description: "November26 Rent", from: "Gabe", to: "Stone Hill Holdings", amount: "-$5,300.00" },
      { date: "10/25/26", description: "Invoice 9001 Rent", from: "Stone Hill Holdings", to: "Gabe", amount: "-5000" },
      { date: "10/25/26", description: "Invoice 9001 Electricity", from: "Stone Hill Holdings", to: "Gabe", amount: "(310.00)" },
      { date: "5/1/26", description: "Deposit Member A", from: "Member A", to: "Gabe", amount: 750, category: "Deposit" },
      { date: "11/15/26", description: "Bookkeeping", from: "Gabe", to: "Gabe", amount: 20 },
      { date: "11/16/26", description: "Verizon internet", from: "Gabe", to: "Verizon", amount: -80.99 },
      { date: "11/17/26", description: "Glue", from: "Vendor", to: "Gabe", method: "Member CC", amount: -12 },
      { date: "13/45/26", description: "bad", amount: 1 },
    ],
  },
};

async function setup() {
  const env = makeEnv(SCHEMA);
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES (?)").bind("admin@example.com").run();
  const summary = await applyImport(env, structuredClone(FIXTURE), "test");
  return { env, summary };
}

test("helpers: dates and amounts", () => {
  assert.equal(normDate("11/1/26"), "2026-11-01");
  assert.equal(normDate("2026-02-30"), null);
  assert.equal(normDate("1/5/2026"), "2026-01-05");
  assert.equal(signedCents("($12.50)"), -1250);
  assert.equal(signedCents("-$1,234.56"), -123456);
  assert.equal(signedCents(80.99), 8099);
});

test("sheet row classification", () => {
  const match = (n) => ({ "member a": 1, "member b": 2 })[String(n || "").toLowerCase().trim()] ?? null;
  assert.deepEqual(classifySheetRow({ date: "11/1/26", description: "November26 Rent", from: "Member A", to: "Gabe" }, match), { kind: "dues", period: "2026-11", member_id: 1 });
  assert.equal(classifySheetRow({ date: "11/1/26", description: "Dec 26 rent", from: "Member B", to: "Gabe" }, match).period, "2026-12");
  assert.deepEqual(classifySheetRow({ date: "11/12/26", description: "November26 Rent", from: "Gabe", to: "Stone Hill Holdings" }, match), { kind: "landlord_payment", period: "2026-11", member_id: null });
  const inv = classifySheetRow({ date: "11/25/26", description: "Invoice 4512 Electricity", from: "Stone Hill Holdings" }, match);
  assert.equal(inv.kind, "landlord_invoice"); assert.equal(inv.period, "2026-12"); assert.equal(inv.line, "electricity"); assert.equal(inv.invoice_no, "4512");
  assert.equal(classifySheetRow({ date: "12/25/26", description: "Invoice 1 Rent", from: "Stone Hill Holdings" }, match).period, "2027-01");
  const dep = classifySheetRow({ date: "5/1/26", description: "Deposit - Member B", from: "Zelle", category: "Deposit" }, match);
  assert.equal(dep.kind, "deposit_in"); assert.equal(dep.member_id, 2);
  assert.equal(classifySheetRow({ date: "5/1/26", description: "BKIA Fund Coverage", from: "Gabe" }, match).kind, "internal");
  assert.equal(classifySheetRow({ date: "5/1/26", description: "Electricity & Internet", from: "Gabe" }, match).kind, "internal");
  assert.equal(classifySheetRow({ date: "5/1/26", description: "Verizon Fios", from: "Gabe" }, match).kind, "expense");
  assert.equal(classifySheetRow({ date: "5/1/26", description: "Screws", from: "Vendor", method: "Member CC" }, match).kind, "expense");
  assert.equal(classifySheetRow({ date: "5/1/26", description: "Pizza", from: "Gabe" }, match).kind, "other");
});

test("import applies valid rows, reports bad ones without member data, and records history", async () => {
  const { env, summary } = await setup();
  assert.deepEqual(summary.members, { inserted: 4, updated: 0 });
  assert.equal(summary.expected.upserted, 4);
  assert.equal(summary.ledger.inserted, 9);
  assert.equal(summary.sheet.inserted, 10);
  assert.equal(summary.sheet.kinds.dues, 3);
  assert.ok(summary.errors.some((e) => e.startsWith("ledger[9].date")));
  assert.ok(summary.errors.some((e) => e.startsWith("ledger[10].member")));
  assert.ok(summary.errors.some((e) => e.startsWith("ledger[11].kind")));
  assert.ok(summary.errors.some((e) => e.startsWith("ledger[12].amount")));
  assert.ok(summary.errors.some((e) => e.startsWith("sheet.rows[10].date")));
  for (const e of summary.errors) assert.doesNotMatch(e, /Test Member|Nobody|example\.com/);
  const a = await env.DB.prepare("SELECT * FROM members WHERE name = 'Test Member A'").first();
  assert.equal(a.dues_cents, 75000); assert.equal(a.aliases, "MEMBER A LLC"); assert.equal(a.email, "a@example.com");
  const personal = await env.DB.prepare("SELECT personal, member_id FROM ledger WHERE source_ref = 't-a-nov-3'").first();
  assert.equal(personal.personal, 1); assert.equal(personal.member_id, a.id);
  const dep = await env.DB.prepare("SELECT period FROM ledger WHERE source_ref = 'dep-a'").first();
  assert.equal(dep.period, "2026-05");
  const imp = await env.DB.prepare("SELECT COUNT(*) AS n, MAX(summary) AS s FROM imports").first();
  assert.equal(imp.n, 1); assert.match(imp.s, /"inserted":9/);
  assert.deepEqual(summary.recomputed, ["2026-11"], "landlord bill import recomputes that month's member invoice");
  assert.ok(await env.DB.prepare("SELECT period FROM member_invoices WHERE period = '2026-11'").first());
  const synced = await env.DB.prepare("SELECT value FROM settings WHERE key = 'sheet_synced_at'").first();
  assert.equal(synced.value, "2026-12-20T10:00:00Z");

  // round trip: same payload again changes nothing; a changed row updates; delete_refs removes
  const again = await applyImport(env, structuredClone(FIXTURE), "test");
  assert.deepEqual(again.members, { inserted: 0, updated: 4 });
  assert.equal(again.ledger.inserted, 0); assert.equal(again.ledger.skipped, 9); assert.equal(again.ledger.updated, 0);
  assert.equal(again.sheet.deleted, 10); assert.equal(again.sheet.inserted, 10);
  const upd = await applyImport(env, { ledger: [{ date: "2026-10-30", period: "2026-11", kind: "dues", member: "Test Member A", amount: 725, account: "amex_business", source: "zelle_alert", ref: "t-a-nov-1" }], delete_refs: ["t-a-oct", "missing-ref"] }, "test");
  assert.equal(upd.ledger.updated, 1); assert.equal(upd.ledger.deleted, 1);
  assert.ok(upd.errors.some((e) => e.startsWith("delete_refs[1]")));
  assert.equal((await env.DB.prepare("SELECT cents FROM ledger WHERE source_ref = 't-a-nov-1'").first()).cents, 72500);
  assert.equal(await env.DB.prepare("SELECT id FROM ledger WHERE source_ref = 't-a-oct'").first(), null);

  // bad shapes never throw
  const bad = await applyImport(env, ["nope"], "test");
  assert.equal(bad.errors.length, 1);
  const bad2 = await applyImport(env, { members: "x", sheet: { rows: [] } }, "test");
  assert.equal(bad2.errors.length, 2);
});

test("dues status rules", () => {
  const base = { period: "2026-11", today: "2026-12-21", paysBy: "amex_zelle" };
  assert.equal(duesStatus({ ...base, expected: 75000, received: 75000, lastDuesDate: "2026-10-30" }), "paid");
  assert.equal(duesStatus({ ...base, expected: 75000, received: 75000, lastDuesDate: "2026-11-06" }), "paid_late");
  assert.equal(duesStatus({ ...base, expected: 75000, received: 100 }), "partial");
  assert.equal(duesStatus({ ...base, expected: 75000, received: 0 }), "missing");
  assert.equal(duesStatus({ ...base, expected: 75000, received: 0, today: "2026-11-03" }), "due");
  assert.equal(duesStatus({ ...base, expected: 40000, received: 0, paysBy: "direct_ach" }), "unverified");
  assert.equal(duesStatus({ ...base, expected: 0, received: 0 }), "paused");
  assert.equal(duesStatus({ ...base, expected: null, received: 500 }), "not_expected");
});

test("dashboard numbers: dues, landlord, deposits keep personal separate", async () => {
  const { env } = await setup();
  const d = await loadData(env);
  assert.equal(defaultPeriod(d, "2026-12-21"), "2026-11");
  const du = duesFor(d, "2026-11", "2026-12-21");
  const byName = Object.fromEntries(du.rows.map((r) => [r.member.name, r]));
  assert.equal(byName["Test Member A"].received, 75050);
  assert.equal(byName["Test Member A"].status, "paid");
  assert.equal(byName["Test Member A"].inferred, true);
  assert.equal(byName["Test Member A"].personal, 50);
  assert.equal(byName["Test Member B"].status, "unverified");
  assert.equal(byName["Test Member D"].status, "missing");
  assert.equal(du.totals.business, 75000);
  assert.equal(du.totals.personal, 50);
  assert.equal(du.totals.missing, 50000);
  const land = landlordFor(d).find((x) => x.period === "2026-11");
  assert.equal(land.invoiced, 530000); assert.equal(land.paid, 530000); assert.equal(land.paidPersonal, 530000); assert.equal(land.late.length, 1);
  const dep = depositsFor(d);
  assert.equal(dep.held, 145000); // A 750 + C 300 from the ledger, B 400 from the roster (paid before the ledger starts)
  const c = dep.rows.find((r) => r.member.name === "Test Member C");
  assert.ok(c.flags.some((f) => /Left/.test(f[0])));
  const b = dep.rows.find((r) => r.member.name === "Test Member B");
  assert.ok(b.flags.some((f) => /roster amount/.test(f[0])));
});

test("compare vs sheet: agree, differ, only-in-sheet, only-in-dashboard", async () => {
  const { env } = await setup();
  const d = await loadData(env);
  const c = compareFor(d, "2026-11");
  const dues = Object.fromEntries(c.items.dues.map((i) => [i.label, i]));
  assert.equal(dues["Test Member A"].state, "agree"); // cash dues only: 700 + 0.50 personal = 700.50 in both (the sheet books cash, not offsets)
  assert.equal(dues["Test Member D"].state, "only_sheet");
  assert.equal(dues["Unmatched: Someone Unknown"].state, "only_sheet");
  const inv = Object.fromEntries(c.items.invoices.map((i) => [i.key, i]));
  assert.equal(inv["9001 · rent"].state, "agree");
  assert.equal(inv["9001 · electricity"].state, "differ");
  assert.equal(c.items.payments[0].state, "agree");
  // a dues row only the dashboard has
  await applyImport(env, { ledger: [{ date: "2026-11-02", kind: "dues", member: "Test Member B", amount: 400, account: "direct_ach", ref: "b-nov" }] }, "test");
  const c2 = compareFor(await loadData(env), "2026-11");
  assert.equal(c2.items.dues.find((i) => i.label === "Test Member B").state, "only_dash");
  const dep = compareFor(await loadData(env), "2026-05");
  assert.equal(dep.items.deposits.find((i) => i.label === "Deposit from Test Member A").state, "agree");
  assert.equal(dep.items.deposits.find((i) => i.label === "Deposit from Test Member C").state, "only_dash");
});

test("unauthenticated visitors get the sign-in page and nothing else", async () => {
  const { env } = await setup();
  for (const p of ["/", "/dues?m=2026-11", "/ledger", "/members/1", "/compare", "/import", "/admin", "/me", "/me/expenses", "/expenses", "/files/1", "/invoices", "/invoices/2026-11", "/nope"]) {
    const res = await call(env, p);
    assert.equal(res.status, 401, p);
    const html = await res.text();
    assert.match(html, /Email me a link/, p);
    assert.doesNotMatch(html, /Test Member|750|example\.com/, p);
  }
  const post = await call(env, "/ledger/new", { method: "POST", form: { date: "2026-11-01", kind: "dues", amount: "1" } });
  assert.equal(post.status, 401);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM ledger WHERE cents = 100").first()).n, 0);
  assert.equal(await (await call(env, "/healthz")).text(), "ok");
  assert.match(await (await call(env, "/robots.txt")).text(), /Disallow: \//);
  // POSTs from other sites are refused
  assert.equal((await call(env, "/login", { method: "POST", form: { email: "admin@example.com" }, origin: "https://evil.example" })).status, 403);
  assert.equal((await call(env, "/login", { method: "POST", form: { email: "admin@example.com" }, origin: null })).status, 403);
});

test("sign-in: links, unknown addresses, rate limit, one-time tokens", async () => {
  const { env } = await setup();
  // unknown address: same page, no mail
  const r = await call(env, "/login", { method: "POST", form: { email: "stranger@example.com" } });
  assert.match(await r.text(), /Check your email/);
  assert.equal(env.__sent.length, 0);
  // left member: no mail
  await call(env, "/login", { method: "POST", form: { email: "c@example.com" } });
  assert.equal(env.__sent.length, 0);
  // GET /verify doesn't consume the token
  await call(env, "/login", { method: "POST", form: { email: "Admin@Example.com" } });
  assert.equal(env.__sent.length, 1);
  const t = env.__sent[0].text.match(/verify\?t=([a-f0-9]{64})/)[1];
  assert.match(await (await call(env, `/verify?t=${t}`)).text(), /<button class="btn primary" type="submit">Sign in/);
  const ok = await call(env, "/verify", { method: "POST", form: { t } });
  assert.equal(ok.headers.get("location"), "/finances/");
  const again = await call(env, "/verify", { method: "POST", form: { t } });
  assert.equal(again.headers.get("location"), "/finances/login?e=1");
  // rate limit: at most 3 outstanding per 15 minutes
  for (let i = 0; i < 4; i++) await call(env, "/login", { method: "POST", form: { email: "a@example.com" } });
  assert.equal(env.__sent.length, 1 + 3);
  // session lengths
  const s = (await env.DB.prepare("SELECT role, expires_at FROM sessions").all()).results[0];
  assert.equal(s.role, "admin");
  assert.ok(Math.abs(s.expires_at - Date.now() - 14 * 86400000) < 60000);
});

test("members see only their own pages; admin pages and others' data are off limits", async () => {
  const { env } = await setup();
  const cookie = await signIn(env, "a@example.com");
  const s = await env.DB.prepare("SELECT role, member_id, expires_at FROM sessions").first();
  assert.equal(s.role, "member");
  assert.ok(Math.abs(s.expires_at - Date.now() - 30 * 86400000) < 60000);
  for (const p of ["/", "/dues", "/ledger", "/ledger/1", "/members", "/members/2", "/compare", "/import", "/admin", "/deposits", "/landlord", "/expenses", "/invoices", "/invoices/2026-11"]) {
    const res = await call(env, p, { cookie });
    assert.equal(res.status, 303, p);
    assert.equal(res.headers.get("location"), "/finances/me", p);
  }
  for (const [p, form] of [["/ledger/new", { date: "2026-11-01", kind: "dues", amount: "9.99" }], ["/admin/add", { email: "x@example.com" }], ["/members/2", { name: "Hacked", dues: "1" }], ["/import", { payload: "{}" }]]) {
    const res = await call(env, p, { method: "POST", form, cookie });
    assert.equal(res.status, 303, p);
  }
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM ledger WHERE cents = 999").first()).n, 0);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_emails").first()).n, 1);
  assert.equal((await env.DB.prepare("SELECT name FROM members WHERE id = 2").first()).name, "Test Member B");
  const me = await call(env, "/me", { cookie });
  assert.equal(me.status, 200);
  const html = await me.text();
  assert.doesNotMatch(html, /Test Member B|Test Member D|b@example\.com/);
  // sign out ends the session
  const out = await call(env, "/logout", { method: "POST", cookie });
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await call(env, "/me", { cookie })).status, 401);
});

test("admin pages render, escape names, and show personal money separately", async () => {
  const { env } = await setup();
  await applyImport(env, { members: [{ name: "<script>alert(1)</script>", dues: 1 }], expected: [{ member: "<script>alert(1)</script>", period: "2026-11", amount: 1 }] }, "test");
  const cookie = await signIn(env, "admin@example.com");
  for (const p of ["/", "/?m=2026-10", "/dues", "/dues?m=2026-10", "/landlord", "/deposits", "/compare", "/compare?m=2026-11", "/ledger", "/ledger?m=2026-11&kind=dues", "/ledger?member=none", "/ledger/new", "/ledger/1", "/members", "/members/1", "/import", "/admin", "/invoices", "/invoices/2026-11", "/expenses"]) {
    const res = await call(env, p, { cookie });
    assert.equal(res.status, 200, p);
    const html = await res.text();
    assert.doesNotMatch(html, /<script>alert/, p);
    assert.match(res.headers.get("cache-control"), /no-store/);
  }
  const ov = await (await call(env, "/?m=2026-11", { cookie })).text();
  assert.match(ov, /<h1>November 2026<\/h1>/);
  assert.match(ov, /Rent is paid\./);
  assert.ok(ov.includes(TEXT.home.needs_you), "Home shows the needs-you heading from text.json");
  assert.match(ov, /line(s)? differ(s)? from the sheet this month/);
  // Deposits: the "to check" number matches Home's card, and rows needing a check come before the folded rest.
  const depHtml = await (await call(env, "/deposits", { cookie })).text();
  const homeDep = (ov.match(/(\d+) deposits? needs? a check/) || [, "0"])[1];
  assert.ok(depHtml.includes(`<small>To check</small><b>${homeDep}</b>`), `deposits to check should be ${homeDep}`);
  const dues = await (await call(env, "/dues?m=2026-11", { cookie })).text();
  assert.match(dues, /No record yet \(pays by bank transfer\)/); // direct ACH with nothing seen
  assert.match(dues, /Gabe personal/); // personal-account flag still shows to admins
  assert.match(dues, /\$0\.50/);
  const cmp = await (await call(env, "/compare?m=2026-11", { cookie })).text();
  assert.match(cmp, /Sheet snapshot from Dec 20, 2026, 5:00 AM/);
  assert.match(cmp, /Only in sheet/);
  assert.match(cmp, /Dues by member/); // per-member checks against the sheet live here, not on Dues
  assert.match(cmp, /lines? (doesn|don)&#39;t match|lines? (doesn|don)'t match/);
  assert.ok(cmp.search(/t match</) < cmp.indexOf("<details><summary>All "), "lines that don't match come before the folded list");
  assert.equal((await call(env, "/ledger/99999", { cookie })).status, 404);
});

test("ledger and member forms: create, validate, edit, delete; expense entries are protected", async () => {
  const { env } = await setup();
  const cookie = await signIn(env, "admin@example.com");
  const bad = await call(env, "/ledger/new", { method: "POST", cookie, form: { date: "2026-11-40", kind: "dues", amount: "abc" } });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /Not saved/);
  const ok = await call(env, "/ledger/new", { method: "POST", cookie, form: { date: "2026-11-20", period: "2026-12", kind: "dues", member: "4", amount: "500", account: "amex_business", source: "manual", confidence: "confirmed", ref: "form-1" } });
  assert.equal(ok.status, 303);
  const row = await env.DB.prepare("SELECT * FROM ledger WHERE source_ref = 'form-1'").first();
  assert.equal(row.cents, 50000); assert.equal(row.period, "2026-12"); assert.equal(row.member_id, 4); assert.equal(row.personal, 0);
  const dup = await call(env, "/ledger/new", { method: "POST", cookie, form: { date: "2026-11-20", kind: "dues", amount: "1", ref: "form-1" } });
  assert.match(await dup.text(), /already uses that ref/);
  await call(env, `/ledger/${row.id}`, { method: "POST", cookie, form: { date: "2026-11-21", period: "2026-12", kind: "dues", member: "4", amount: "450", account: "sofi_personal", personal: "1", ref: "form-1" } });
  const edited = await env.DB.prepare("SELECT * FROM ledger WHERE id = ?").bind(row.id).first();
  assert.equal(edited.cents, 45000); assert.equal(edited.personal, 1);
  await call(env, `/ledger/${row.id}/delete`, { method: "POST", cookie, form: {} });
  assert.ok(await env.DB.prepare("SELECT id FROM ledger WHERE id = ?").bind(row.id).first(), "no confirm, no delete");
  await call(env, `/ledger/${row.id}/delete`, { method: "POST", cookie, form: { confirm: "yes" } });
  assert.equal(await env.DB.prepare("SELECT id FROM ledger WHERE id = ?").bind(row.id).first(), null);
  // expense-linked entry
  const ex = await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, cents, status) VALUES (1, 'admin', 1000, 'approved') RETURNING id").first();
  const lr = await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, cents, account, source, source_ref, expense_id) VALUES ('2026-11-05','2026-12','expense',1,1000,'member_paid','receipt',?,?) RETURNING id").bind(`expense:${ex.id}`, ex.id).first();
  assert.match(await (await call(env, `/ledger/${lr.id}`, { cookie })).text(), /comes from expense/);
  await call(env, `/ledger/${lr.id}/delete`, { method: "POST", cookie, form: { confirm: "yes" } });
  assert.ok(await env.DB.prepare("SELECT id FROM ledger WHERE id = ?").bind(lr.id).first());
  // members
  await call(env, "/members/new", { method: "POST", cookie, form: { name: "Test Member E", type: "flex", dues: "250" } });
  const e = await env.DB.prepare("SELECT * FROM members WHERE name = 'Test Member E'").first();
  assert.equal(e.dues_cents, 25000);
  await call(env, `/members/${e.id}`, { method: "POST", cookie, form: { name: "Test Member E", email: "E@Example.com", emails_extra: "e2@example.com\n\n", aliases: "E PAYER", type: "flex", dues: "260", pays_by: "sofi_zelle", status: "active", deposit: "260", split_weight: "0.5", sort: "3", notes: "" } });
  const e2 = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(e.id).first();
  assert.equal(e2.email, "e@example.com"); assert.equal(e2.emails_extra, "e2@example.com"); assert.equal(e2.split_weight, 0.5); assert.equal(e2.dues_cents, 26000);
  await call(env, `/members/${e.id}/fill`, { method: "POST", cookie, form: { from: "2026-11", to: "2027-01" } });
  await call(env, `/members/${e.id}/expected`, { method: "POST", cookie, form: { period: "2026-12", amount: "0", note: "paused" } });
  const exp = (await env.DB.prepare("SELECT period, cents FROM expected WHERE member_id = ? ORDER BY period").bind(e.id).all()).results;
  assert.deepEqual(exp, [{ period: "2026-11", cents: 26000 }, { period: "2026-12", cents: 0 }, { period: "2027-01", cents: 26000 }]);
  await call(env, `/members/${e.id}/expected`, { method: "POST", cookie, form: { period: "2027-01", amount: "" } });
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM expected WHERE member_id = ?").bind(e.id).first()).n, 2);
});

test("import page, staged imports via the scheduled handler, admin list", async () => {
  const { env } = await setup();
  const cookie = await signIn(env, "admin@example.com");
  const res = await call(env, "/import", { method: "POST", cookie, form: { payload: JSON.stringify({ ledger: [{ date: "2026-12-01", kind: "dues", member: "Test Member D", amount: 500, ref: "paste-1" }] }) } });
  const html = await res.text();
  assert.match(html, /ledger \+1 new/);
  const badJson = await (await call(env, "/import", { method: "POST", cookie, form: { payload: "{oops" } })).text();
  assert.match(badJson, /not valid JSON/);
  await env.DB.prepare("INSERT INTO staged_imports (payload) VALUES (?)").bind(JSON.stringify({ ledger: [{ date: "2026-12-02", kind: "dues", member: "Test Member A", amount: 750, ref: "staged-1" }] })).run();
  await env.DB.prepare("INSERT INTO staged_imports (payload) VALUES (?)").bind("not json").run();
  await worker.scheduled({}, env, mkCtx());
  const st = (await env.DB.prepare("SELECT processed_at, result FROM staged_imports ORDER BY id").all()).results;
  assert.ok(st.every((r) => r.processed_at));
  assert.match(st[0].result, /"inserted":1/);
  assert.match(st[1].result, /not valid JSON/);
  assert.ok(await env.DB.prepare("SELECT id FROM ledger WHERE source_ref = 'staged-1'").first());
  assert.equal(await processStaged(env), 0);
  assert.ok(await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_cron_at'").first());
  // admins: add, can't remove yourself
  await call(env, "/admin/add", { method: "POST", cookie, form: { email: "Second@Example.com" } });
  assert.ok(await env.DB.prepare("SELECT email FROM admin_emails WHERE email = 'second@example.com'").first());
  const self = await call(env, "/admin/remove", { method: "POST", cookie, form: { email: "admin@example.com" } });
  assert.equal(self.headers.get("location"), "/finances/admin?m=self");
  assert.ok(await env.DB.prepare("SELECT email FROM admin_emails WHERE email = 'admin@example.com'").first());
  await call(env, "/admin/remove", { method: "POST", cookie, form: { email: "second@example.com" } });
  assert.equal(await env.DB.prepare("SELECT email FROM admin_emails WHERE email = 'second@example.com'").first(), null);
});

test("big sheet snapshots insert in chunks and duplicate refs in one payload update once", async () => {
  const { env } = await setup();
  const rows = Array.from({ length: 53 }, (_, i) => ({ date: "12/1/26", description: "December26 Rent", from: i % 2 ? "Member A" : "Member D", to: "Gabe", amount: 1 }));
  const s = await applyImport(env, { sheet: { replace_from: "2026-12-01", rows } }, "test");
  assert.equal(s.sheet.inserted, 53);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sheet_rows WHERE period = '2026-12' AND kind = 'dues'").first()).n, 53);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sheet_rows WHERE row_date < '2026-12-01'").first()).n, 10, "older rows kept");
  const d = await applyImport(env, { ledger: [
    { date: "2026-12-01", kind: "dues", member: "Test Member D", amount: 10, ref: "dup" },
    { date: "2026-12-01", kind: "dues", member: "Test Member D", amount: 20, ref: "dup" },
  ] }, "test");
  assert.equal(d.ledger.inserted, 1); assert.equal(d.ledger.updated, 1);
  assert.equal((await env.DB.prepare("SELECT cents FROM ledger WHERE source_ref = 'dup'").first()).cents, 2000);
});

test("sign-in mail: sent from the mail. subdomain; a refused send shows on /admin, never to the person asking", async () => {
  const { env } = await setup();
  await call(env, "/login", { method: "POST", form: { email: "a@example.com" } });
  const m = env.__sent[env.__sent.length - 1];
  assert.deepEqual(m.from, { email: "finances@mail.bkindustrial.art", name: "BKIA Finances" });
  assert.equal(m.to, "a@example.com");
  assert.equal(m.subject, "Sign in to BKIA Finances");
  env.MAILER.failWith = "E_RECIPIENT_PLAN_RESTRICTED";
  const r = await call(env, "/login", { method: "POST", form: { email: "Admin@Example.com" } });
  assert.match(await r.text(), /If that address belongs to a BKIA member or admin, a sign-in link is on its way/, "same page either way");
  const f = (await env.DB.prepare("SELECT to_addr, code FROM mail_failures").all()).results;
  assert.deepEqual(f, [{ to_addr: "admin@example.com", code: "E_RECIPIENT_PLAN_RESTRICTED" }]);
  env.MAILER.failWith = null;
  const cookie = await signIn(env, "admin@example.com");
  const admin = await (await call(env, "/admin", { cookie })).text();
  assert.match(admin, /Email that didn&#39;t go out|Email that didn't go out/);
  assert.match(admin, /E_RECIPIENT_PLAN_RESTRICTED/);
  const home = await (await call(env, "/", { cookie })).text();
  assert.match(home, /1 email didn't go out in the last 30 days\./);
});

test("under the shop's address: links get /finances, old address forwards, cookie stays on /finances", async () => {
  const { env } = await setup();
  const cookie = await signIn(env, "admin@example.com");
  const html = await (await call(env, "/", { cookie })).text();
  assert.match(html, /href="\/finances\/dues/);
  assert.doesNotMatch(html, /href="\/(?!finances\/|\/)/, "no in-app link without the prefix");
  assert.match(html, /href="https:\/\/bkindustrial\.art\/images\/favicon\.png"/, "outside links untouched");
  // sign-in link in the mail points under the shop's address
  await call(env, "/login", { method: "POST", form: { email: "a@example.com" } });
  assert.match(env.__sent[env.__sent.length - 1].text, /https:\/\/shop\.bkindustrial\.art\/finances\/verify\?t=/);
  // the cookie is scoped to /finances
  await call(env, "/login", { method: "POST", form: { email: "admin@example.com" } });
  const t = env.__sent[env.__sent.length - 1].text.match(/verify\?t=([a-f0-9]{64})/)[1];
  const v = await call(env, "/verify", { method: "POST", form: { t } });
  assert.match(v.headers.get("set-cookie"), /Path=\/finances;/);
  // old address forwards with path and query; POST keeps its method
  const worker = (await import("../src/index.js")).default;
  const old = await worker.fetch(new Request("https://finances.bkindustrial.art/verify?t=abc"), env, { waitUntil() {} });
  assert.equal(old.status, 301);
  assert.equal(old.headers.get("location"), "https://shop.bkindustrial.art/finances/verify?t=abc");
  const oldPost = await worker.fetch(new Request("https://finances.bkindustrial.art/login", { method: "POST" }), env, { waitUntil() {} });
  assert.equal(oldPost.status, 308);
  // anything else on the shop's address is not ours
  const other = await worker.fetch(new Request("https://shop.bkindustrial.art/financesx"), env, { waitUntil() {} });
  assert.equal(other.status, 404);
});

// ---------------------------------------------------------------- redesign (Dec 27 2026): pages built around jobs
test("Home shows only what needs you, with names and the next act", async () => {
  const { env } = await setup();
  await applyImport(env, { members: [{ name: "Test Owner", type: "full", dues: 750, pays_by: "none", status: "active" }], expected: [{ member: "Test Owner", period: "2026-11", amount: 750 }] }, "test");
  await env.DB.prepare("INSERT INTO expenses (submitted_via, vendor, cents, status) VALUES ('upload', 'Glue shop', 1200, 'review')").run();
  await env.DB.prepare("INSERT INTO member_invoices (period, subject, body, lines_json, computed_at, status) VALUES ('2026-12', 's', 'b', '{}', '2026-11-25T00:00:00Z', 'computed')").run();
  await env.DB.prepare("INSERT INTO mail_failures (at, to_addr, subject, code) VALUES (?, 'x@example.com', 's', 'E')").bind(new Date().toISOString()).run();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('last_backup_at', ?)").bind(new Date(Date.now() - 3 * 864e5).toISOString()).run();
  const cookie = await signIn(env, "admin@example.com");
  let home = await (await call(env, "/?m=2026-11", { cookie })).text();
  assert.match(home, /<a href="\/finances\/" aria-current="page">Home<\/a>/);
  assert.match(home, /1 of 3 members have paid\. Rent is paid\./, "Gabe's own share isn't counted");
  assert.match(home, /1 expense is waiting for your review\./);
  assert.match(home, /2 members haven't paid, and it's past the 5th\./);
  assert.match(home, /Test Member D: \$500/);
  assert.match(home, /Test Member B: \$400 <span class="muted">no record yet/);
  assert.doesNotMatch(home, /Test Owner:/);
  assert.match(home, /The December 2026 invoice is ready to send to Jesse\./);
  assert.match(home, /href="\/finances\/invoices\/2026-12"/);
  assert.match(home, /1 email didn't go out in the last 30 days\./);
  assert.match(home, /The last backup was .*It's late\./);
  assert.match(home, /1 deposit needs a check\./);
  assert.match(home, /lines differ from the sheet this month/);
  assert.ok(home.indexOf("waiting for your review") < home.indexOf("differ from the sheet"), "the sheet card comes last");
  assert.match(home, /Dues in<\/a><\/dt><dd>\$750\.50<small>of \$1,650/);
  await env.DB.prepare("UPDATE member_invoices SET status = 'drafted' WHERE period = '2026-12'").run();
  home = await (await call(env, "/?m=2026-11", { cookie })).text();
  assert.match(home, /The December 2026 invoice is with Jesse for approval\./);
  await env.DB.prepare("UPDATE member_invoices SET status = 'sent' WHERE period = '2026-12'").run();
  assert.doesNotMatch(await (await call(env, "/?m=2026-11", { cookie })).text(), /December 2026 invoice/);

  const quiet = makeEnv(SCHEMA);
  await quiet.DB.prepare("INSERT INTO admin_emails (email) VALUES (?)").bind("admin@example.com").run();
  const c2 = await signIn(quiet, "admin@example.com");
  assert.match(await (await call(quiet, "/", { cookie: c2 })).text(), new RegExp(TEXT.home.nothing.replace(/[.?*+^$()|[\]\\]/g, "\\$&")));
});

test("Dues lists who hasn't paid first; paid and paused fold away; the sheet check moved to /compare", async () => {
  const { env } = await setup();
  await applyImport(env, { members: [{ name: "Test Owner", type: "full", dues: 750, pays_by: "none", status: "active" }, { name: "Test Pause", type: "flex", dues: 300, pays_by: "amex_zelle", status: "paused" }],
    expected: [{ member: "Test Owner", period: "2026-11", amount: 750 }, { member: "Test Pause", period: "2026-11", amount: 0 }] }, "test");
  const cookie = await signIn(env, "admin@example.com");
  const html = await (await call(env, "/dues?m=2026-11", { cookie })).text();
  assert.match(html, /aria-current="page">Dues</);
  assert.ok(html.includes(TEXT.dues.lead.replace("{paid}", "1").replace("{count}", "3").replace("{amount}", "$900")), "Dues lead from text.json");
  const at = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at("Not paid yet") < at("Test Member D") && at("Test Member D") < at("<summary>Paid (1)</summary>") && at("<summary>Paid (1)</summary>") < at("Test Member A"));
  assert.ok(at("Test Member D") < at("Test Member B"), "missing before no record yet");
  assert.match(html, /<summary>Paused \(1\)<\/summary>/);
  assert.match(html, /Not counted: Test Owner, Gabe's own share\./);
  assert.doesNotMatch(html, /Matches the sheet/);
  assert.match(html, /href="\/finances\/compare\?m=2026-11"/);
});

test("More lists the pages that aren't weekly jobs; members can't open it", async () => {
  const { env } = await setup();
  const cookie = await signIn(env, "admin@example.com");
  const more = await call(env, "/more", { cookie });
  assert.equal(more.status, 200);
  const html = await more.text();
  assert.match(html, /<a href="\/finances\/more" aria-current="page">More<\/a>/);
  for (const p of ["fund", "landlord", "deposits", "compare", "members", "ledger", "import", "admin"]) assert.match(html, new RegExp(`<li><a href="/finances/${p}"><b>`), p);
  assert.match(html, /Board update/);
  assert.match(html, /Admin and records/);
  const nav = html.slice(html.indexOf("<nav"), html.indexOf("</nav>"));
  assert.equal((nav.match(/<a /g) || []).length, 5, "five items in the admin nav");
  for (const p of ["/landlord", "/deposits", "/ledger", "/members", "/import", "/admin", "/compare", "/fund"]) {
    const page = await (await call(env, p, { cookie })).text();
    assert.match(page, /<p class="back"><a href="\/finances\/more">← More<\/a><\/p>/, p);
  }
  const member = await signIn(env, "a@example.com");
  const r = await call(env, "/more", { cookie: member });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/finances/me");
  const me = await (await call(env, "/me", { cookie: member })).text();
  assert.doesNotMatch(me, /href="\/finances\/more"/);
});

// Tests for src/invoices.js (MONEY agent). Invented people and numbers only.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./d1shim.mjs";
import { computeInvoice, recomputeInvoices, storeInvoice, invoicesRoute, validateRules } from "../src/invoices.js";
import { approveExpense, memberBalance } from "../src/expenses.js";

const SCHEMA = new URL("../schema.sql", import.meta.url).pathname;
const BASE = "https://finances.bkindustrial.art";
const ctx = { waitUntil() {} };
const admin = { email: "admin@example.com", role: "admin", memberId: null };
const P = "2027-01";

async function setup(rules) {
  const env = makeEnv(SCHEMA);
  const ins = (name, short, type, extra = {}) => env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status, split_weight, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(name, short, `${short.toLowerCase()}@example.com`, type, extra.dues ?? 75000, extra.pays_by || "amex_zelle", extra.status || "active", extra.weight ?? null, extra.sort ?? 0).run();
  await ins("Test Member A", "Alpha", "full", { sort: 1 });         // 1: has a receipt
  await ins("Test Member B", "Bravo", "full", { sort: 2 });         // 2: recurring offset
  await ins("Test Member C", "Charlie", "full", { sort: 3, status: "paused" }); // 3: paused
  await ins("Test Member D", "Delta", "full", { sort: 4, pays_by: "direct_ach" }); // 4: ACH
  await ins("Test Flex E", "Echo", "flex", { dues: 30000 });         // 5
  await ins("Test Flex F", "Foxtrot", "flex", { dues: 15000 });      // 6
  await ins("Test Gone G", "Golf", "full", { status: "left" });      // 7
  const L = (period, kind, extra = {}) => env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, cents, line, suite, invoice_no, counterparty, account, source_ref, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(extra.date || `${period}-01`, period, kind, extra.member ?? null, extra.cents, extra.line ?? null, extra.suite ?? null, extra.no ?? null, extra.cp ?? null, extra.account || "other", extra.ref ?? null, extra.note ?? null).run();
  await L(P, "landlord_invoice", { cents: 500000, line: "rent", suite: "332", no: "1001", cp: "Landlord" });
  await L(P, "landlord_invoice", { cents: 350000, line: "rent", suite: "338", no: "1002", cp: "Landlord" });
  await L(P, "landlord_invoice", { cents: 30000, line: "electricity", suite: "332", no: "1001" });
  await L(P, "landlord_invoice", { cents: 10000, line: "other", suite: "332", no: "1001", note: "Heating Cost" });
  await L(P, "landlord_invoice", { cents: 10000, line: "other", suite: "338", no: "1002", note: "Heating Cost" });
  await L("2026-12", "landlord_invoice", { cents: 20000, line: "electricity", suite: "332", no: "0999" });
  await L(P, "expense", { member: 1, cents: 6233, cp: "Hardware Store", account: "member_paid" });
  await L(P, "dues_offset", { member: 2, cents: 8099, note: "internet" });
  if (rules) await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('invoice_rules', ?)").bind(JSON.stringify(rules)).run();
  return { env, L };
}
const byName = (inv) => Object.fromEntries(inv.lines.members.map((m) => [m.name, m]));
const req = (method, path, fields) => new Request(BASE + path, method === "GET" ? {} : { method, headers: { origin: BASE }, body: new URLSearchParams(fields || {}) });
const route = (env, r, user = admin) => invoicesRoute(r, env, ctx, user, new URL(r.url));

test("baseline mode (since Jun 2026): $750 each minus receipts and offsets; paused owe nothing", async () => {
  const { env } = await setup({ pay_to: "the treasurer via Zelle", to: "members@example.com", signature: "Thanks,\nThe Board", carry_balance: "none" });
  const inv = await computeInvoice(env, P);
  const m = byName(inv);
  assert.deepEqual(Object.keys(m), ["Alpha", "Bravo", "Charlie", "Delta"], "full members only; flex and left members excluded");
  assert.equal(m.Alpha.due_cents, 75000 - 6233);
  assert.equal(m.Alpha.credits_cents, 6233);
  assert.equal(m.Bravo.due_cents, 75000 - 8099);
  assert.equal(m.Charlie.due_cents, 0);
  assert.equal(m.Charlie.source, "paused");
  assert.equal(m.Delta.due_cents, 75000);
  assert.equal(inv.lines.rent_cents, 850000);
  assert.equal(inv.lines.charges_total_cents, 225000);
  assert.equal(inv.lines.fund_covers_cents, 850000 - 225000);
  assert.equal(inv.lines.flex.intake_cents, 45000);
  assert.equal(inv.subject, "BKIA Invoice January 2027");
  assert.equal(inv.to, "members@example.com");
  const b = inv.body;
  assert.match(b, /Please send your payment to the treasurer via Zelle\. .*Please pay by January 1st\./);
  assert.match(b, /Electricity was \$300\.00 this month, 50% more than last month\./);
  assert.match(b, /BKIA Fund covers the other \$6,250\.00/);
  assert.match(b, /Heat was \$200\.00 this month\. It's paid from the BKIA Fund\./, "heat lines are a Fund cost, not charged to members");
  assert.match(b, /I received receipts from Alpha this month/);
  assert.match(b, /We have 1\.5 flex members that pay \$450\.00 each month\./);
  assert.match(b, /Alpha \.+ \$687\.67 {2}\(\$750\.00 monthly - \$62\.33 shop expenses\)/);
  assert.match(b, /Bravo \.+ \$669\.01 {2}\(\$750\.00 monthly - \$80\.99 paid for the shop\)/);
  assert.match(b, /Charlie \.+ \$0\.00 {2}\(paused\)/);
  assert.match(b, /Delta \.+ \$750\.00\n/);
  assert.match(b, /Thanks,\nThe Board$/);
  assert.doesNotMatch(b, /Echo|Golf/);
});

test("expected rows override the baseline; offsets from rules apply when no ledger row yet", async () => {
  const { env } = await setup({ carry_balance: "none", offsets: [{ member_id: 4, cents: 2500, label: "internet" }] });
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (1, ?, 70000), (3, ?, 75000)").bind(P, P).run();
  const m = byName(await computeInvoice(env, P));
  assert.equal(m.Alpha.charge_cents, 70000);
  assert.equal(m.Alpha.source, "expected");
  assert.equal(m.Charlie.charge_cents, 75000, "paused member with a positive expected row pays");
  assert.equal(m.Delta.due_cents, 75000 - 2500);
  assert.equal(m.Delta.offset_label, "internet");
});

test("split mode (legacy): rent lines split by space", async () => {
  const { env } = await setup({ mode: "split", carry_balance: "none", total_area_sqft: 3750 });
  await env.DB.prepare("UPDATE members SET split_weight = 50 WHERE id = 4").run();
  const inv = await computeInvoice(env, P);
  const m = byName(inv);
  // active: A,B,D (C paused). personal = 100+100+50 = 250, public = 3500, each gets public/3.
  const share = (w) => (w + 3500 / 3) / 3750;
  assert.equal(m.Alpha.charge_cents, Math.round(850000 * share(100)));
  assert.equal(m.Delta.charge_cents, Math.round(850000 * share(50)));
  assert.equal(m.Charlie.charge_cents, 0);
  assert.match(inv.body, /split by space among 3 members/);
});

test("carry: earlier balances fold in, except direct-ACH members; credit_only keeps only credits", async () => {
  const { env, L } = await setup();
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (1,'2026-12',75000),(2,'2026-12',75000),(4,'2026-12',75000)").run();
  await L("2026-12", "dues", { member: 1, cents: 50000 });   // A short by 250
  await L("2026-12", "dues", { member: 2, cents: 80000 });   // B overpaid 50
  const m = byName(await computeInvoice(env, P));
  assert.equal(m.Alpha.carry_cents, 25000);
  assert.equal(m.Alpha.due_cents, 75000 - 6233 + 25000);
  assert.equal(m.Bravo.carry_cents, -5000);
  assert.equal(m.Delta.carry_cents, 0, "direct ACH is never carried (payments unverified)");
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('invoice_rules', ?)").bind(JSON.stringify({ carry_balance: "credit_only" })).run();
  const m2 = byName(await computeInvoice(env, P));
  assert.equal(m2.Alpha.carry_cents, 0);
  assert.equal(m2.Bravo.carry_cents, -5000);
});

test("store/recompute: drafted and sent invoices are kept unless forced; memberBalance uses the invoice charge", async () => {
  const { env } = await setup({ carry_balance: "none" });
  assert.deepEqual(await recomputeInvoices(env), [{ period: "2026-12", skipped: false }, { period: P, skipped: false }]);
  let row = await env.DB.prepare("SELECT * FROM member_invoices WHERE period = ?").bind(P).first();
  assert.equal(row.status, "computed");
  assert.equal(JSON.parse(row.lines_json).members.length, 4);
  await env.DB.prepare("UPDATE member_invoices SET status = 'drafted' WHERE period = ?").bind(P).run();
  await env.DB.prepare("UPDATE ledger SET cents = 1 WHERE kind = 'expense'").run();
  assert.deepEqual((await recomputeInvoices(env)).map((x) => x.period), ["2026-12"], "drafted month skipped");
  assert.deepEqual(await recomputeInvoices(env, P), [{ period: P, skipped: true }]);
  assert.match((await env.DB.prepare("SELECT body FROM member_invoices WHERE period = ?").bind(P).first()).body, /\$687\.67/);
  await storeInvoice(env, P, { force: true });
  row = await env.DB.prepare("SELECT * FROM member_invoices WHERE period = ?").bind(P).first();
  assert.equal(row.status, "drafted", "forced recompute keeps the status");
  assert.equal(JSON.parse(row.lines_json).recomputed_after, "drafted");
  assert.match(row.body, /\$749\.99/);
  const bal = await memberBalance(env, 1, P);
  assert.deepEqual(bal.rows.map((r) => [r.period, r.owed, r.credits]), [["2026-12", 75000, 0], [P, 75000, 1]]);
});

test("approving an expense recomputes an open invoice", async () => {
  const { env } = await setup({ carry_balance: "none" });
  await storeInvoice(env, P);
  const r = await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, cents, category, purchase_date, vendor, status) VALUES (4, 'upload', 1000, 'operating', '2027-01-03', 'Store', 'review')").run();
  const period = await approveExpense(env, r.meta.last_row_id, { by: "admin@example.com" });
  assert.equal(period, P);
  const lines = JSON.parse((await env.DB.prepare("SELECT lines_json FROM member_invoices").first()).lines_json);
  assert.equal(lines.members.find((x) => x.member_id === 4).due_cents, 74000);
});

test("rules validation", () => {
  assert.ok(validateRules({ baseline_cents: 80000 }).rules);
  assert.match(validateRules({ nope: 1 }).error, /Unknown setting/);
  assert.match(validateRules({ baseline_cents: "750" }).error, /wrong type/);
  assert.match(validateRules({ offsets: [{ member_id: "x", cents: 1 }] }).error, /wrong type/);
  assert.match(validateRules([]).error, /JSON object/);
});

test("pages: list, detail with email text, json, status, note, rules; members are redirected", async () => {
  const { env } = await setup({ carry_balance: "none", to: "members@example.com" });
  await storeInvoice(env, P);
  let r = await route(env, req("GET", "/invoices"));
  let html = await r.text();
  assert.match(html, /January 2027/);
  assert.match(html, /\$9,000\.00/, "landlord total includes rent, electricity and heat");
  r = await route(env, req("GET", `/invoices/${P}`));
  html = await r.text();
  assert.match(html, /<pre class="inv" id="inv">/);
  assert.match(html, /Alpha \.+ \$687\.67/);
  assert.match(html, /Mark drafted/);
  r = await route(env, req("GET", `/invoices/${P}.json`));
  const j = await r.json();
  assert.equal(j.subject, "BKIA Invoice January 2027");
  assert.equal(j.to, "members@example.com");
  assert.equal(j.lines.length, 4);
  r = await route(env, req("POST", `/invoices/${P}/status`, { status: "drafted" }));
  assert.equal(r.status, 303);
  assert.equal((await env.DB.prepare("SELECT status FROM member_invoices").first()).status, "drafted");
  assert.ok((await env.DB.prepare("SELECT drafted_at FROM member_invoices").first()).drafted_at);
  await route(env, req("POST", `/invoices/${P}/status`, { status: "computed" }));
  await route(env, req("POST", `/invoices/${P}/note`, { note: "The door lock is fixed." }));
  assert.match((await env.DB.prepare("SELECT body FROM member_invoices").first()).body, /  - The door lock is fixed\./);
  r = await route(env, req("POST", "/invoices/rules", { rules: "{bad json" }));
  assert.equal(r.status, 200);
  assert.match(await r.text(), /valid JSON/);
  r = await route(env, req("POST", "/invoices/rules", { rules: JSON.stringify({ baseline_cents: 80000, carry_balance: "none" }) }));
  assert.equal(r.status, 303);
  assert.match((await env.DB.prepare("SELECT body FROM member_invoices").first()).body, /Delta \.+ \$800\.00/);
  r = await route(env, req("POST", "/invoices/compute", { period: "2027-02" }));
  assert.equal(r.headers.get("location"), "/invoices/2027-02");
  assert.match((await env.DB.prepare("SELECT body FROM member_invoices WHERE period = '2027-02'").first()).body, /aren't in yet/);
  // cross-site POSTs and members
  r = await invoicesRoute(new Request(BASE + `/invoices/${P}/recompute`, { method: "POST", headers: { origin: "https://evil.example" } }), env, ctx, admin, new URL(BASE + `/invoices/${P}/recompute`));
  assert.equal(r.status, 403);
  r = await route(env, req("GET", `/invoices/${P}.json`), { email: "alpha@example.com", role: "member", memberId: 1 });
  assert.equal(r.headers.get("location"), "/me");
  assert.equal(await route(env, req("GET", "/invoices/nothing-here")), null);
});

test("HTML email: Jesse's layout with the split table, Owed in bold, stored for the routine", async () => {
  const { env } = await setup({ carry_balance: "none", pay_to: "the treasurer via Zelle to pay@example.com", ledger_link: "Shop Cost", ledger_url: "https://example.com/sheet", signature: "Thanks,\nThe Board" });
  const inv = await computeInvoice(env, P);
  const h = inv.html;
  assert.match(h, /See the table below for this month's shop invoice\. You may always take a look at the ledger directly: <a href="https:\/\/example\.com\/sheet">Shop Cost<\/a>\./);
  assert.match(h, /<b><a href="mailto:pay@example\.com">pay@example\.com<\/a><\/b>/);
  assert.match(h, /Your payment is on the last line <b>in bold<\/b>\. Please pay by January 1st\./);
  assert.match(h, /<li style="margin-left:15px">Heat was \$200\.00 this month\./);
  for (const r of ["Personal Space (sq ft)", "Paid", "Received", "Personal %", "Baseline Payment", "Split (of &#39;All&#39; Costs)", "Owed"]) assert.ok(h.includes(`>${r}</td>`), r);
  assert.ok(h.indexOf(">Alpha<") < h.indexOf(">Bravo<"), "members are columns, in roster order");
  assert.match(h, /font-weight:bold">-\$687\.67<\/td>/, "Alpha owes 687.67, bold and negative like the sheet");
  assert.match(h, /font-weight:bold">-\$669\.01<\/td>/);
  assert.match(h, />\$80\.99<\/td>/, "Bravo's internet shows as Paid");
  assert.match(h, />2\.67%<\/td>/);
  assert.match(h, /-\$750\.00<\/td>/);
  assert.match(h, /<div>Thanks,<\/div><div>The Board<\/div>/);
  assert.doesNotMatch(h, /Echo|Golf/);
  const { validateRules: v } = await import("../src/invoices.js");
  assert.ok(v({ ledger_url: "javascript:alert(1)" }).error, "only https sheet links");
  await storeInvoice(env, P);
  const row = await env.DB.prepare("SELECT html_body FROM member_invoices WHERE period = ?").bind(P).first();
  assert.equal(row.html_body, inv.html, "stored as computed");
  assert.match(row.html_body, /Split Table:/);
});

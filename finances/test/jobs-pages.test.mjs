// The member home, Expenses and Invoice pages lead with the one answer each person comes for (redesign, Dec 27 2026).
// Invented people, example.com addresses and made-up numbers only.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./d1shim.mjs";
import { expensesRoute } from "../src/expenses.js";
import { invoicesRoute, storeInvoice } from "../src/invoices.js";

const SCHEMA = new URL("../schema.sql", import.meta.url).pathname;
const BASE = "https://finances.bkindustrial.art";
const ctx = { waitUntil() {} };
const P = "2027-01";
const admin = { email: "admin@example.com", role: "admin", memberId: null };
const memberA = { email: "a@example.com", role: "member", memberId: 1 };

async function setup() {
  const env = makeEnv(SCHEMA);
  const ins = (name, short, email, extra = {}) => env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status, sort) VALUES (?, ?, ?, 'full', 75000, ?, 'active', ?)")
    .bind(name, short, email, extra.pays_by || "amex_zelle", extra.sort || 0).run();
  await ins("Test Member A", "Alpha", "a@example.com", { sort: 1 });
  await ins("Test Member B", "Bravo", "b@example.com", { sort: 2, pays_by: "direct_ach" });
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('invoice_rules', ?)").bind(JSON.stringify({ carry_balance: "none", pay_to: "Zelle pay@example.com" })).run();
  await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, cents, line, suite, invoice_no, account, source_ref) VALUES (?, ?, 'landlord_invoice', ?, 'rent', '332', '1', 'other', ?)")
    .bind("2026-12-24", P, 150000, "ll-jan").run();
  return env;
}
const get = (path) => new Request(BASE + path);
const post = (path, fields) => new Request(BASE + path, { method: "POST", headers: { origin: BASE }, body: new URLSearchParams(fields) });
const expenses = (env, r, user) => expensesRoute(r, env, ctx, user, new URL(r.url));
const invoices = (env, r, user = admin) => invoicesRoute(r, env, ctx, user, new URL(r.url));
const addExpense = (env, vendor, status, created, extra = {}) => env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, from_email, sender_verified, vendor, description, purchase_date, cents, category, status, period, created_at) VALUES (?, 'upload', 'a@example.com', 1, ?, 'For the shop', '2026-12-20', ?, 'shop_project', ?, ?, ?)")
  .bind("member" in extra ? extra.member : 1, vendor, extra.cents ?? 2500, status, extra.period ?? null, created).run();
const leadText = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("member home says what they owe for the newest sent invoice, how to pay, then that they're paid up", async () => {
  const env = await setup();
  await storeInvoice(env, P);
  // Worked out but not sent yet (still with Jesse): members don't see that amount.
  let html = await (await expenses(env, get("/me"), memberA)).text();
  assert.doesNotMatch(html, /for January 2027/, "an invoice that hasn't gone out isn't shown to members");
  await invoices(env, post(`/invoices/${P}/status`, { status: "sent" }));
  html = await (await expenses(env, get("/me"), memberA)).text();
  assert.match(html, /You owe <b>\$750<\/b> for January 2027\./);
  assert.match(html, /Send it to Zelle pay@example\.com by January 1\./, "the pay-to line comes from the invoice rules");
  assert.match(html, /<a class="btn primary" href="\/expense">Submit an expense<\/a>/);
  assert.match(html, /<details><summary>All months<\/summary>/);
  assert.ok(html.indexOf("You owe") < html.indexOf("All months"), "the answer comes before the month table");
  // A payment for January after the invoice went out
  await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, cents, account, source_ref) VALUES ('2027-01-01', ?, 'dues', 1, 75000, 'amex_business', 'pay-a')").bind(P).run();
  html = await (await expenses(env, get("/me"), memberA)).text();
  assert.match(html, /You're paid up through January 2027\./);
  assert.match(html, /Payments go to Zelle pay@example\.com\./);
  assert.doesNotMatch(html, /You owe/);
});

test("member home without an invoice uses expected dues less credits; direct ACH members get the bank note", async () => {
  const env = await setup();
  const now = new Date().toLocaleString("en-CA", { timeZone: "America/New_York" }).slice(0, 7);
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (1, ?, 75000), (2, ?, 75000)").bind(now, now).run();
  await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, cents, account, source_ref) VALUES (?, ?, 'expense', 1, 5000, 'member_paid', 'exp-a')").bind(`${now}-02`, now).run();
  let html = await (await expenses(env, get("/me"), memberA)).text();
  assert.match(html, /You owe <b>\$700<\/b> for [A-Z][a-z]+ \d{4}\./);
  html = await (await expenses(env, get("/me"), { email: "b@example.com", role: "member", memberId: 2 })).text();
  assert.match(html, /You owe <b>\$750<\/b>/);
  assert.match(html, /direct bank transfer/);
  assert.doesNotMatch(html, /Send it to/);
});

test("member home shows their three newest expenses with plain statuses, and admins can still preview a member", async () => {
  const env = await setup();
  await addExpense(env, "Oldest Store", "approved", "2026-12-01T10:00:00Z", { period: "2026-12" });
  await addExpense(env, "Lumber Yard", "approved", "2026-12-05T10:00:00Z", { period: "2027-01" });
  await addExpense(env, "Glue Shop", "review", "2026-12-06T10:00:00Z");
  await addExpense(env, "Snack Bar", "rejected", "2026-12-07T10:00:00Z");
  await addExpense(env, "Other Member Store", "review", "2026-12-08T10:00:00Z", { member: 2 });
  const html = await (await expenses(env, get("/me"), memberA)).text();
  assert.match(html, /Snack Bar.*not approved/);
  assert.match(html, /Glue Shop.*waiting/);
  assert.match(html, /Lumber Yard.*credited to January 2027/);
  assert.doesNotMatch(html, /Oldest Store/, "only the three newest");
  assert.doesNotMatch(html, /Other Member Store/);
  assert.ok(html.indexOf("Snack Bar") < html.indexOf("Glue Shop"), "newest first");
  assert.match(html, /href="\/me\/expenses">See all your expenses/);
  // admin preview
  let r = await expenses(env, get("/me"), admin);
  assert.match(await r.text(), /Pick a member/);
  r = await expenses(env, get("/me?member=1"), admin);
  const prev = await r.text();
  assert.match(prev, /<h1>Test Member A<\/h1>/);
  assert.match(prev, /Snack Bar/);
});

test("Expenses leads with how many wait, a one-tap Approve per card, and folds everything else", async () => {
  const env = await setup();
  let html = await (await expenses(env, get("/expenses"), admin)).text();
  assert.match(leadText(html), /Expenses Nothing to review\./);
  await addExpense(env, "Hardware Store", "review", "2026-12-06T10:00:00Z", { cents: 12000 });
  await addExpense(env, "No Name Yet", "review", "2026-12-07T10:00:00Z", { member: null });
  html = await (await expenses(env, get("/expenses"), admin)).text();
  assert.match(leadText(html), /Expenses 2 waiting for you\./);
  const first = html.indexOf("2 waiting for you");
  for (const s of ["<summary>Credits by member</summary>", "<summary>Record an expense</summary>", "<summary>History</summary>", "<summary>Automatic approval</summary>"]) {
    assert.ok(html.indexOf(s) > first, `${s} folds below the queue`);
  }
  assert.ok(html.indexOf("Hardware Store") < html.indexOf("<summary>Credits by member"), "cards come first");
  // known member and amount: one primary Approve with the values carried along
  const card = html.slice(html.indexOf('id="e1"'), html.indexOf('id="e2"'));
  assert.match(card, /<input type="hidden" name="amount" value="120\.00"><input type="hidden" name="category" value="shop_project">/);
  assert.match(card, /<button class="btn primary" type="submit">Approve<\/button><\/form>\n<details><summary>Change something first<\/summary>/);
  // unknown member: the full form, no quick approve
  const card2 = html.slice(html.indexOf('id="e2"'));
  assert.doesNotMatch(card2, /type="hidden" name="member_id"/);
  const r = await expenses(env, post("/expenses/1/approve", { member_id: "1", amount: "120.00", category: "shop_project", period: "", date: "2026-12-20", vendor: "Hardware Store" }), admin);
  assert.equal(r.status, 303);
  assert.equal((await env.DB.prepare("SELECT status FROM expenses WHERE id = 1").first()).status, "approved");
  html = await (await expenses(env, get("/expenses?auto=saved"), admin)).text();
  assert.match(html, /<details open><summary>Automatic approval<\/summary>/, "the saved banner stays in view");
});

test("Invoice leads with the newest month's steps and its one next act; past months fold", async () => {
  const env = await setup();
  await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, cents, line, suite, invoice_no, account, source_ref) VALUES ('2026-11-24', '2026-12', 'landlord_invoice', 150000, 'rent', '332', '0', 'other', 'll-dec')").run();
  await storeInvoice(env, "2026-12");
  let html = await (await invoices(env, get("/invoices"))).text();
  assert.match(html, /The January 2027 bills are in\. Work out the invoice next\./);
  assert.match(html, /action="\/invoices\/2027-01\/recompute"><button class="btn primary" type="submit">Work out January's invoice/);
  assert.match(html, /<details><summary>Past months \(1\)<\/summary>/);
  await storeInvoice(env, P);
  html = await (await invoices(env, get("/invoices"))).text();
  assert.match(html, /January 2027 is worked out and ready to send to Jesse\./);
  assert.match(html, /href="\/invoices\/2027-01">Open January's invoice<\/a>/);
  const steps = (html.match(/<li style="display:flex[\s\S]*?<\/li>/g) || []).map(leadText).map((s) => s.trim());
  assert.deepEqual(steps, ["✓ Bills in done", "✓ Worked out done", "→ Sent to Jesse next", "○ Approved not yet", "○ Sent to members not yet"]);
  await invoices(env, post(`/invoices/${P}/status`, { status: "drafted" }));
  html = await (await invoices(env, get("/invoices"))).text();
  assert.match(html, /January 2027 is with Jesse for approval\./);
  assert.match(leadText(html), /✓ Sent to Jesse done → Approved next ○ Sent to members not yet/, "approval isn't claimed");
  await invoices(env, post(`/invoices/${P}/status`, { status: "sent" }));
  html = await (await invoices(env, get(`/invoices/${P}`))).text();
  assert.match(html, /January 2027 went out to members\./, "the month page leads with one sentence too");
  html = await (await invoices(env, get("/invoices"))).text();
  assert.match(leadText(html), /✓ Approved done ✓ Sent to members done/);
});

test("member home lists credits booked from the sheet when there are few form expenses", async () => {
  const env = await setup();
  await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, counterparty, cents, account, source_ref) VALUES ('2026-11-03', '2026-11', 'expense', 1, 'Test Hardware', 4200, 'member_paid', 'sheet-x')").run();
  const html = await (await expenses(env, get("/me"), memberA)).text();
  assert.match(html, /Test Hardware.*\$42.*credited to November 2026/);
});

test("invoice pages say what comes next, and an admin previewing a member is told so", async () => {
  const env = await setup();
  await storeInvoice(env, P);
  await invoices(env, post(`/invoices/${P}/status`, { status: "drafted" }));
  for (const path of ["/invoices", `/invoices/${P}`]) {
    const html = await (await invoices(env, get(path))).text();
    assert.match(html, /With Jesse since [A-Z][a-z]{2} \d{1,2}, \d{4}/, path);
    assert.doesNotMatch(html, /\d{4}-\d\d-\d\dT\d\d:\d\d/, `${path} shows no raw timestamps`);
  }
  const detail = await (await invoices(env, get(`/invoices/${P}`))).text();
  assert.ok(detail.indexOf("Approved") < detail.indexOf("<details><summary>Charges, credits"), "steps before the wide table");
  assert.match(detail, /<details><summary>Actions<\/summary>/);
  const preview = await (await expenses(env, get("/me?member=1"), { email: "admin@example.com", role: "admin" })).text();
  assert.match(preview, /page as they see it/);
});

import { mount, navFor } from "../src/index.js";
test("the menu marks the section a page belongs to, also on pages that don't say", async () => {
  assert.equal(navFor("/expenses/12"), "/expenses");
  assert.equal(navFor("/invoices/2027-01"), "/invoices");
  assert.equal(navFor("/ledger"), "/more");
  assert.equal(navFor("/me/expenses"), "/me/expenses");
  assert.equal(navFor("/"), "/");
  const env = await setup();
  const html = await (await mount(await expenses(env, get("/expenses"), admin), "/expenses")).text();
  assert.match(html, /<a href="\/finances\/expenses" aria-current="page">/);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
});

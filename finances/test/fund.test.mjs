import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./d1shim.mjs";
import { applyImport } from "../src/import.js";
import { loadData, fundFor, fundSeries, costSplitPeriod } from "../src/views.js";
import worker from "../src/index.js";

test("cost split periods run from the 3rd to the 2nd", () => {
  assert.equal(costSplitPeriod("2026-12-02"), "2026-12");
  assert.equal(costSplitPeriod("2026-12-03"), "2027-01");
  assert.equal(costSplitPeriod("2026-11-30"), "2026-12");
});

const SCHEMA = new URL("../schema.sql", import.meta.url).pathname;
async function fundEnv() {
  const env = makeEnv(SCHEMA);
  const full = (n) => ({ name: `Full ${n}`, short: `F${n}`, type: "full", dues: 750, pays_by: "amex_zelle", status: "active" });
  await applyImport(env, {
    members: [full(1), full(2), { name: "Flex A", short: "FA", type: "flex", dues: 300, pays_by: "amex_zelle", status: "active" }],
    expected: [{ member: "Full 1", period: "2027-01", amount: 750 }, { member: "Full 2", period: "2027-01", amount: 750 }, { member: "Flex A", period: "2027-01", amount: 300 }],
    ledger: [
      { date: "2026-12-25", period: "2027-01", kind: "landlord_invoice", amount: 1600, line: "rent", ref: "r" },
      { date: "2026-12-25", period: "2027-01", kind: "landlord_invoice", amount: 100, line: "electricity", ref: "e" },
      { date: "2027-01-01", period: "2027-01", kind: "dues_offset", member: "Full 1", amount: 20, account: "member_paid", ref: "o" },
      { date: "2027-01-02", period: "2027-01", kind: "dues", member: "Flex A", amount: 300, account: "amex_business", ref: "d" },
      { date: "2026-12-10", period: "2026-12", kind: "expense", counterparty: "Shop store", amount: 30, account: "other", ref: "p1" },
      { date: "2027-01-05", period: "2027-01", kind: "expense", counterparty: "Later store", amount: 99, account: "other", ref: "p2" },
    ],
    sheet: { replace_from: "2026-12-01", rows: [
      { date: "2027-01-02", description: "Bookkeeping", from: "Gabe", to: "BKIA Fund", amount: 300, category: "Transfer" },
      { date: "2027-01-01", description: "BKIA Fund Coverage", from: "BKIA Fund", to: "Gabe", amount: 130, category: "Transfer" },
      { date: "2027-01-01", description: "December26 electricity & internet", from: "BKIA Fund", to: "Gabe", amount: 120, category: "Transfer" },
    ] },
  }, "test");
  return env;
}

test("fund follows the sheet: rent gap, electricity, internet, credits, purchases by cost split period", async () => {
  const env = await fundEnv();

  const f = fundFor(await loadData(env), "2027-01");
  assert.equal(f.rentGap, 10000);           // 1600 - 2 x 750
  assert.equal(f.shopPurchases, 3000);      // Dec 10 purchase falls in January's period; Jan 5 one doesn't
  assert.equal(f.out, 10000 + 10000 + 2000 + 3000);
  assert.equal(f.sheetIn, 30000);
  assert.equal(f.sheetOut, 25000);
  assert.equal(f.net, f.sheetNet);
});

// Board update (Dec 27 2026): the big number is the all-time balance the board quotes, not one month's change.
test("Board update shows the all-time Fund balance and a block to copy for the board", async () => {
  const env = await fundEnv();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('fund_opening', ?)").bind(JSON.stringify({ cents: 1000000, as_of: "2026-12-01", note: "test" })).run();
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  const series = fundSeries(await loadData(env), { cents: 1000000 });
  assert.equal(series[series.length - 1].running, 1005000); // opening + January's 300 in less 250 out
  const BASE = "https://shop.bkindustrial.art/finances";
  const ctx = { p: [], waitUntil(x) { this.p.push(x); }, passThroughOnException() {} };
  const post = (path, body) => worker.fetch(new Request(BASE + path, { method: "POST", headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual" }), env, ctx);
  await post("/login", "email=admin%40example.com");
  await Promise.all(ctx.p);
  const tok = env.__sent[env.__sent.length - 1].text.match(/verify\?t=([a-f0-9]{64})/)[1];
  const cookie = (await post("/verify", `t=${tok}`)).headers.get("set-cookie").split(";")[0];
  const html = await (await worker.fetch(new Request(BASE + "/fund", { headers: { cookie } }), env, ctx)).text();
  assert.match(html, /<h1>Board update<\/h1>/);
  assert.match(html, /<div class="big">\$10,050<\/div>/);
  assert.match(html, /In January 2027, flex dues brought in \$300 and the Fund paid out \$250\./);
  const copy = html.match(/<textarea id="copy" class="copy" rows="\d+" readonly>([^<]*)<\/textarea>/)[1];
  assert.match(copy, /^BKIA Fund balance: \$10,050 \(after January 2027\)\n/);
  assert.match(copy, /January 2027: flex dues in \$300, paid out \$250/);
  assert.match(copy, /Shop spending: \$30/);
  assert.match(html, /The sheet&#39;s balance is \$10,050\.|The sheet's balance is \$10,050\./);
  assert.match(html, /<summary>Month by month<\/summary>/);
  assert.match(html, /<button class="btn primary" type="button" onclick="navigator.clipboard.writeText[^"]*">Copy<\/button>/);
  assert.doesNotMatch(html, /Sheet in|Sheet out/);
  // Next month's landlord bill arrives before its dues are set: the headline stays on the current month.
  await env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, cents, account, line, source_ref) VALUES ('2027-01-25', '2027-02', 'landlord_invoice', 160000, 'other', 'rent', 'r2')").run();
  const later = await (await worker.fetch(new Request(BASE + "/fund", { headers: { cookie } }), env, ctx)).text();
  assert.match(later, /<div class="big">\$10,050<\/div>/, "a month whose dues aren't in yet doesn't move the headline");
  assert.match(later, /BKIA Fund balance: \$10,050 \(after January 2027\)/);
  const home = await (await worker.fetch(new Request(BASE + "/", { headers: { cookie } }), env, ctx)).text();
  assert.match(home, /\$10,050/);
});

import { duesSplit } from "../src/views.js";
test("dues: a shortfall under a dollar counts as paid, a real one stays open", () => {
  const m = (id) => ({ id, name: `Test ${id}` });
  const dues = { rows: [
    { member: m(1), status: "partial", expected: 75000, received: 74999 },
    { member: m(2), status: "partial", expected: 75000, received: 50000 },
    { member: m(3), status: "missing", expected: 75000, received: 0 },
    { member: m(4), status: "paid", expected: 30000, received: 30000 },
  ] };
  const s = duesSplit(dues);
  assert.deepEqual(s.open.map((r) => r.member.id), [2, 3]);
  assert.ok(s.paid.some((r) => r.member.id === 1));
  assert.equal(s.paidCount, 2);
  assert.equal(s.out, 100000);
});

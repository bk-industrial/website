// Fund reconciliation (Dec 27 2026): every difference between the sheet's Fund and this app's, one line each,
// adding up to the gap; admins record a decision that never touches the ledger or the sheet.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./d1shim.mjs";
import { applyImport } from "../src/import.js";
import { loadData } from "../src/views.js";
import { fundGap } from "../src/reconcile.js";
import worker from "../src/index.js";

const SCHEMA = new URL("../schema.sql", import.meta.url).pathname;
const BASE = "https://shop.bkindustrial.art/finances";
async function env0() {
  const env = makeEnv(SCHEMA);
  const flex = (n) => ({ name: `Flex ${n}`, short: `F${n}`, type: "flex", dues: 300, pays_by: "amex_zelle", status: "active" });
  await applyImport(env, {
    members: [{ name: "Full One", short: "F1", type: "full", dues: 750, pays_by: "amex_zelle", status: "active" }, flex("A"), flex("B"), flex("C")],
    expected: [{ member: "Full One", period: "2026-12", amount: 750 }, { member: "Flex A", period: "2026-12", amount: 300 }],
    ledger: [
      { date: "2026-11-25", period: "2026-12", kind: "landlord_invoice", amount: 1650, line: "rent", ref: "r" },
      { date: "2026-12-01", period: "2026-12", kind: "dues", member: "Flex A", amount: 300, account: "amex_business", source: "zelle_alert", ref: "a" },
      { date: "2026-12-03", period: "2026-12", kind: "dues", member: "Flex C", amount: 300, account: "amex_business", source: "zelle_alert", ref: "c" },
      { date: "2026-12-04", period: "2026-12", kind: "expense", member: "Full One", counterparty: "Test Store", amount: 40, account: "member_paid", source: "receipt", ref: "x" },
    ],
    sheet: { replace_from: "2026-11-01", rows: [
      { date: "2026-12-01", description: "Dec26 Rent", from: "Flex A", to: "Gabe", amount: 300, category: "Rent" },
      { date: "2026-12-01", description: "Dec26 Rent", from: "Flex B", to: "Gabe", amount: 300, category: "Rent" },
      { date: "2026-12-02", description: "Bookkeeping", from: "Gabe", to: "BKIA Fund", amount: 600, category: "Transfer" },
      { date: "2026-12-01", description: "BKIA Fund Coverage", from: "BKIA Fund", to: "Gabe", amount: 900, category: "Transfer" },
    ] },
  }, "test");
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('fund_opening', ?)").bind(JSON.stringify({ cents: 1000000, as_of: "2026-11-30", note: "test" })).run();
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  return env;
}

test("the lines walk from the sheet's Fund balance to this app's, one difference each, nothing left over", async () => {
  const env = await env0();
  const g = fundGap(await loadData(env), { cents: 1000000 }, "2026-12");
  assert.equal(g.sheet, 1000000 + 60000 - 90000);
  assert.equal(g.app, 1000000 + 60000 - 94000);
  const by = Object.fromEntries(g.lines.map((l) => [l.kind, l]));
  assert.deepEqual(g.lines.map((l) => l.kind).sort(), ["app_only", "cost", "sheet_only"]);
  assert.equal(by.sheet_only.delta, -30000);
  assert.match(by.sheet_only.who, /Flex B, December 2026 dues/);
  assert.match(by.sheet_only.question, /Did Flex B pay for December 2026, or were they paused or gone\?/);
  assert.equal(by.app_only.delta, 30000);
  assert.match(by.app_only.appEvidence[0], /2026-12-03, \$300, Zelle alert/);
  assert.equal(by.cost.delta, -4000);
  assert.equal(g.lines.reduce((s, l) => s + l.delta, 0), g.app - g.sheet);
  assert.ok(!g.lines.some((l) => l.kind === "rest"), "nothing unexplained");
});

async function signIn(env, ctx) {
  const post = (path, body) => worker.fetch(new Request(BASE + path, { method: "POST", headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual" }), env, ctx);
  await post("/login", "email=admin%40example.com");
  await Promise.all(ctx.p);
  const tok = env.__sent[env.__sent.length - 1].text.match(/verify\?t=([a-f0-9]{64})/)[1];
  return (await post("/verify", `t=${tok}`)).headers.get("set-cookie").split(";")[0];
}

test("the page shows each line and its question; a decision is logged and changes no money", async () => {
  const env = await env0();
  const ctx = { p: [], waitUntil(x) { this.p.push(x); }, passThroughOnException() {} };
  const cookie = await signIn(env, ctx);
  const get = async (path) => (await worker.fetch(new Request(BASE + path, { headers: { cookie } }), env, ctx)).text();
  let html = await get("/compare/fund");
  assert.match(html, /<h1>Fund reconciliation<\/h1>/);
  assert.match(html, /the sheet says the Fund holds \$9,700 and this app says \$9,660, \$40 apart/);
  assert.match(html, /3 lines to decide/);
  assert.match(html, /no payment found\. A missing bank alert doesn&#39;t prove nobody paid\.|no payment found\. A missing bank alert doesn't prove nobody paid\./);
  assert.ok(html.indexOf("lines to decide") < html.indexOf("Differences that don"), "the lines before the other differences");
  const ledgerBefore = (await env.DB.prepare("SELECT COUNT(*) n, SUM(cents) c FROM ledger").first());
  const key = "dues:2026-12:" + (await env.DB.prepare("SELECT id FROM members WHERE name = 'Flex B'").first()).id;
  const res = await worker.fetch(new Request(`${BASE}/compare/fund/${key}`, { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: "decision=app&note=Paused+in+December", redirect: "manual" }), env, ctx);
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location"), /\/finances\/compare\/fund\?saved=1#dues:2026-12:/);
  const row = await env.DB.prepare("SELECT * FROM fund_review WHERE key = ?").bind(key).first();
  assert.equal(row.decision, "app");
  assert.equal(row.note, "Paused in December");
  assert.equal(row.decided_by, "admin@example.com");
  const log = await env.DB.prepare("SELECT * FROM audit_log WHERE action = 'fund_decision'").first();
  assert.equal(log.target, `fund:${key}`);
  assert.deepEqual(await env.DB.prepare("SELECT COUNT(*) n, SUM(cents) c FROM ledger").first(), ledgerBefore, "the ledger is untouched");
  html = await get("/compare/fund?saved=1");
  assert.match(html, /Nothing in the ledger or the sheet changed/);
  assert.match(html, /1 of 3 lines decided/);
  assert.match(html, /This app is right/);
  // Board update and Home say the number is being reconciled while the gap is open.
  const fund = await get("/fund");
  assert.match(fund, /This number is being reconciled with the sheet, which says \$9,700\. 2 of 3 differences still need a decision\./);
  assert.match(fund, /BKIA Fund balance: being reconciled\. This app says \$9,660 and the sheet says \$9,700 \(after December 2026\)/);
  const home = await get("/");
  assert.match(home, /2 Fund differences with the sheet need a decision\./);
  assert.match(home, /Being reconciled: the sheet says \$9,700\./);
  assert.match(await get("/compare"), /The Fund balance differs from the sheet by \$40\. 2 of 3 differences still need a decision\./);
});

test("lines to decide are grouped by where the evidence points, the unsettled ones first", async () => {
  const env = await env0();
  const ctx = { p: [], waitUntil(x) { this.p.push(x); }, passThroughOnException() {} };
  const cookie = await signIn(env, ctx);
  const c = (await env.DB.prepare("SELECT id FROM members WHERE name = 'Flex C'").first()).id;
  await env.DB.prepare("INSERT INTO fund_review (key, finding, finding_at, suggest) VALUES (?, 'A test alert.', '2026-12-27T00:00:00Z', 'app')").bind(`dues:2026-12:${c}`).run();
  const html = await (await worker.fetch(new Request(BASE + "/compare/fund", { headers: { cookie } }), env, ctx)).text();
  const a = html.indexOf('id="g-unsettled"'), b = html.indexOf('id="g-app"');
  assert.ok(a > 0 && b > a, "unsettled before the ones the evidence points to");
  assert.match(html, /The evidence points to: This app is right/);
  assert.match(html, /The evidence points to this app<\/a><\/dt><dd>\$300<small>1 line, more here<\/small>/);
});

// Board update answers the board's standing questions (board notes): reserve, flex cover, member changes, paybacks.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./d1shim.mjs";
import { applyImport } from "../src/import.js";
import worker from "../src/index.js";

const SCHEMA = new URL("../schema.sql", import.meta.url).pathname;
const BASE = "https://shop.bkindustrial.art/finances";
test("Board update shows the reserve in months of rent, flex cover, who's paused and what members are owed", async () => {
  const env = makeEnv(SCHEMA);
  const flex = (n, status = "active") => ({ name: `Flex ${n}`, short: `F${n}`, type: "flex", dues: 300, pays_by: "amex_zelle", status });
  await applyImport(env, {
    members: [{ name: "Full One", short: "F1", type: "full", dues: 750, pays_by: "amex_zelle", status: "active" }, flex("A"), flex("B"), flex("P", "paused")],
    expected: [{ member: "Full One", period: "2026-12", amount: 750 }, { member: "Flex A", period: "2026-12", amount: 300 }, { member: "Flex B", period: "2026-12", amount: 300 },
      { member: "Flex A", period: "2027-01", amount: 300 }, { member: "Flex B", period: "2027-01", amount: 150 }],
    ledger: [
      { date: "2026-11-25", period: "2026-12", kind: "landlord_invoice", amount: 1000, line: "rent", ref: "r" },
      { date: "2026-12-01", period: "2026-12", kind: "dues", member: "Flex A", amount: 300, account: "amex_business", source: "zelle_alert", ref: "a" },
    ],
  }, "test");
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('fund_opening', ?)").bind(JSON.stringify({ cents: 300000, as_of: "2026-11-30", note: "test" })).run();
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  const a = (await env.DB.prepare("SELECT id FROM members WHERE name = 'Flex A'").first()).id;
  await env.DB.prepare("INSERT INTO expenses (created_at, submitted_via, member_id, vendor, cents, category, period, status) VALUES ('2026-12-10T00:00:00Z', 'upload', ?, 'Test Store', 2500, 'shop_project', '2027-01', 'approved')").bind(a).run();
  const ctx = { p: [], waitUntil(x) { this.p.push(x); }, passThroughOnException() {} };
  const post = (path, body, cookie) => worker.fetch(new Request(BASE + path, { method: "POST", headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) }, body, redirect: "manual" }), env, ctx);
  await post("/login", "email=admin%40example.com");
  await Promise.all(ctx.p);
  const tok = env.__sent[env.__sent.length - 1].text.match(/verify\?t=([a-f0-9]{64})/)[1];
  const cookie = (await post("/verify", `t=${tok}`)).headers.get("set-cookie").split(";")[0];
  const get = async () => (await worker.fetch(new Request(BASE + "/fund", { headers: { cookie } }), env, ctx)).text();
  let html = await get();
  assert.match(html, /No reserve goal is set yet\./);
  assert.match(html, /1 of 2 active flex members paid this month\. Flex members on pause: 1\./);
  assert.match(html, /Paused: Flex P/);
  assert.match(html, /Their \$300 (covered the .* to spare|fell .* short of the .*)\./);
  assert.match(html, /Flex B owes \$150 for January 2027, less than a full month\./);
  assert.match(html, /\$25 in 1 approved expense, coming off January 2027 dues\./);
  assert.equal((await post("/fund/reserve", "months=3&note=Board%2C+three+months+of+rent", cookie)).status, 303);
  html = await get();
  assert.match(html, /toward a reserve of \$3,000, 3 months of rent\./);
  assert.match(html, /Reserve: .* of the \$3,000 goal \(3 months of rent\)/);
  const log = await env.DB.prepare("SELECT * FROM audit_log WHERE action = 'reserve_goal'").first();
  assert.ok(log, "the change is in the history");
});

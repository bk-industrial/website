import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./d1shim.mjs";
import { applyImport } from "../src/import.js";
import { loadData, fundFor, costSplitPeriod } from "../src/views.js";

test("cost split periods run from the 3rd to the 2nd", () => {
  assert.equal(costSplitPeriod("2026-12-02"), "2026-12");
  assert.equal(costSplitPeriod("2026-12-03"), "2027-01");
  assert.equal(costSplitPeriod("2026-11-30"), "2026-12");
});

test("fund follows the sheet: rent gap, electricity, internet, credits, purchases by cost split period", async () => {
  const env = makeEnv(new URL("../schema.sql", import.meta.url).pathname);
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
  const f = fundFor(await loadData(env), "2027-01");
  assert.equal(f.rentGap, 10000);           // 1600 - 2 x 750
  assert.equal(f.shopPurchases, 3000);      // Dec 10 purchase falls in January's period; Jan 5 one doesn't
  assert.equal(f.out, 10000 + 10000 + 2000 + 3000);
  assert.equal(f.sheetIn, 30000);
  assert.equal(f.sheetOut, 25000);
  assert.equal(f.net, f.sheetNet);
});

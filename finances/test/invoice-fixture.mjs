// Invented members and bills for the member invoice. Shared by the golden-output check in text.test.mjs.
import { makeEnv } from "./d1shim.mjs";

const SCHEMA = new URL("../schema.sql", import.meta.url).pathname;
export const P = "2027-01";

export async function invoiceEnv(rules, { prevElec = 20000, deltaPaid = 20000 } = {}) {
  const env = makeEnv(SCHEMA);
  const ins = (name, short, type, extra = {}) => env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status, split_weight, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(name, short, `${short.toLowerCase()}@example.com`, type, extra.dues ?? 75000, extra.pays_by || "amex_zelle", extra.status || "active", extra.weight ?? null, extra.sort ?? 0).run();
  await ins("Test Member A", "Alpha", "full", { sort: 1 });
  await ins("Test Member B", "Bravo", "full", { sort: 2 });
  await ins("Test Member C", "Charlie", "full", { sort: 3, status: "paused" });
  await ins("Test Member D", "Delta", "full", { sort: 4, pays_by: "direct_ach" });
  await ins("Test Flex E", "Echo", "flex", { dues: 30000 });
  await ins("Test Flex F", "Foxtrot", "flex", { dues: 15000 });
  const L = (period, kind, extra = {}) => env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, cents, line, suite, invoice_no, counterparty, account, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .bind(`${period}-01`, period, kind, extra.member ?? null, extra.cents, extra.line ?? null, extra.suite ?? null, extra.no ?? null, extra.cp ?? null, extra.account || "other", extra.note ?? null).run();
  await L(P, "landlord_invoice", { cents: 500000, line: "rent", suite: "332", no: "1001" });
  await L(P, "landlord_invoice", { cents: 350000, line: "rent", suite: "338", no: "1002" });
  await L(P, "landlord_invoice", { cents: 30000, line: "electricity", suite: "332", no: "1001" });
  await L(P, "landlord_invoice", { cents: 10000, line: "other", suite: "332", no: "1001", note: "Heating Cost" });
  await L("2026-12", "landlord_invoice", { cents: prevElec, line: "electricity", suite: "332", no: "0999" });
  await L("2026-12", "dues", { member: 2, cents: 80000 });
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (2, '2026-12', 75000)").run();
  await L(P, "expense", { member: 1, cents: 6233, cp: "Hardware Store", account: "member_paid" });
  await L(P, "reimbursement", { member: 1, cents: 1000 });
  await L(P, "dues_offset", { member: 2, cents: 8099, note: "internet" });
  await L(P, "dues", { member: 4, cents: deltaPaid });
  await L(P, "landlord_invoice", { cents: 2500, line: "other", suite: "338", no: "1002" });
  await L(P, "reimbursement", { member: 3, cents: 4000 });
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (1, '2026-12', 75000)").run();
  await L("2026-12", "dues", { member: 1, cents: 50000 });
  if (rules) await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('invoice_rules', ?)").bind(JSON.stringify(rules)).run();
  await env.DB.prepare("INSERT INTO member_invoices (period, subject, body, lines_json, computed_at, status, note) VALUES (?, '', '', '{}', '', 'computed', ?)").bind(P, "The door lock is fixed.").run();
  return env;
}

// Each case: rules stored on /invoices/rules. Together they reach every sentence the email can contain.
export const CASES = {
  baseline: { pay_to: "the treasurer via Zelle to pay@example.com", ledger_link: "Shop Cost", ledger_url: "https://example.com/sheet", to: "members@example.com", extra_notes: ["Clean up after yourself."] },
  plain: { carry_balance: "none", greeting: "Hello,", signature: "Thanks,\nThe Board" },
  split: { mode: "split", carry_balance: "credit_only", total_area_sqft: 3750 },
};
// A second month shape: electricity went down and Delta paid more than owed.
export const VARIANT = { prevElec: 40000, deltaPaid: 100000 };

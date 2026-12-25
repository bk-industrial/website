// BKIA Finances — the monthly member invoice, in the format the board has been mailing. Rules live in settings 'invoice_rules' (JSON)
// so Gabe can adjust them on /invoices/rules without a deploy. The worker never sends the invoice: a monthly
// routine reads member_invoices and puts the text in a Gmail draft for Gabe's Send.
// Privacy: never log names, emails, amounts or bodies.
import { esc, money, nowIso, addMonths, periodLabel, validPeriod, redirect, sameOrigin, form, layout } from "./lib.js";
import { memberBalance } from "./expenses.js";

// Defaults hold no member data. Real values (pay-to line, list address, offsets) are set on /invoices/rules.
export const DEFAULT_RULES = Object.freeze({
  mode: "baseline",            // 'baseline' (fixed amount per member, since Jun 2026) | 'split' (rent split by space)
  baseline_cents: 75000,
  member_types: ["full"],      // who gets a line on the invoice
  split_lines: ["rent"],       // split mode: landlord invoice lines shared by members ("All" costs)
  total_area_sqft: 3750,       // split mode: both suites
  default_weight_sqft: 100,    // split mode: personal space when a member has no split_weight
  flex_types: ["flex", "flex_laser"],
  flex_rate_cents: 30000,
  carry_balance: "both",       // 'both' | 'credit_only' | 'none' — fold earlier months' balance into this invoice
  carry_skip_pays_by: ["direct_ach"],
  offsets: [],                 // [{member_id, cents, label}] recurring things a member pays for the shop (counts as paid)
  subject: "BKIA Invoice {month}",
  to: "",
  pay_to: "",
  ledger_link: "",            // link text for the shared sheet, e.g. "Shop Cost"
  ledger_url: "",             // https address of the shared sheet (HTML email only)
  greeting: "Hi All,",
  due_day: 1,
  signature: "Thanks,\nThe BKIA Board",
  extra_notes: [],
});
const strArr = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
const RULE_TYPES = {
  mode: (v) => ["baseline", "split"].includes(v),
  baseline_cents: (v) => Number.isInteger(v) && v >= 0 && v < 10_000_000,
  member_types: strArr, split_lines: strArr, flex_types: strArr, carry_skip_pays_by: strArr,
  total_area_sqft: (v) => typeof v === "number" && v > 0,
  default_weight_sqft: (v) => typeof v === "number" && v >= 0,
  flex_rate_cents: (v) => Number.isInteger(v) && v > 0,
  carry_balance: (v) => ["both", "credit_only", "none"].includes(v),
  offsets: (v) => Array.isArray(v) && v.every((o) => o && typeof o === "object" && Number.isInteger(o.member_id) && Number.isInteger(o.cents) && o.cents >= 0 && (o.label === undefined || (typeof o.label === "string" && o.label.length <= 80))),
  subject: (v) => typeof v === "string" && v.length <= 200,
  to: (v) => typeof v === "string" && v.length <= 300,
  pay_to: (v) => typeof v === "string" && v.length <= 300,
  ledger_link: (v) => typeof v === "string" && v.length <= 500,
  ledger_url: (v) => typeof v === "string" && v.length <= 500 && (v === "" || /^https:\/\/[^\s"'<>]+$/.test(v)),
  greeting: (v) => typeof v === "string" && v.length <= 200,
  due_day: (v) => Number.isInteger(v) && v >= 1 && v <= 28,
  signature: (v) => typeof v === "string" && v.length <= 500,
  extra_notes: (v) => strArr(v) && v.every((x) => x.length <= 500),
};

// -> { rules } or { error }
export function validateRules(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { error: "Rules must be a JSON object." };
  for (const [k, v] of Object.entries(obj)) {
    if (!RULE_TYPES[k]) return { error: `Unknown setting "${k}".` };
    if (!RULE_TYPES[k](v)) return { error: `"${k}" has the wrong type or value.` };
  }
  return { rules: { ...DEFAULT_RULES, ...obj } };
}
export async function getRules(env) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'invoice_rules'").first();
  if (!r || !r.value) return { ...DEFAULT_RULES };
  try { const v = validateRules(JSON.parse(r.value)); return v.rules || { ...DEFAULT_RULES }; } catch { return { ...DEFAULT_RULES }; }
}

const sumBy = (rows, f) => rows.reduce((a, r) => a + (f ? Number(f(r) || 0) : Number(r.cents || 0)), 0);
const ordinal = (n) => n + (n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th");
const listJoin = (a) => (a.length <= 1 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);
const halfCount = (x) => { const r = Math.round(x * 2) / 2; return Number.isInteger(r) ? String(r) : r.toFixed(1); };

// Compute (doesn't store) the invoice for a period -> { period, subject, body, to, lines }.
export async function computeInvoice(env, period) {
  if (!validPeriod(period)) throw new Error("bad period");
  const db = env.DB;
  const rules = await getRules(env);
  const lines = (await db.prepare("SELECT line, suite, invoice_no, cents, note FROM ledger WHERE kind = 'landlord_invoice' AND period = ? ORDER BY suite, invoice_no, line").bind(period).all()).results;
  const prevElec = sumBy((await db.prepare("SELECT cents FROM ledger WHERE kind = 'landlord_invoice' AND line = 'electricity' AND period = ?").bind(addMonths(period, -1)).all()).results);
  const rent = sumBy(lines.filter((l) => (l.line || "rent") === "rent"));
  const electricity = sumBy(lines.filter((l) => l.line === "electricity"));
  const splitTotal = sumBy(lines.filter((l) => rules.split_lines.includes(l.line || "rent")));
  const members = (await db.prepare("SELECT id, name, short, type, status, pays_by, dues_cents, split_weight FROM members ORDER BY sort, name").all()).results;
  const expected = new Map((await db.prepare("SELECT member_id, cents FROM expected WHERE period = ?").bind(period).all()).results.map((r) => [r.member_id, r.cents]));
  const led = (await db.prepare(`SELECT id, kind, member_id, cents, counterparty, expense_id, note FROM ledger
      WHERE period = ? AND member_id IS NOT NULL AND kind IN ('expense','reimbursement','dues','dues_offset') ORDER BY id`).bind(period).all()).results;
  const existing = await db.prepare("SELECT note FROM member_invoices WHERE period = ?").bind(period).first();

  // Who is on the invoice: the member types in the rules, minus members who left (unless still expected to
  // pay this month) and minus members who are only joining and have nothing expected yet.
  const onInvoice = members.filter((m) => rules.member_types.includes(m.type)
    && (m.status !== "left" || (expected.get(m.id) || 0) > 0)
    && !(m.status === "joining" && !expected.has(m.id)));
  const isPaused = (m) => (m.status === "paused" && !(expected.get(m.id) > 0)) || (expected.has(m.id) && expected.get(m.id) === 0);
  const active = onInvoice.filter((m) => !isPaused(m));
  const weight = (m) => (m.split_weight ?? rules.default_weight_sqft);
  const personal = sumBy(active, weight);
  const publicArea = Math.max(0, rules.total_area_sqft - personal);
  const share = (m) => (weight(m) + publicArea / Math.max(1, active.length)) / rules.total_area_sqft;

  const out = [];
  for (const m of onInvoice) {
    let charge, source;
    if (isPaused(m)) { charge = 0; source = "paused"; }
    else if (rules.mode === "split") { charge = Math.round(splitTotal * share(m)); source = "split"; }
    else if (expected.has(m.id)) { charge = expected.get(m.id); source = "expected"; }
    else { charge = rules.baseline_cents; source = "baseline"; }
    const mine = led.filter((l) => l.member_id === m.id);
    const creditItems = mine.filter((l) => l.kind === "expense").map((l) => ({ ledger_id: l.id, expense_id: l.expense_id, cents: l.cents, vendor: l.counterparty || "" }));
    const received = sumBy(mine.filter((l) => l.kind === "reimbursement"));
    const credits = sumBy(creditItems) - received;
    const offRows = mine.filter((l) => l.kind === "dues_offset");
    const rule = rules.offsets.find((o) => o.member_id === m.id);
    const offsets = offRows.length ? sumBy(offRows) : rule ? rule.cents : 0;
    const offsetLabel = rule?.label || "paid for the shop";
    const paid = sumBy(mine.filter((l) => l.kind === "dues"));
    let carry = 0;
    if (rules.carry_balance !== "none" && !rules.carry_skip_pays_by.includes(m.pays_by)) {
      const b = await memberBalance(env, m.id, addMonths(period, -1));
      carry = rules.carry_balance === "credit_only" ? Math.min(0, b.balance) : b.balance;
    }
    const due = charge - credits - offsets - paid + carry;
    const parts = [source === "paused" ? "paused" : `${money(charge)} ${source === "split" ? "share of rent" : "monthly"}`];
    if (credits > 0) parts.push(`- ${money(credits)} shop expenses`);
    if (credits < 0) parts.push(`+ ${money(-credits)} reimbursed`);
    if (offsets) parts.push(`- ${money(offsets)} ${offsetLabel}`);
    if (paid) parts.push(`- ${money(paid)} already paid`);
    if (carry > 0) parts.push(`+ ${money(carry)} from earlier months`);
    if (carry < 0) parts.push(`- ${money(-carry)} credit from earlier months`);
    out.push({
      member_id: m.id, name: m.short || m.name, type: m.type, status: m.status, pays_by: m.pays_by, source,
      charge_cents: charge, credits_cents: credits, credit_items: creditItems, offsets_cents: offsets, offset_label: offsets ? offsetLabel : "",
      paid_cents: paid, carry_cents: carry, due_cents: due, explain: parts.join(" "),
      expense_cents: sumBy(creditItems), received_cents: received, weight_sqft: weight(m),
      split_cents: isPaused(m) ? 0 : Math.round(splitTotal * share(m)),
    });
  }

  // Flex intake for the notes (flex members pay a flat fee into the BKIA Fund; they're not on the invoice).
  const flex = members.filter((m) => rules.flex_types.includes(m.type) && m.status !== "left");
  const flexIntake = sumBy(flex, (m) => (expected.has(m.id) ? expected.get(m.id) : m.status === "active" ? m.dues_cents : 0));
  const charges = sumBy(out, (l) => l.charge_cents);
  const data = {
    period, mode: rules.mode, rent_cents: rent, electricity_cents: electricity, prev_electricity_cents: prevElec, split_total_cents: splitTotal,
    landlord_lines: lines, charges_total_cents: charges, due_total_cents: sumBy(out, (l) => Math.max(0, l.due_cents)),
    fund_covers_cents: rules.mode === "baseline" ? Math.max(0, rent - charges) : 0,
    flex: { intake_cents: flexIntake, count: flexIntake / rules.flex_rate_cents },
    members: out, rules_used: rules, total_area_sqft: rules.total_area_sqft, computed_at: nowIso(),
  };
  const subject = rules.subject.replace(/\{month\}/g, periodLabel(period));
  const note = existing?.note || "";
  return { period, subject, body: buildBody(rules, data, note), html: buildHtml(rules, data, note), to: rules.to, lines: data };
}

// The bullet notes, shared by the text and HTML versions.
function buildNotes(rules, d, adminNote) {
  const notes = [];
  if (d.electricity_cents > 0) {
    let n = `Electricity was ${money(d.electricity_cents)} this month`;
    if (d.prev_electricity_cents > 0) {
      const pct = Math.round(((d.electricity_cents - d.prev_electricity_cents) / d.prev_electricity_cents) * 100);
      if (pct !== 0) n += `, ${Math.abs(pct)}% ${pct > 0 ? "more" : "less"} than last month`;
    }
    notes.push(`${n}. It's paid from the BKIA Fund.`);
  }
  // Other landlord lines (heat in winter, etc.) are BKIA costs paid from the Fund, like electricity.
  const others = new Map();
  for (const l of d.landlord_lines || []) {
    if (l.line === "rent" || l.line === "electricity") continue;
    const label = /heat/i.test(l.note || "") ? "Heat" : (String(l.note || "").trim() || "Other landlord charges");
    others.set(label, (others.get(label) || 0) + l.cents);
  }
  for (const [label, cents] of others) if (cents > 0) notes.push(`${label} was ${money(cents)} this month. It's paid from the BKIA Fund.`);
  if (d.rent_cents > 0) {
    if (d.mode === "baseline") notes.push(d.fund_covers_cents > 0 ? `Rent for both suites is ${money(d.rent_cents)}; members pay ${money(d.charges_total_cents)} and the BKIA Fund covers the other ${money(d.fund_covers_cents)}.` : `Rent for both suites is ${money(d.rent_cents)}.`);
    else notes.push(`Rent for both suites is ${money(d.split_total_cents)}, split by space among ${d.members.filter((m) => m.source === "split").length} members.`);
  } else notes.push("The landlord's rent invoices for this month aren't in yet.");
  const withCredits = d.members.filter((m) => m.credits_cents > 0).map((m) => m.name);
  notes.push(withCredits.length ? `I received receipts from ${listJoin(withCredits)} this month; they're credited below.` : "No receipts were submitted this month.");
  if (d.flex.intake_cents > 0) notes.push(`We have ${halfCount(d.flex.count)} flex members that pay ${money(d.flex.intake_cents)} each month.`);
  for (const n of [...rules.extra_notes, ...String(adminNote || "").split(/\r?\n/)]) if (n.trim()) notes.push(n.trim());
  return notes;
}

export function buildBody(rules, d, adminNote = "") {
  const month = periodLabel(d.period);
  const monthName = month.split(" ")[0];
  const L = [rules.greeting, ""];
  L.push(`See below for this month's shop invoice.${rules.ledger_link ? ` You can always look at the ledger directly: ${rules.ledger_link}.` : ""}`);
  L.push(`Please send your payment${rules.pay_to ? ` to ${rules.pay_to}` : " by Zelle"}. Your amount is next to your name. Please pay by ${monthName} ${ordinal(rules.due_day)}.`, "");
  const notes = buildNotes(rules, d, adminNote);
  L.push("Notes for this month:", "");
  for (const n of notes) L.push(`  - ${n}`);
  L.push("", `What each member owes for ${month}:`, "");
  const w = Math.max(8, ...d.members.map((m) => m.name.length)) + 2;
  for (const m of d.members) {
    let extra = "";
    if (m.source === "paused" && m.due_cents === 0) extra = "  (paused)";
    else if (m.explain !== `${money(m.charge_cents)} monthly`) extra = `  (${m.explain})`;
    if (m.due_cents < 0) extra += `, credit of ${money(-m.due_cents)} carries to next month`;
    L.push(`  ${(m.name + " ").padEnd(w, ".")} ${money(Math.max(0, m.due_cents))}${extra}`);
  }
  L.push("", "If you have any questions, please feel free to reach out to me directly via text or email!", "", rules.signature);
  return L.join("\n");
}

// HTML version in the layout Jesse used for the board's invoices (Jun 2025 - Aug 2026): intro with the sheet
// link, notes as bullets, then the split table with members as columns and "Owed" in bold on the last line.
// Inline styles only, so Gmail keeps them. Amounts are shown the sheet's way: what a member owes is negative.
export function buildHtml(rules, d, adminNote = "") {
  const month = periodLabel(d.period);
  const monthName = month.split(" ")[0];
  const signed = (c) => (c < 0 ? `-${money(-c)}` : money(c));
  const cell = "overflow:hidden;padding:2px 3px;vertical-align:bottom;border:1px solid rgb(204,204,204)";
  const num = `${cell};text-align:right`;
  const td = (v, style = num) => `<td style="${style}">${v}</td>`;
  const area = d.total_area_sqft || rules.total_area_sqft;
  const M = d.members || [];
  const row = (label, f, style = num) => `<tr style="height:21px">${td(esc(label), cell)}${M.map((m) => td(f(m), style)).join("")}</tr>`;
  const pay = esc(rules.pay_to || "Zelle").replace(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (e) => `<b><a href="mailto:${e}">${e}</a></b>`);
  const link = rules.ledger_url ? `<a href="${esc(rules.ledger_url)}">${esc(rules.ledger_link || "Shop Cost")}</a>` : esc(rules.ledger_link || "");
  const H = [];
  H.push(`<div dir="ltr">${esc(rules.greeting)}`);
  H.push(`<div><br></div><div>See the table below for this month's shop invoice.${link ? ` You may always take a look at the ledger directly: ${link}.` : ""} Please send the payment to ${pay}. Your payment is on the last line <b>in bold</b>. Please pay by ${monthName} ${ordinal(rules.due_day)}.</div>`);
  H.push(`<div><br></div><div>Notes for this month:</div><div><ul>${buildNotes(rules, d, adminNote).map((n) => `<li style="margin-left:15px">${esc(n)}</li>`).join("")}</ul></div>`);
  H.push(`<div>Split Table:</div><div><table cellspacing="0" cellpadding="0" dir="ltr" border="1" style="table-layout:fixed;font-size:10pt;font-family:Arial;border-collapse:collapse;border-style:none"><tbody>`);
  H.push(`<tr style="height:21px">${td("", cell)}${M.map((m) => td(esc(m.name), `${cell};font-weight:bold`)).join("")}</tr>`);
  H.push(row("Personal Space (sq ft)", (m) => esc(String(m.weight_sqft ?? rules.default_weight_sqft)), `${num};color:rgb(74,134,232)`));
  H.push(row("Paid", (m) => money((m.expense_cents ?? Math.max(0, m.credits_cents)) + m.offsets_cents)));
  H.push(row("Received", (m) => money(m.received_cents ?? Math.max(0, -m.credits_cents))));
  H.push(row("Personal %", (m) => `${(((m.weight_sqft ?? rules.default_weight_sqft) / area) * 100).toFixed(2)}%`));
  if (M.some((m) => m.paid_cents)) H.push(row("Already paid", (m) => money(m.paid_cents)));
  if (M.some((m) => m.carry_cents)) H.push(row("Earlier months", (m) => signed(-m.carry_cents)));
  H.push(row(d.mode === "split" ? "Share of rent" : "Baseline Payment", (m) => signed(-m.charge_cents), `${num};color:rgb(60,120,216)`));
  H.push(row("Split (of 'All' Costs)", (m) => signed(-(m.split_cents ?? 0))));
  H.push(row("Owed", (m) => signed(-m.due_cents), `${num};font-weight:bold`));
  H.push(`</tbody></table></div>`);
  H.push(`<div><br></div><div>If you have any questions, please feel free to reach out to me directly via text or email!</div><div><br></div>`);
  H.push(String(rules.signature || "").split(/\r?\n/).map((l) => `<div>${esc(l)}</div>`).join(""));
  H.push(`</div>`);
  return H.join("\n");
}

// Compute and store. Rows marked drafted/sent are kept unless force (the admin's Recompute).
export async function storeInvoice(env, period, { force = false } = {}) {
  const ex = await env.DB.prepare("SELECT status FROM member_invoices WHERE period = ?").bind(period).first();
  if (ex && ex.status !== "computed" && !force) return { period, skipped: true };
  const inv = await computeInvoice(env, period);
  if (ex && ex.status !== "computed") inv.lines.recomputed_after = ex.status;
  await env.DB.prepare(`INSERT INTO member_invoices (period, subject, body, html_body, lines_json, computed_at, status) VALUES (?, ?, ?, ?, ?, ?, 'computed')
      ON CONFLICT(period) DO UPDATE SET subject = excluded.subject, body = excluded.body, html_body = excluded.html_body, lines_json = excluded.lines_json, computed_at = excluded.computed_at`)
    .bind(period, inv.subject, inv.body, inv.html, JSON.stringify(inv.lines), inv.lines.computed_at).run();
  return { period, skipped: false };
}

// For the given period, or for every period with landlord invoices and no drafted/sent invoice.
export async function recomputeInvoices(env, period) {
  const done = [];
  if (period) {
    if (validPeriod(period)) done.push(await storeInvoice(env, period));
    return done;
  }
  const ps = (await env.DB.prepare(`SELECT DISTINCT period FROM ledger WHERE kind = 'landlord_invoice'
      AND period NOT IN (SELECT period FROM member_invoices WHERE status IN ('drafted','sent')) ORDER BY period`).all()).results;
  for (const r of ps) {
    try { done.push(await storeInvoice(env, r.period)); } catch (e) { console.log("invoice compute failed", e && e.name ? e.name : "error"); }
  }
  return done;
}

// ---------------------------------------------------------------- pages (admin only)
const badge = (cls, t) => `<span class="badge ${cls}">${esc(t)}</span>`;
const statusBadge = (s) => (s === "sent" ? badge("ok", "sent") : s === "drafted" ? badge("info", "drafted") : badge("warn", "computed"));
function loadLines(row) { try { return JSON.parse(row.lines_json); } catch { return { members: [] }; } }

async function listPage(env, user, url) {
  const invs = (await env.DB.prepare("SELECT period, subject, status, computed_at, drafted_at, lines_json FROM member_invoices ORDER BY period DESC").all()).results;
  const ll = (await env.DB.prepare("SELECT period, COUNT(*) AS n, SUM(cents) AS c FROM ledger WHERE kind = 'landlord_invoice' GROUP BY period").all()).results;
  const llMap = new Map(ll.map((r) => [r.period, r]));
  const invMap = new Map(invs.map((i) => [i.period, i]));
  const periods = [...new Set([...invMap.keys(), ...llMap.keys()])].sort().reverse();
  const rows = periods.map((p) => {
    const i = invMap.get(p), l = llMap.get(p);
    const d = i ? loadLines(i) : null;
    return `<tr><td><a href="/invoices/${p}">${esc(periodLabel(p))}</a></td><td class="n">${l ? money(l.c) : `<span class="muted">none</span>`}</td><td class="n">${d ? money(d.due_total_cents) : ""}</td><td>${i ? statusBadge(i.status) : badge("mute", "not computed")}</td><td>${i ? esc(String(i.computed_at).slice(0, 16).replace("T", " ")) : ""}</td></tr>`;
  }).join("");
  const err = url.searchParams.get("err") ? `<div class="banner danger">Use a month like 2027-01.</div>` : "";
  return layout("Member invoice", `${err}<h1>Member invoice</h1>
<p class="muted">Computed when the landlord's invoices for a month are imported. A monthly routine puts the text in a Gmail draft for Gabe to send; nothing is sent from here.</p>
<p><a href="/invoices/rules">Invoice rules</a></p>
<table class="t"><tr><th>Month</th><th class="n">Landlord invoiced</th><th class="n">Members owe</th><th>Status</th><th>Computed (UTC)</th></tr>${rows || `<tr><td colspan="5" class="muted">No landlord invoices imported yet.</td></tr>`}</table>
<h2>Compute a month</h2><form method="post" action="/invoices/compute"><label>Month (YYYY-MM)</label><input type="text" name="period" placeholder="2027-01" required><button class="btn small primary" type="submit">Compute</button></form>`, user);
}

async function detailPage(env, user, period) {
  const row = await env.DB.prepare("SELECT * FROM member_invoices WHERE period = ?").bind(period).first();
  if (!row) {
    return layout(periodLabel(period), `<p><a href="/invoices">← Member invoice</a></p><h1>${esc(periodLabel(period))}</h1><p>Not computed yet.</p>
<form method="post" action="/invoices/${period}/recompute"><button class="btn primary" type="submit">Compute now</button></form>`, user);
  }
  const d = loadLines(row);
  const members = d.members || [];
  const tbl = members.map((m) => `<tr><td>${esc(m.name)}${m.status !== "active" ? ` ${badge("mute", m.status)}` : ""}${m.pays_by === "direct_ach" ? ` ${badge("info", "direct ACH")}` : ""}</td><td class="n">${money(m.charge_cents)}<br><small class="muted">${esc(m.source)}</small></td><td class="n">${m.credits_cents ? money(m.credits_cents) : ""}</td><td class="n">${m.offsets_cents ? money(m.offsets_cents) : ""}</td><td class="n">${m.paid_cents ? money(m.paid_cents) : ""}</td><td class="n">${m.carry_cents ? money(m.carry_cents) : ""}</td><td class="n"><b>${money(m.due_cents)}</b></td></tr>`).join("");
  const credits = members.flatMap((m) => (m.credit_items || []).map((c) => ({ ...c, name: m.name })));
  const credTbl = credits.length ? `<table class="t"><tr><th>Member</th><th>Vendor</th><th class="n">Amount</th><th>Expense</th></tr>${credits.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.vendor)}</td><td class="n">${money(c.cents)}</td><td>${c.expense_id ? `<a href="/expenses/${Number(c.expense_id)}">#${Number(c.expense_id)}</a>` : `<span class="muted">ledger #${Number(c.ledger_id)}</span>`}</td></tr>`).join("")}</table>` : `<p class="muted">No expense credits this month.</p>`;
  const ll = (d.landlord_lines || []).map((l) => `<tr><td>${esc(l.suite || "")}</td><td>${esc(l.invoice_no || "")}</td><td>${esc(l.line || "")}</td><td class="n">${money(l.cents)}</td></tr>`).join("");
  const warn = d.recomputed_after ? `<div class="banner danger">Recomputed after it was marked ${esc(d.recomputed_after)}: the Gmail ${d.recomputed_after === "sent" ? "mail that went out" : "draft"} may show the old numbers.</div>` : "";
  const st = row.status;
  const btn = (to, label) => `<form method="post" action="/invoices/${period}/status" style="display:inline"><input type="hidden" name="status" value="${to}"><button class="btn small" type="submit">${label}</button></form>`;
  return layout(periodLabel(period), `<p><a href="/invoices">← Member invoice</a></p>${warn}
<h1>${esc(periodLabel(period))} ${statusBadge(st)}</h1>
<p class="muted">Mode: ${esc(d.mode)} · computed ${esc(row.computed_at)}${row.drafted_at ? ` · drafted ${esc(row.drafted_at)}` : ""}</p>
<h2>Breakdown</h2>
<table class="t"><tr><th>Member</th><th class="n">Charge</th><th class="n">Expense credits</th><th class="n">Offsets</th><th class="n">Already paid</th><th class="n">Carried</th><th class="n">Due</th></tr>${tbl}
<tr><th>Total</th><th class="n">${money(d.charges_total_cents)}</th><th></th><th></th><th></th><th></th><th class="n">${money(d.due_total_cents)}</th></tr></table>
<p class="muted">Rent ${money(d.rent_cents)} · electricity ${money(d.electricity_cents)} · BKIA Fund covers ${money(d.fund_covers_cents)} · flex intake ${money(d.flex?.intake_cents || 0)}</p>
<h2>Landlord invoices</h2><table class="t"><tr><th>Suite</th><th>No.</th><th>Line</th><th class="n">Amount</th></tr>${ll || `<tr><td colspan="4" class="muted">None recorded for this month.</td></tr>`}</table>
<h2>Expense credits used</h2>${credTbl}
<h2>Email</h2>
<p><b>To:</b> ${esc(d.rules_used?.to || "(set the list address on Invoice rules)")}<br><b>Subject:</b> ${esc(row.subject)}</p>
${row.html_body ? `<p class="muted">As it will look in Gmail (the routine puts this in the draft):</p><div id="invhtml" style="background:#fff;color:#000;padding:1rem;overflow-x:auto;border:1px solid #ccc">${row.html_body}</div>
<p class="muted">Plain-text version:</p>` : `<p class="muted">Plain text only (computed before the table version, or kept as drafted):</p>`}
<pre class="inv" id="inv">${esc(row.body)}</pre>
<button class="btn small" type="button" onclick="navigator.clipboard.writeText(document.getElementById('inv').innerText).then(()=>{this.textContent='Copied'})">Copy</button>
<a class="btn small" href="/invoices/${period}.json">JSON</a>
<h2>Actions</h2>
<form method="post" action="/invoices/${period}/recompute" style="display:inline"${st !== "computed" ? ` onsubmit="return confirm('This invoice is marked ${st}. Recompute anyway?')"` : ""}><button class="btn small primary" type="submit">Recompute</button></form>
${st === "computed" ? btn("drafted", "Mark drafted") : ""}${st !== "sent" ? btn("sent", "Mark sent") : ""}${st !== "computed" ? btn("computed", "Reopen") : ""}
<h2>Note for this month</h2>
<form method="post" action="/invoices/${period}/note"><textarea name="note" maxlength="2000" placeholder="Extra lines for the notes, one per line">${esc(row.note || "")}</textarea><button class="btn small" type="submit">Save note${st === "computed" ? " and recompute" : ""}</button></form>`, user);
}

async function storedRules(env) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'invoice_rules'").first();
  try { return r?.value ? JSON.parse(r.value) : {}; } catch { return {}; }
}
function rulesPage(user, rules, stored, err = "", draft = null) {
  const text = draft ?? JSON.stringify(stored ?? {}, null, 2);
  return layout("Invoice rules", `<p><a href="/invoices">← Member invoice</a></p>${err ? `<div class="banner danger">${esc(err)}</div>` : ""}
<h1>Invoice rules</h1>
<p class="muted">Only the settings you put here are stored; everything else uses the defaults. Saving recomputes every month that isn't drafted or sent yet.</p>
<form method="post" action="/invoices/rules"><label>Your settings (JSON)</label><textarea name="rules" style="min-height:18rem;font-family:monospace;font-size:.85rem">${esc(text)}</textarea>
<button class="btn primary" type="submit">Save rules</button></form>
<h2>In effect</h2><pre class="inv">${esc(JSON.stringify(rules, null, 2))}</pre>
<h2>What they mean</h2><ul class="muted" style="font-size:.9rem">
<li><b>mode</b>: "baseline": every member pays their expected amount for the month, or baseline_cents; the BKIA Fund covers the rest of the rent. "split": the landlord lines in split_lines are split by space, share = (personal sq ft + public area / members) / total_area_sqft.</li>
<li><b>member_types</b>: member types that get a line. Flex members pay a flat fee into the BKIA Fund and only show in the notes (flex_types, flex_rate_cents).</li>
<li><b>carry_balance</b>: fold earlier months' balance into this invoice ("both", "credit_only" or "none"). Members whose pays_by is in carry_skip_pays_by are never carried.</li>
<li><b>offsets</b>: recurring things a member pays for the shop, e.g. [{"member_id": 12, "cents": 8099, "label": "internet"}]. A dues_offset ledger row for the month replaces the rule.</li>
<li><b>subject</b> ({month} becomes the month name), <b>to</b>, <b>pay_to</b>, <b>ledger_link</b> (link text) and <b>ledger_url</b> (the sheet's https address), <b>greeting</b>, <b>due_day</b>, <b>signature</b>, <b>extra_notes</b>: the email text.</li></ul>`, user);
}

// Routes: /invoices, /invoices/rules, /invoices/compute, /invoices/YYYY-MM[.json], /invoices/YYYY-MM/(recompute|status|note)
export async function invoicesRoute(request, env, ctx, user, url) {
  if (!user) return null;
  if (user.role !== "admin") return redirect("/me");
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;
  if (method === "POST" && !sameOrigin(request)) return new Response("Forbidden", { status: 403 });
  if (path === "/invoices" && method === "GET") return listPage(env, user, url);
  if (path === "/invoices/rules" && method === "GET") return rulesPage(user, await getRules(env), await storedRules(env));
  if (path === "/invoices/rules" && method === "POST") {
    const o = await form(request);
    let parsed;
    try { parsed = JSON.parse(o.rules || "{}"); } catch { return rulesPage(user, await getRules(env), null, "That isn't valid JSON.", o.rules); }
    const v = validateRules(parsed);
    if (v.error) return rulesPage(user, await getRules(env), null, v.error, o.rules);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('invoice_rules', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(parsed)).run();
    const open = (await env.DB.prepare("SELECT period FROM member_invoices WHERE status = 'computed' ORDER BY period").all()).results;
    for (const r of open) await storeInvoice(env, r.period);
    return redirect("/invoices/rules");
  }
  if (path === "/invoices/compute" && method === "POST") {
    const o = await form(request);
    if (!validPeriod(o.period)) return redirect("/invoices?err=1");
    await storeInvoice(env, o.period);
    return redirect(`/invoices/${o.period}`);
  }
  let m = /^\/invoices\/(\d{4}-\d{2})\.json$/.exec(path);
  if (m && method === "GET" && validPeriod(m[1])) {
    const row = await env.DB.prepare("SELECT * FROM member_invoices WHERE period = ?").bind(m[1]).first();
    const h = { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" };
    if (!row) return new Response(JSON.stringify({ error: "not computed" }), { status: 404, headers: h });
    const d = loadLines(row);
    return new Response(JSON.stringify({ period: row.period, status: row.status, subject: row.subject, body: row.body, html_body: row.html_body || null, to: d.rules_used?.to || "", computed_at: row.computed_at, drafted_at: row.drafted_at, lines: d.members }), { headers: h });
  }
  m = /^\/invoices\/(\d{4}-\d{2})$/.exec(path);
  if (m && method === "GET" && validPeriod(m[1])) return detailPage(env, user, m[1]);
  m = /^\/invoices\/(\d{4}-\d{2})\/(recompute|status|note)$/.exec(path);
  if (m && method === "POST" && validPeriod(m[1])) {
    const p = m[1];
    const o = await form(request);
    if (m[2] === "recompute") { await storeInvoice(env, p, { force: true }); return redirect(`/invoices/${p}`); }
    const row = await env.DB.prepare("SELECT status FROM member_invoices WHERE period = ?").bind(p).first();
    if (!row) return redirect(`/invoices/${p}`);
    if (m[2] === "status") {
      if (!["computed", "drafted", "sent"].includes(o.status)) return redirect(`/invoices/${p}`);
      await env.DB.prepare("UPDATE member_invoices SET status = ?, drafted_at = CASE WHEN ? = 'drafted' THEN ? WHEN ? = 'computed' THEN NULL ELSE drafted_at END WHERE period = ?")
        .bind(o.status, o.status, nowIso(), o.status, p).run();
      return redirect(`/invoices/${p}`);
    }
    await env.DB.prepare("UPDATE member_invoices SET note = ? WHERE period = ?").bind((o.note || "").slice(0, 2000) || null, p).run();
    if (row.status === "computed") await storeInvoice(env, p);
    return redirect(`/invoices/${p}`);
  }
  return null;
}

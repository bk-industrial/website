// BKIA Finances: the monthly member invoice, in the format the board has been mailing. Rules live in settings 'invoice_rules' (JSON)
// so Gabe can adjust them on /invoices/rules without a deploy. The worker never sends the invoice: a monthly
// routine reads member_invoices and puts the text in a Gmail draft for Gabe's Send.
// Privacy: never log names, emails, amounts or bodies.
import { esc, money, nowIso, nyTime, addMonths, periodLabel, validPeriod, redirect, sameOrigin, form, layout, table } from "./lib.js";
import { t, plain, attr, tGroup, raw } from "./text.js";

// The email's fixed sentences are in text.json under invoice_email; the board's own settings stay on /invoices/rules.
const E = (key, vars) => plain(`invoice_email.${key}`, vars);
import { memberBalance } from "./expenses.js";
import { audit, changes } from "./records.js";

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
  carry_balance: "both",       // 'both' | 'credit_only' | 'none': fold earlier months' balance into this invoice
  carry_skip_pays_by: ["direct_ach"],
  offsets: [],                 // [{member_id, cents, label}] recurring things a member pays for the shop (counts as paid)
  subject: E("default_subject", { month: "{month}" }),
  to: "",
  pay_to: "",
  ledger_link: "",            // link text for the shared sheet, e.g. "Shop Cost"
  ledger_url: "",             // https address of the shared sheet (HTML email only)
  greeting: E("default_greeting"),
  due_day: 1,
  signature: E("default_signature"),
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
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { error: plain("invoices.errors.not_object") };
  for (const [k, v] of Object.entries(obj)) {
    if (!RULE_TYPES[k]) return { error: plain("invoices.errors.unknown_setting", { key: k }) };
    if (!RULE_TYPES[k](v)) return { error: plain("invoices.errors.wrong_type", { key: k }) };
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
const listJoin = (a) => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} ${E("list_and")} ${a[a.length - 1]}`);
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
    const offsetLabel = rule?.label || E("default_offset_label");
    const paid = sumBy(mine.filter((l) => l.kind === "dues"));
    let carry = 0;
    if (rules.carry_balance !== "none" && !rules.carry_skip_pays_by.includes(m.pays_by)) {
      const b = await memberBalance(env, m.id, addMonths(period, -1));
      carry = rules.carry_balance === "credit_only" ? Math.min(0, b.balance) : b.balance;
    }
    const due = charge - credits - offsets - paid + carry;
    const X = (key, vars) => E(`explain.${key}`, vars);
    const parts = [source === "paused" ? X("paused") : X(source === "split" ? "share" : "monthly", { amount: money(charge) })];
    if (credits > 0) parts.push(X("shop_expenses", { amount: money(credits) }));
    if (credits < 0) parts.push(X("reimbursed", { amount: money(-credits) }));
    if (offsets) parts.push(X("offset", { amount: money(offsets), label: offsetLabel }));
    if (paid) parts.push(X("already_paid", { amount: money(paid) }));
    if (carry > 0) parts.push(X("carry_owed", { amount: money(carry) }));
    if (carry < 0) parts.push(X("carry_credit", { amount: money(-carry) }));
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
  const N = (key, vars) => E(`notes.${key}`, vars);
  const notes = [];
  if (d.electricity_cents > 0) {
    let pct = 0;
    if (d.prev_electricity_cents > 0) pct = Math.round(((d.electricity_cents - d.prev_electricity_cents) / d.prev_electricity_cents) * 100);
    const amount = money(d.electricity_cents);
    notes.push(pct > 0 ? N("electricity_more", { amount, pct }) : pct < 0 ? N("electricity_less", { amount, pct: -pct }) : N("electricity", { amount }));
  }
  // Other landlord lines (heat in winter, etc.) are BKIA costs paid from the Fund, like electricity.
  const others = new Map();
  for (const l of d.landlord_lines || []) {
    if (l.line === "rent" || l.line === "electricity") continue;
    const label = /heat/i.test(l.note || "") ? N("heat") : (String(l.note || "").trim() || N("other_charges"));
    others.set(label, (others.get(label) || 0) + l.cents);
  }
  for (const [label, cents] of others) if (cents > 0) notes.push(N("other_line", { label, amount: money(cents) }));
  if (d.rent_cents > 0) {
    if (d.mode === "baseline") notes.push(d.fund_covers_cents > 0 ? N("rent_fund", { rent: money(d.rent_cents), members: money(d.charges_total_cents), fund: money(d.fund_covers_cents) }) : N("rent", { rent: money(d.rent_cents) }));
    else notes.push(N("rent_split", { rent: money(d.split_total_cents), count: d.members.filter((m) => m.source === "split").length }));
  } else notes.push(N("rent_missing"));
  const withCredits = d.members.filter((m) => m.credits_cents > 0).map((m) => m.name);
  notes.push(withCredits.length ? N("receipts", { names: listJoin(withCredits) }) : N("no_receipts"));
  if (d.flex.intake_cents > 0) notes.push(N("flex", { count: halfCount(d.flex.count), amount: money(d.flex.intake_cents) }));
  for (const n of [...rules.extra_notes, ...String(adminNote || "").split(/\r?\n/)]) if (n.trim()) notes.push(n.trim());
  return notes;
}

export function buildBody(rules, d, adminNote = "") {
  const B = (key, vars) => E(`text.${key}`, vars);
  const month = periodLabel(d.period);
  const due = { month: month.split(" ")[0], day: ordinal(rules.due_day) };
  const L = [rules.greeting, ""];
  L.push(rules.ledger_link ? B("intro_ledger", { link: rules.ledger_link }) : B("intro"));
  L.push(rules.pay_to ? B("pay_to", { pay_to: rules.pay_to, ...due }) : B("pay", due), "");
  const notes = buildNotes(rules, d, adminNote);
  L.push(B("notes_heading"), "");
  for (const n of notes) L.push(`  - ${n}`);
  L.push("", B("owes_heading", { month }), "");
  const w = Math.max(8, ...d.members.map((m) => m.name.length)) + 2;
  for (const m of d.members) {
    let extra = "";
    if (m.source === "paused" && m.due_cents === 0) extra = `  (${E("explain.paused")})`;
    else if (m.explain !== E("explain.monthly", { amount: money(m.charge_cents) })) extra = `  (${m.explain})`;
    if (m.due_cents < 0) extra += `, ${B("credit_carry", { amount: money(-m.due_cents) })}`;
    L.push(`  ${(m.name + " ").padEnd(w, ".")} ${money(Math.max(0, m.due_cents))}${extra}`);
  }
  L.push("", E("closing"), "", rules.signature);
  return L.join("\n");
}

// HTML version in the layout Jesse used for the board's invoices (Jun 2025 - Aug 2026): intro with the sheet
// link, notes as bullets, then the split table with members as columns and "Owed" in bold on the last line.
// Inline styles only, so Gmail keeps them. Amounts are shown the sheet's way: what a member owes is negative.
export function buildHtml(rules, d, adminNote = "") {
  const month = periodLabel(d.period);
  const due = { month: month.split(" ")[0], day: ordinal(rules.due_day) };
  const H_ = (key, vars) => t(`invoice_email.html.${key}`, vars);
  const rowLabel = (key) => esc(E(`html.rows.${key}`));
  const signed = (c) => (c < 0 ? `-${money(-c)}` : money(c));
  const cell = "overflow:hidden;padding:2px 3px;vertical-align:bottom;border:1px solid rgb(204,204,204)";
  const num = `${cell};text-align:right`;
  const td = (v, style = num) => `<td style="${style}">${v}</td>`;
  const area = d.total_area_sqft || rules.total_area_sqft;
  const M = d.members || [];
  const row = (label, f, style = num) => `<tr style="height:21px">${td(label, cell)}${M.map((m) => td(f(m), style)).join("")}</tr>`;
  const pay = esc(rules.pay_to || E("default_pay_method")).replace(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (e) => `<b><a href="mailto:${e}">${e}</a></b>`);
  const link = rules.ledger_url ? `<a href="${esc(rules.ledger_url)}">${esc(rules.ledger_link || E("default_link_text"))}</a>` : esc(rules.ledger_link || "");
  const H = [];
  H.push(`<div dir="ltr">${esc(rules.greeting)}`);
  H.push(`<div><br></div><div>${link ? H_("intro_ledger", { link: raw(link) }) : H_("intro")} ${H_("pay", { pay: raw(pay), bold: raw(`<b>${H_("in_bold")}</b>`), ...due })}</div>`);
  H.push(`<div><br></div><div>${t("invoice_email.text.notes_heading")}</div><div><ul>${buildNotes(rules, d, adminNote).map((n) => `<li style="margin-left:15px">${esc(n)}</li>`).join("")}</ul></div>`);
  H.push(`<div>${H_("table_heading")}</div><div><table cellspacing="0" cellpadding="0" dir="ltr" border="1" style="table-layout:fixed;font-size:10pt;font-family:Arial;border-collapse:collapse;border-style:none"><tbody>`);
  H.push(`<tr style="height:21px">${td("", cell)}${M.map((m) => td(esc(m.name), `${cell};font-weight:bold`)).join("")}</tr>`);
  H.push(row(rowLabel("space"), (m) => esc(String(m.weight_sqft ?? rules.default_weight_sqft)), `${num};color:rgb(74,134,232)`));
  H.push(row(rowLabel("paid"), (m) => money((m.expense_cents ?? Math.max(0, m.credits_cents)) + m.offsets_cents)));
  H.push(row(rowLabel("received"), (m) => money(m.received_cents ?? Math.max(0, -m.credits_cents))));
  H.push(row(rowLabel("percent"), (m) => `${(((m.weight_sqft ?? rules.default_weight_sqft) / area) * 100).toFixed(2)}%`));
  if (M.some((m) => m.paid_cents)) H.push(row(rowLabel("already_paid"), (m) => money(m.paid_cents)));
  if (M.some((m) => m.carry_cents)) H.push(row(rowLabel("earlier"), (m) => signed(-m.carry_cents)));
  H.push(row(rowLabel(d.mode === "split" ? "share" : "baseline"), (m) => signed(-m.charge_cents), `${num};color:rgb(60,120,216)`));
  H.push(row(rowLabel("split"), (m) => signed(-(m.split_cents ?? 0))));
  H.push(row(rowLabel("owed"), (m) => signed(-m.due_cents), `${num};font-weight:bold`));
  H.push(`</tbody></table></div>`);
  H.push(`<div><br></div><div>${t("invoice_email.closing")}</div><div><br></div>`);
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
const STATUS_CLASS = { sent: "ok", drafted: "info", computed: "warn" };
const INV_STATUS = tGroup("labels.invoice_status");
const badge = (cls, html) => `<span class="badge ${cls}">${html}</span>`;
const statusBadge = (s) => { const k = STATUS_CLASS[s] ? s : "computed"; return badge(STATUS_CLASS[k], esc(INV_STATUS[k])); };
const label = (groupKey, v) => esc(tGroup(groupKey)[v] || v || "");
const back = () => `<p class="back"><a href="/invoices">${t("common.back_to", { page: plain("invoices.title") })}</a></p>`;
function loadLines(row) { try { return JSON.parse(row.lines_json); } catch { return { members: [] }; } }

// Where a month's invoice stands. "Approved" has no stored state yet: it counts as done only once the invoice
// went to members, and otherwise shows as the step after "Sent to Jesse" without claiming it happened.
function invoiceStage(row, bills) {
  const st = row?.status;
  const toJesse = st === "drafted" || st === "sent" || !!row?.drafted_at;
  const sent = st === "sent";
  const done = { bills: bills > 0 || !!row, worked: !!row, to_jesse: toJesse, approved: sent, to_members: sent };
  const lead = sent ? "invoices.lead.sent" : toJesse ? "invoices.lead.drafted" : row ? "invoices.lead.computed" : "invoices.lead.bills";
  const next = sent ? "invoices.next.sent" : toJesse ? "invoices.next.drafted" : row ? "invoices.next.computed" : "invoices.next.bills";
  return { done, lead, next };
}
const STEPS = [["bills", "invoices.steps.bills"], ["worked", "invoices.steps.worked"], ["to_jesse", "invoices.steps.to_jesse"], ["approved", "invoices.steps.approved"], ["to_members", "invoices.steps.to_members"]];
const STEP_STATE = { done: "invoices.step_state.done", next: "invoices.step_state.next", later: "invoices.step_state.later" };
const STEP_MARK = { done: "✓", next: "→", later: "○" };
function stepList(done) {
  const next = STEPS.find(([k]) => !done[k])?.[0];
  return `<ol style="list-style:none;padding:0;margin:.6rem 0">${STEPS.map(([k, key]) => {
    const state = done[k] ? "done" : k === next ? "next" : "later";
    return `<li style="display:flex;gap:.6rem;align-items:center;min-height:44px;border-bottom:1px solid #ccc${state === "next" ? ";font-weight:700" : state === "later" ? ";color:var(--muted)" : ""}"><span aria-hidden="true" style="width:1.4rem;text-align:center">${STEP_MARK[state]}</span><span>${t(key)}</span><span class="vh">${t(STEP_STATE[state])}</span></li>`;
  }).join("")}</ol>`;
}

async function listPage(env, user, url) {
  const invs = (await env.DB.prepare("SELECT period, subject, status, computed_at, drafted_at, lines_json FROM member_invoices ORDER BY period DESC").all()).results;
  const ll = (await env.DB.prepare("SELECT period, COUNT(*) AS n, SUM(cents) AS c FROM ledger WHERE kind = 'landlord_invoice' GROUP BY period").all()).results;
  const llMap = new Map(ll.map((r) => [r.period, r]));
  const invMap = new Map(invs.map((i) => [i.period, i]));
  const periods = [...new Set([...invMap.keys(), ...llMap.keys()])].sort().reverse();
  const rowFor = (p) => {
    const i = invMap.get(p), l = llMap.get(p);
    const d = i ? loadLines(i) : null;
    return `<tr><td><a href="/invoices/${p}">${esc(periodLabel(p))}</a></td><td class="n">${l ? money(l.c) : `<span class="muted">${t("invoices.none")}</span>`}</td><td class="n">${d ? money(d.due_total_cents) : ""}</td><td>${i ? statusBadge(i.status) : badge("mute", t("invoices.not_computed"))}</td><td>${i ? esc(nyTime(i.computed_at)) : ""}</td></tr>`;
  };
  const head = `<tr><th>${t("invoices.col_month")}</th><th class="n">${t("invoices.col_landlord")}</th><th class="n">${t("invoices.col_owe")}</th><th>${t("invoices.col_status")}</th><th>${t("invoices.col_computed")}</th></tr>`;
  const err = url.searchParams.get("err") ? `<div class="banner danger">${t("invoices.bad_month")}</div>` : "";
  let lead = `<p style="font-size:1.3rem;margin:.4rem 0">${t("invoices.empty")}</p>`;
  if (periods.length) {
    const p = periods[0];
    const row = invMap.get(p), bills = llMap.get(p)?.n || 0;
    const { done, lead: leadKey } = invoiceStage(row, bills);
    const month = periodLabel(p).split(" ")[0];
    const act = row ? `<a class="btn primary" href="/invoices/${p}">${t("invoices.open", { month })}</a>`
      : `<form method="post" action="/invoices/${p}/recompute"><button class="btn primary" type="submit">${t("invoices.work_out", { month })}</button></form>`;
    const d = row ? loadLines(row) : null;
    lead = `<div class="card"><h2 style="margin:0 0 .3rem">${esc(periodLabel(p))}</h2>
<p style="font-size:1.15rem;margin:.2rem 0">${t(leadKey, { month: periodLabel(p) })}</p><p>${t(invoiceStage(row, bills).next, { since: row?.drafted_at ? nyTime(row.drafted_at) : "" })}</p>${bills ? `<p class="muted">${t("invoices.lead_bills", { amount: money(llMap.get(p).c) })}${d ? ` ${t("invoices.lead_total", { amount: money(d.due_total_cents) })}` : ""}</p>` : ""}
${stepList(done)}${act}</div>`;
  }
  const past = periods.slice(1);
  return layout(plain("invoices.title"), `${err}<h1>${t("invoices.title")}</h1>
${lead}
${past.length ? `<details><summary>${t("invoices.past", { count: past.length })}</summary>${table(head + past.map(rowFor).join(""))}</details>` : ""}
<details><summary>${t("invoices.compute_heading")}</summary><form method="post" action="/invoices/compute"><label>${t("invoices.compute_month")}</label><input type="month" name="period" placeholder="${attr("invoices.compute_placeholder")}" required><button class="btn small primary" type="submit">${t("invoices.compute")}</button></form></details>
<p class="back"><a href="/invoices/rules">${t("invoices.rules_link")}</a></p>
<p class="muted">${t("invoices.help")}</p>`, user);
}

async function detailPage(env, user, period) {
  const row = await env.DB.prepare("SELECT * FROM member_invoices WHERE period = ?").bind(period).first();
  if (!row) {
    return layout(periodLabel(period), `${back()}<h1>${esc(periodLabel(period))}</h1><p>${t("invoices.not_computed_yet")}</p>
<form method="post" action="/invoices/${period}/recompute"><button class="btn primary" type="submit">${t("invoices.compute_now")}</button></form>`, user);
  }
  const d = loadLines(row);
  const members = d.members || [];
  const tbl = members.map((m) => `<tr><td>${esc(m.name)}${m.status !== "active" ? ` ${badge("mute", label("labels.status", m.status))}` : ""}${m.pays_by === "direct_ach" ? ` ${badge("info", t("invoices.direct_ach"))}` : ""}</td><td class="n">${money(m.charge_cents)}<br><small class="muted">${label("labels.charge_source", m.source)}</small></td><td class="n">${m.credits_cents ? money(m.credits_cents) : ""}</td><td class="n">${m.offsets_cents ? money(m.offsets_cents) : ""}</td><td class="n">${m.paid_cents ? money(m.paid_cents) : ""}</td><td class="n">${m.carry_cents ? money(m.carry_cents) : ""}</td><td class="n"><b>${money(m.due_cents)}</b></td></tr>`).join("");
  const credits = members.flatMap((m) => (m.credit_items || []).map((c) => ({ ...c, name: m.name })));
  const credTbl = credits.length ? table(`<tr><th>${t("invoices.col_member")}</th><th>${t("invoices.col_vendor")}</th><th class="n">${t("invoices.col_amount")}</th><th>${t("invoices.col_expense")}</th></tr>${credits.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.vendor)}</td><td class="n">${money(c.cents)}</td><td>${c.expense_id ? `<a href="/expenses/${Number(c.expense_id)}">#${Number(c.expense_id)}</a>` : `<span class="muted">${t("invoices.ledger_ref", { id: Number(c.ledger_id) })}</span>`}</td></tr>`).join("")}`) : `<p class="muted">${t("invoices.credits_empty")}</p>`;
  const ll = (d.landlord_lines || []).map((l) => `<tr><td>${esc(l.suite || "")}</td><td>${esc(l.invoice_no || "")}</td><td>${label("labels.line", l.line)}</td><td class="n">${money(l.cents)}</td></tr>`).join("");
  const warn = d.recomputed_after ? `<div class="banner danger">${t(d.recomputed_after === "sent" ? "invoices.recomputed_sent" : "invoices.recomputed_drafted")}</div>` : "";
  const st = row.status;
  const btn = (to, key) => `<form method="post" action="/invoices/${period}/status" style="display:inline"><input type="hidden" name="status" value="${to}"><button class="btn small" type="submit">${t(key)}</button></form>`;
  const meta = { mode: label("labels.invoice_mode", d.mode), computed: nyTime(row.computed_at), drafted: row.drafted_at ? nyTime(row.drafted_at) : "" };
  const stage = invoiceStage(row, 1);
  const copied = esc(JSON.stringify(plain("invoices.copied")));
  const confirmRecompute = st !== "computed" ? ` onsubmit="return confirm(${esc(JSON.stringify(plain("invoices.recompute_confirm", { status: INV_STATUS[st] || st })))})"` : "";
  return layout(periodLabel(period), `${back()}${warn}
<h1>${esc(periodLabel(period))} ${statusBadge(st)}</h1>
<p style="font-size:1.15rem;margin:.4rem 0">${t(stage.lead, { month: periodLabel(period) })}</p>
<p>${t(stage.next, { since: row.drafted_at ? nyTime(row.drafted_at) : "" })}</p>
${stepList(stage.done)}
<p class="muted">${t(row.drafted_at ? "invoices.meta_drafted" : "invoices.meta", { ...meta, mode: raw(meta.mode) })}</p>
<h2>${t("invoices.breakdown")}</h2>
${table(`<tr><th>${t("invoices.col_member")}</th><th class="n">${t("invoices.col_due")}</th></tr>${members.map((m) => `<tr><td>${esc(m.name)}</td><td class="n"><b>${money(m.due_cents)}</b></td></tr>`).join("")}<tr><th>${t("common.total")}</th><th class="n">${money(d.due_total_cents)}</th></tr>`)}
<details><summary>${t("invoices.every_column")}</summary>
${table(`<tr><th>${t("invoices.col_member")}</th><th class="n">${t("invoices.col_charge")}</th><th class="n">${t("invoices.col_credits")}</th><th class="n">${t("invoices.col_offsets")}</th><th class="n">${t("invoices.col_paid")}</th><th class="n">${t("invoices.col_carried")}</th><th class="n">${t("invoices.col_due")}</th></tr>${tbl}
<tr><th>${t("common.total")}</th><th class="n">${money(d.charges_total_cents)}</th><th></th><th></th><th></th><th></th><th class="n">${money(d.due_total_cents)}</th></tr>`)}</details>
<p class="muted">${t("invoices.summary", { rent: money(d.rent_cents), electricity: money(d.electricity_cents), fund: money(d.fund_covers_cents), flex: money(d.flex?.intake_cents || 0) })}</p>
<h2>${t("invoices.landlord_heading")}</h2>${table(`<tr><th>${t("invoices.col_suite")}</th><th>${t("invoices.col_no")}</th><th>${t("invoices.col_line")}</th><th class="n">${t("invoices.col_amount")}</th></tr>${ll || `<tr><td colspan="4" class="muted">${t("invoices.landlord_empty")}</td></tr>`}`)}
<h2>${t("invoices.credits_heading")}</h2>${credTbl}
<h2>${t("invoices.email_heading")}</h2>
<p><b>${t("invoices.to")}</b> ${d.rules_used?.to ? esc(d.rules_used.to) : t("invoices.no_to")}<br><b>${t("invoices.subject")}</b> ${esc(row.subject)}</p>
${row.html_body ? `<p class="muted">${t("invoices.gmail_version")}</p><div id="invhtml" style="background:#fff;color:#000;padding:1rem;overflow-x:auto;border:1px solid #ccc">${row.html_body}</div>
<p class="muted">${t("invoices.plain_version")}</p>` : `<p class="muted">${t("invoices.plain_only")}</p>`}
<pre class="inv" id="inv">${esc(row.body)}</pre>
<button class="btn small" type="button" onclick="navigator.clipboard.writeText(document.getElementById('inv').innerText).then(()=>{this.textContent=${copied}})">${t("invoices.copy")}</button>
<a class="btn small" href="/invoices/${period}.json">${t("invoices.json")}</a>
<details><summary>${t("invoices.actions")}</summary><p class="muted">${t("invoices.actions_help")}</p>
<form method="post" action="/invoices/${period}/recompute" style="display:inline"${confirmRecompute}><button class="btn small primary" type="submit">${t("invoices.recompute")}</button></form>
${st === "computed" ? btn("drafted", "invoices.mark_drafted") : ""}${st !== "sent" ? btn("sent", "invoices.mark_sent") : ""}${st !== "computed" ? btn("computed", "invoices.reopen") : ""}</details>
<h2>${t("invoices.note_heading")}</h2>
<form method="post" action="/invoices/${period}/note"><textarea name="note" maxlength="2000" placeholder="${attr("invoices.note_placeholder")}">${esc(row.note || "")}</textarea><button class="btn small" type="submit">${t(st === "computed" ? "invoices.save_note_recompute" : "invoices.save_note")}</button></form>`, user);
}

async function storedRules(env) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'invoice_rules'").first();
  try { return r?.value ? JSON.parse(r.value) : {}; } catch { return {}; }
}
function rulesPage(user, rules, stored, err = "", draft = null) {
  const text = draft ?? JSON.stringify(stored ?? {}, null, 2);
  const help = Object.entries(tGroup("invoices.rules_help")).map(([k, v]) => `<li><b>${esc(k)}</b>: ${esc(v)}</li>`).join("\n");
  return layout(plain("invoices.rules_title"), `${back()}${err ? `<div class="banner danger">${esc(err)}</div>` : ""}
<h1>${t("invoices.rules_title")}</h1>
<p class="muted">${t("invoices.rules_help_intro")}</p>
<form method="post" action="/invoices/rules"><label>${t("invoices.rules_label")}</label><textarea name="rules" style="min-height:18rem;font-family:monospace;font-size:.85rem">${esc(text)}</textarea>
<button class="btn primary" type="submit">${t("invoices.rules_save")}</button></form>
<h2>${t("invoices.rules_in_effect")}</h2><pre class="inv">${esc(JSON.stringify(rules, null, 2))}</pre>
<h2>${t("invoices.rules_meaning")}</h2><ul class="muted" style="font-size:.9rem">
${help}</ul>`, user);
}

// Routes: /invoices, /invoices/rules, /invoices/compute, /invoices/YYYY-MM[.json], /invoices/YYYY-MM/(recompute|status|note)
export async function invoicesRoute(request, env, ctx, user, url) {
  if (!user) return null;
  if (user.role !== "admin") return redirect("/me");
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;
  if (method === "POST" && !sameOrigin(request)) return new Response(plain("errors.forbidden"), { status: 403 });
  if (path === "/invoices" && method === "GET") return listPage(env, user, url);
  if (path === "/invoices/rules" && method === "GET") return rulesPage(user, await getRules(env), await storedRules(env));
  if (path === "/invoices/rules" && method === "POST") {
    const o = await form(request);
    let parsed;
    try { parsed = JSON.parse(o.rules || "{}"); } catch { return rulesPage(user, await getRules(env), null, plain("invoices.errors.bad_json"), o.rules); }
    const v = validateRules(parsed);
    if (v.error) return rulesPage(user, await getRules(env), null, v.error, o.rules);
    const before = (await storedRules(env)) || {};
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('invoice_rules', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(parsed)).run();
    await audit(env, user.email, "invoice_rules", "settings", changes(before, parsed, [...new Set([...Object.keys(before), ...Object.keys(parsed)])]));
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
    if (!row) return new Response(JSON.stringify({ error: plain("invoices.json_not_computed") }), { status: 404, headers: h });
    const d = loadLines(row);
    return new Response(JSON.stringify({ period: row.period, status: row.status, subject: row.subject, body: row.body, html_body: row.html_body || null, to: d.rules_used?.to || "", computed_at: row.computed_at, drafted_at: row.drafted_at, lines: d.members }), { headers: h });
  }
  m = /^\/invoices\/(\d{4}-\d{2})$/.exec(path);
  if (m && method === "GET" && validPeriod(m[1])) return detailPage(env, user, m[1]);
  m = /^\/invoices\/(\d{4}-\d{2})\/(recompute|status|note)$/.exec(path);
  if (m && method === "POST" && validPeriod(m[1])) {
    const p = m[1];
    const o = await form(request);
    if (m[2] === "recompute") { await storeInvoice(env, p, { force: true }); await audit(env, user.email, "invoice_recompute", `invoice:${p}`, null); return redirect(`/invoices/${p}`); }
    const row = await env.DB.prepare("SELECT status FROM member_invoices WHERE period = ?").bind(p).first();
    if (!row) return redirect(`/invoices/${p}`);
    if (m[2] === "status") {
      if (!["computed", "drafted", "sent"].includes(o.status)) return redirect(`/invoices/${p}`);
      await env.DB.prepare("UPDATE member_invoices SET status = ?, drafted_at = CASE WHEN ? = 'drafted' THEN ? WHEN ? = 'computed' THEN NULL ELSE drafted_at END WHERE period = ?")
        .bind(o.status, o.status, nowIso(), o.status, p).run();
      await audit(env, user.email, "invoice_status", `invoice:${p}`, { status: [row.status, o.status] });
      return redirect(`/invoices/${p}`);
    }
    await env.DB.prepare("UPDATE member_invoices SET note = ? WHERE period = ?").bind((o.note || "").slice(0, 2000) || null, p).run();
    await audit(env, user.email, "invoice_note", `invoice:${p}`, { note: (o.note || "").slice(0, 2000) || null });
    if (row.status === "computed") await storeInvoice(env, p);
    return redirect(`/invoices/${p}`);
  }
  return null;
}

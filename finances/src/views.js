// Admin dashboard pages (read-only views): Home, Dues, Board update (Fund), More, Landlord, Deposits, Sheet check.
// Redesign (Dec 27 2026): each page opens with one sentence for its job, then the next act, then the rows.
// Data is loaded once per request and the numbers are worked out in plain functions (easy to test).
// Every word on these pages comes from text.json (see text.js).
import { esc, money, cash, layout, addMonths, periodLabel, validPeriod, nyDate, nyTime, table } from "./lib.js";
import { t, plain, tGroup, raw } from "./text.js";
import { gapStatus } from "./reconcile.js";
import { boardFacts, boardSection, reserveForm } from "./board.js";

// ---------- labels ----------
export const KIND_LABEL = tGroup("labels.kind");
export const ACCOUNT_LABEL = tGroup("labels.account");
export const PAYS_LABEL = tGroup("labels.pays_by");
export const TYPE_LABEL = tGroup("labels.type");
export const STATUS_LABEL = tGroup("labels.status");
export const SOURCE_LABEL = tGroup("labels.source");
export const CONFIDENCE_LABEL = tGroup("labels.confidence");
export const LINE_LABEL = tGroup("labels.line");
export const IN_KINDS = ["dues", "dues_offset", "deposit_in", "other_in"];
export const OUT_KINDS = ["deposit_refund", "landlord_payment", "reimbursement", "other_out"];

// text is already HTML-safe (from t()); title is plain and escaped here.
export function badge(text, cls = "mute", title = "") {
  return `<span class="badge ${cls}"${title ? ` title="${esc(title)}"` : ""}>${text}</span>`;
}
export const personalBadge = () => badge(t("badges.personal"), "info", plain("badges.personal_title"));
export function confBadge(c) {
  if (c === "inferred") return badge(t("badges.inferred"), "warn", plain("badges.inferred_title"));
  if (c === "unverified") return badge(t("badges.unverified"), "info", plain("badges.unverified_title"));
  return "";
}
const DUES_CLASS = { paid: "ok", paid_late: "warn", partial: "warn", missing: "bad", due: "mute", paused: "mute", unverified: "info", not_expected: "info", own: "mute" };
const DUES_STATUS = tGroup("dues_status");
export const duesBadge = (s) => badge(esc(DUES_STATUS[s]), DUES_CLASS[s]);
const CMP_CLASS = { agree: "ok", differ: "bad", only_sheet: "warn", only_dash: "warn" };
const CMP = tGroup("compare_state");
export const cmpBadge = (s) => badge(esc(CMP[s]), CMP_CLASS[s]);
const label = (map, v) => esc(map[v] || v || "");

const sum = (arr, f = (x) => x.cents) => arr.reduce((a, x) => a + (Number(f(x)) || 0), 0);
const n = (x) => `<td class="n">${x === null || x === undefined || x === "" ? "" : money(x)}</td>`;
const nh = (x) => `<th class="n">${x === null || x === undefined || x === "" ? "" : money(x)}</th>`;
const th = (key, cls = "") => `<th${cls ? ` class="${cls}"` : ""}>${key ? t(key) : ""}</th>`;
const head = (cols) => `<thead><tr>${cols.map(([k, c]) => th(k, c)).join("")}</tr></thead>`;
const emptyRow = (cols, html) => `<tr><td colspan="${cols}" class="muted">${html}</td></tr>`;
const pageLink = (href, key) => raw(`<a href="${href}">${t(key)}</a>`);
const shortDate = (d) => (d ? new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "");

// ---------- data ----------
export async function loadData(env) {
  const [members, expected, ledger, sheet, synced] = await Promise.all([
    env.DB.prepare("SELECT * FROM members ORDER BY sort, name").all(),
    env.DB.prepare("SELECT * FROM expected").all(),
    env.DB.prepare("SELECT * FROM ledger ORDER BY txn_date, id").all(),
    env.DB.prepare("SELECT * FROM sheet_rows ORDER BY row_date, id").all(),
    env.DB.prepare("SELECT value FROM settings WHERE key = 'sheet_synced_at'").first(),
  ]);
  const byId = new Map(members.results.map((m) => [m.id, m]));
  return { members: members.results, byId, expected: expected.results, ledger: ledger.results, sheet: sheet.results, syncedAt: synced ? synced.value : null };
}

export function periodsWithData(d) {
  const s = new Set();
  for (const e of d.expected) s.add(e.period);
  for (const l of d.ledger) if (["dues", "dues_offset", "landlord_invoice", "landlord_payment", "deposit_in", "deposit_refund"].includes(l.kind)) s.add(l.period);
  for (const r of d.sheet) if (r.period && r.kind !== "internal") s.add(r.period);
  const first = d.expected.length ? d.expected.map((e) => e.period).sort()[0] : null;
  return [...s].filter(validPeriod).filter((p) => !first || p >= first).sort();
}
// Latest period with expected rows that isn't in the future; else the latest one; else this month.
export function defaultPeriod(d, today = nyDate()) {
  const now = today.slice(0, 7);
  const exp = [...new Set(d.expected.map((e) => e.period))].sort();
  const past = exp.filter((p) => p <= now);
  return past.length ? past[past.length - 1] : exp.length ? exp[exp.length - 1] : now;
}
export function pickPeriod(url, d) {
  const m = url.searchParams.get("m");
  return validPeriod(m) ? m : defaultPeriod(d);
}

// ---------- dues ----------
export function duesStatus({ expected, received, lastDuesDate, paysBy, period, today }) {
  if (expected === null || expected === undefined) return received > 0 ? "not_expected" : null;
  if (expected === 0) return "paused";
  if (paysBy === "none") return "own";
  if (received >= expected) return lastDuesDate && lastDuesDate > `${period}-05` ? "paid_late" : "paid";
  if (received > 0) return "partial";
  if (paysBy === "direct_ach") return "unverified";
  return today <= `${period}-05` ? "due" : "missing";
}

export function duesFor(d, period, today = nyDate()) {
  const exp = new Map(d.expected.filter((e) => e.period === period).map((e) => [e.member_id, e]));
  const pay = d.ledger.filter((l) => l.period === period && (l.kind === "dues" || l.kind === "dues_offset"));
  const sheetDues = d.sheet.filter((r) => r.period === period && r.kind === "dues");
  // Approved shop expenses a member paid for count toward what they owe (Jesse's rule: $750 less receipts).
  const credits = d.ledger.filter((l) => l.period === period && l.kind === "expense" && l.account === "member_paid" && l.member_id);
  const ids = new Set([...exp.keys(), ...pay.filter((p) => p.member_id).map((p) => p.member_id)]);
  const rows = [];
  for (const m of d.members) {
    if (!ids.has(m.id)) continue;
    const e = exp.get(m.id);
    const p = pay.filter((x) => x.member_id === m.id);
    if (m.status === "left" && !p.length && !(e && e.cents)) continue; // former members with nothing this month
    const cr = credits.filter((x) => x.member_id === m.id);
    const cashIn = sum(p.filter((x) => x.kind === "dues"));
    const received = sum(p) + sum(cr);
    const duesOnly = p.filter((x) => x.kind === "dues").map((x) => x.txn_date).sort();
    const sheetRows = sheetDues.filter((r) => r.member_id === m.id);
    const sheet = sheetRows.length ? sum(sheetRows, (r) => Math.abs(r.cents)) : null;
    rows.push({
      member: m, expected: e ? e.cents : null, expNote: e ? e.note : null, received,
      credits: sum(cr), business: sum(p.filter((x) => !x.personal)), personal: sum(p.filter((x) => x.personal)), payments: p,
      status: duesStatus({ expected: e ? e.cents : null, received, lastDuesDate: duesOnly[duesOnly.length - 1], paysBy: m.pays_by, period, today }),
      inferred: p.some((x) => x.confidence === "inferred"), unverified: p.some((x) => x.confidence === "unverified"),
      cashDues: cashIn, sheet, sheetOk: sheet === null ? null : sheet === cashIn,
    });
  }
  const unmatched = pay.filter((p) => !p.member_id);
  const t = {
    expected: sum(rows, (r) => r.expected || 0), received: sum(rows, (r) => r.received) + sum(unmatched),
    business: sum(rows, (r) => r.business) + sum(unmatched.filter((x) => !x.personal)), personal: sum(rows, (r) => r.personal) + sum(unmatched.filter((x) => x.personal)),
    offsets: sum(pay.filter((x) => x.kind === "dues_offset")),
    missing: 0, missingCount: 0, unverified: 0, unverifiedCount: 0, sheet: sum(sheetDues, (r) => Math.abs(r.cents)),
  };
  for (const r of rows) {
    if (r.status === "missing" || r.status === "partial") { t.missing += r.expected - r.received; t.missingCount++; }
    if (r.status === "unverified") { t.unverified += r.expected; t.unverifiedCount++; }
  }
  return { rows, unmatched, totals: t };
}

// ---------- landlord ----------
export function landlordFor(d) {
  const periods = [...new Set(d.ledger.filter((l) => l.kind === "landlord_invoice" || l.kind === "landlord_payment").map((l) => l.period))].sort().reverse();
  return periods.map((p) => {
    const invoices = d.ledger.filter((l) => l.period === p && l.kind === "landlord_invoice");
    const payments = d.ledger.filter((l) => l.period === p && l.kind === "landlord_payment");
    const invoiced = sum(invoices), paid = sum(payments);
    const late = payments.filter((x) => x.txn_date > `${p}-10`);
    return { period: p, invoices, payments, invoiced, paid, paidPersonal: sum(payments.filter((x) => x.personal)), balance: invoiced - paid, late };
  });
}

// ---------- deposits ----------
export function depositsFor(d) {
  const ins = d.ledger.filter((l) => l.kind === "deposit_in"), outs = d.ledger.filter((l) => l.kind === "deposit_refund");
  const rows = [];
  let held = 0;
  for (const m of d.members) {
    const i = ins.filter((x) => x.member_id === m.id), o = outs.filter((x) => x.member_id === m.id);
    if (!i.length && !o.length && !m.deposit_cents) continue;
    const flags = [];
    // Deposits paid before the ledger starts have no record here: use the roster amount (it already reflects refunds).
    const rosterOnly = !i.length;
    const h = rosterOnly ? (m.deposit_cents || 0) : sum(i) - sum(o);
    if (rosterOnly && h > 0) flags.push([plain("deposits.flag_roster_only"), "mute"]);
    if (!rosterOnly && (m.deposit_cents || 0) !== h && !(m.status === "left" && h === 0)) flags.push([plain("deposits.flag_roster_differs", { amount: money(m.deposit_cents || 0) }), "bad"]);
    if ((m.status === "left" || m.status === "leaving") && h > 0) flags.push([plain(m.status === "left" ? "deposits.flag_left" : "deposits.flag_leaving"), "warn"]);
    held += h;
    rows.push({ member: m, roster: m.deposit_cents, in: sum(i), refunds: sum(o), held: h, rosterOnly, flags, inferred: [...i, ...o].some((x) => x.confidence === "inferred"), personal: [...i, ...o].some((x) => x.personal) });
  }
  const unmatched = [...ins, ...outs].filter((x) => !x.member_id);
  return { rows, unmatched, held };
}

// ---------- vs sheet ----------
function cmpState(ledger, sheet) {
  if (ledger === null) return "only_sheet";
  if (sheet === null) return "only_dash";
  return ledger === sheet ? "agree" : "differ";
}
function group(rows, keyOf, amt) {
  const m = new Map();
  for (const r of rows) { const k = keyOf(r); const e = m.get(k) || { cents: 0, rows: [] }; e.cents += amt(r); e.rows.push(r); m.set(k, e); }
  return m;
}
export function compareFor(d, period) {
  const L = d.ledger.filter((l) => l.period === period), S = d.sheet.filter((r) => r.period === period);
  const name = (id) => (d.byId.get(id) || {}).name || "?";
  const items = { dues: [], invoices: [], payments: [], deposits: [] };
  const abs = (r) => Math.abs(r.cents);
  const pair = (bucket, lm, sm, label) => {
    for (const k of new Set([...lm.keys(), ...sm.keys()])) {
      const l = lm.get(k), s = sm.get(k);
      items[bucket].push({ key: k, label: label(k, l, s), ledger: l ? l.cents : null, sheet: s ? s.cents : null, state: cmpState(l ? l.cents : null, s ? s.cents : null) });
    }
  };
  const memberKey = (r, fallback) => (r.member_id ? `m${r.member_id}` : `x:${fallback(r) || "unknown"}`);
  const memberLabel = (k, l, s) => (k.startsWith("m") ? name(Number(k.slice(1))) : plain("compare.unmatched", { name: k.slice(2) }));
  pair("dues",
    // Cash dues only: the sheet books what was paid (e.g. $669.01 or $687.67), not offsets or expense credits.
    group(L.filter((l) => l.kind === "dues"), (r) => memberKey(r, (x) => x.counterparty), (r) => r.cents),
    group(S.filter((r) => r.kind === "dues"), (r) => memberKey(r, (x) => x.from_party), abs), memberLabel);
  pair("invoices",
    group(L.filter((l) => l.kind === "landlord_invoice"), (r) => `${r.invoice_no || "?"} · ${r.line || "?"}`, (r) => r.cents),
    group(S.filter((r) => r.kind === "landlord_invoice"), (r) => { const m = String(r.description || "").match(/invoice\s*#?\s*([A-Za-z0-9-]+)\s+(rent|electric|heat)/i); return m ? `${m[1]} · ${/^rent$/i.test(m[2]) ? "rent" : /^heat/i.test(m[2]) ? "other" : "electricity"}` : "? · ?"; }, abs),
    (k) => plain("compare.invoice", { key: k }));
  const lp = L.filter((l) => l.kind === "landlord_payment"), sp = S.filter((r) => r.kind === "landlord_payment");
  if (lp.length || sp.length) items.payments.push({ key: "total", label: plain("compare.paid_total"), ledger: lp.length ? sum(lp) : null, sheet: sp.length ? sum(sp, abs) : null, state: cmpState(lp.length ? sum(lp) : null, sp.length ? sum(sp, abs) : null) });
  pair("deposits",
    group(L.filter((l) => l.kind === "deposit_in" || l.kind === "deposit_refund"), (r) => `${r.kind}|${memberKey(r, (x) => x.counterparty)}`, (r) => r.cents),
    group(S.filter((r) => r.kind === "deposit_in" || r.kind === "deposit_refund"), (r) => `${r.kind}|${memberKey(r, (x) => (r.kind === "deposit_refund" ? x.to_party : x.from_party))}`, abs),
    (k) => { const [kind, mk] = k.split("|"); return plain(kind === "deposit_refund" ? "compare.refund_to" : "compare.deposit_from", { name: memberLabel(mk) }); });
  const all = [...items.dues, ...items.invoices, ...items.payments, ...items.deposits];
  const counts = { agree: 0, differ: 0, only_sheet: 0, only_dash: 0 };
  for (const i of all) counts[i.state]++;
  return { items, counts, total: all.length, sheetHasPeriod: S.length > 0 };
}

// ---------- page bits ----------
function monthNav(path, m, extra = "") {
  const prev = addMonths(m, -1), next = addMonths(m, 1);
  return `<p class="muted monthnav"><a href="${path}?m=${prev}${extra}">${t("common.prev", { month: periodLabel(prev) })}</a><b>${esc(periodLabel(m))}</b><a href="${path}?m=${next}${extra}">${t("common.next", { month: periodLabel(next) })}</a></p>`;
}
// label and sub are HTML-safe text from t(); value is HTML.
function tile(label, value, sub = "", cls = "", href = "") {
  const inner = `<small>${label}</small><b>${value}</b>${sub ? `<small>${sub}</small>` : ""}`;
  return href ? `<a class="tile ${cls}" href="${esc(href)}">${inner}</a>` : `<div class="tile ${cls}">${inner}</div>`;
}
const page = (titleKey, body, user, nav = "/more", wide = true) => layout(plain(titleKey), body, user, { wide, nav });
// "← More" on the pages that live under More.
export const backToMore = () => `<p class="back"><a href="/more">${t("common.back_to", { page: plain("more.title") })}</a></p>`;

// ---------- dues, split for people ----------
// Who still owes this month, who paid, who is paused. Gabe's own share (pays by: none) is not a debt.
const OPEN_ORDER = { partial: 0, missing: 1, unverified: 2, due: 3 };
export function duesSplit(dues) {
  // A shortfall under a dollar is rounding (e.g. $749.99 against $750), not someone to chase; it counts as paid here.
  const all = dues.rows.map((r) => ({ ...r, left: Math.max(0, (r.expected || 0) - r.received) }));
  const rounding = (r) => r.status === "partial" && r.left < 100;
  const open = all.filter((r) => r.status in OPEN_ORDER && !rounding(r))
    .sort((a, b) => OPEN_ORDER[a.status] - OPEN_ORDER[b.status] || b.left - a.left || a.member.name.localeCompare(b.member.name));
  const paid = all.filter((r) => r.status === "paid" || r.status === "paid_late" || r.status === "not_expected" || rounding(r));
  const paused = dues.rows.filter((r) => r.status === "paused");
  const own = dues.rows.filter((r) => r.status === "own");
  const counted = dues.rows.filter((r) => r.expected > 0 && r.status !== "own");
  return {
    open, paid, paused, own, counted: counted.length,
    paidCount: counted.filter((r) => r.status === "paid" || r.status === "paid_late" || (r.status === "partial" && (r.expected || 0) - r.received < 100)).length,
    out: sum(open, (r) => r.left), in: sum(counted, (r) => r.received), of: sum(counted, (r) => r.expected),
  };
}

// The Fund's month by month running balance, as /fund shows it. op: the opening balance setting or null.
export async function fundOpening(env) {
  const o = await env.DB.prepare("SELECT value FROM settings WHERE key = 'fund_opening'").first();
  return o ? JSON.parse(o.value) : null; // { cents, as_of, note }
}
export function fundSeries(d, op) {
  let running = op ? op.cents : 0, sheetRunning = op ? op.cents : 0;
  return periodsWithData(d).map((p) => { const f = fundFor(d, p); running += f.net; sheetRunning += f.sheetNet; return { ...f, running, sheetRunning }; });
}

// ---------- Home: what needs you ----------
const H = (key, vars) => t(`home.${key}`, vars);
// One to-do card: a line or two and one button.
const todo = (html, href, btnKey, cls = "") => `<div class="card todo${cls ? " " + cls : ""}">${html}<a class="btn${cls === "quiet" ? "" : " dark"}" href="${esc(href)}">${t(btnKey)}</a></div>`;

export async function overviewPage(env, user, url, today = nyDate()) {
  const d = await loadData(env);
  const m = pickPeriod(url, d);
  const next = addMonths(m, 1);
  const split = duesSplit(duesFor(d, m, today));
  const land = landlordFor(d).find((x) => x.period === m) || { invoiced: 0, paid: 0, balance: 0 };
  const dep = depositsFor(d);
  const cmp = compareFor(d, m);
  const op = await fundOpening(env);
  const series = fundSeries(d, op);
  // The balance at the end of the month shown, not a later month whose dues haven't come in yet.
  const last = series.filter((x) => x.period <= m).pop() || null;
  const review = await env.DB.prepare("SELECT COUNT(*) AS n FROM expenses WHERE status = 'review'").first();
  const inv = await env.DB.prepare("SELECT status FROM member_invoices WHERE period = ?").bind(next).first();
  let mailFails = 0;
  try { mailFails = (await env.DB.prepare("SELECT COUNT(*) AS n FROM mail_failures WHERE at > ?").bind(new Date(Date.now() - 30 * 864e5).toISOString()).first()).n; } catch { mailFails = 0; }
  const backup = await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_backup_at'").first();
  const backupLate = !!(backup && backup.value) && Date.now() - Date.parse(backup.value) > 36 * 3600000;

  const cards = [];
  const waiting = review ? review.n : 0;
  if (waiting) cards.push(todo(`<p><b>${H("review", { count: waiting })}</b></p>`, "/expenses", "home.review_go"));
  if (split.open.length) {
    const late = today > `${m}-05`;
    const shown = split.open.slice(0, 5).map((r) => `<li>${esc(r.member.name)}: ${cash(r.left)}${r.status === "unverified" ? ` <span class="muted">${H("no_record")}</span>` : ""}</li>`).join("");
    const more = split.open.length > 5 ? `<li class="muted">${H("and_more", { count: split.open.length - 5 })}</li>` : "";
    cards.push(todo(`<p><b>${H(late ? "unpaid_late" : "unpaid", { count: split.open.length })}</b> ${H("still_out", { amount: cash(split.out) })}</p><ul class="plain">${shown}${more}</ul>`, `/dues?m=${m}`, "home.unpaid_go", late ? "danger" : ""));
  }
  if (inv && (inv.status === "computed" || inv.status === "drafted")) {
    cards.push(todo(`<p><b>${H(inv.status === "computed" ? "invoice_ready" : "invoice_with_jesse", { month: periodLabel(next) })}</b></p>`, `/invoices/${next}`, "home.invoice_go"));
  }
  if (land.balance > 0) cards.push(todo(`<p><b>${H("rent_due", { amount: cash(land.balance) })}</b></p>`, "/landlord", "home.rent_go"));
  if (mailFails) cards.push(todo(`<p><b>${H("mail", { count: mailFails })}</b></p>`, "/admin", "home.admin_go"));
  if (backupLate) cards.push(todo(`<p><b>${H("backup", { when: nyTime(backup.value) })}</b></p>`, "/admin", "home.admin_go"));
  const toCheck = dep.rows.filter((r) => r.flags.some((f) => f[1] !== "mute")).length;
  if (toCheck) cards.push(todo(`<p><b>${H("deposits", { count: toCheck })}</b></p>`, "/deposits", "home.deposits_go"));
  const differ = cmp.counts.differ + cmp.counts.only_sheet + cmp.counts.only_dash;
  const rec = await gapStatus(env, d, op, m);
  if (rec.gap && rec.open) cards.push(todo(`<p><b>${H("reconcile", { count: rec.open })}</b> ${H("reconcile_gap", { amount: cash(Math.abs(rec.gap)) })}</p>`, "/compare/fund", "home.reconcile_go"));
  if (differ && cmp.sheetHasPeriod) cards.push(todo(`<p>${H("sheet", { count: differ })}</p>`, `/compare?m=${m}`, "home.sheet_go", "quiet"));

  const rent = land.invoiced === 0 && land.paid === 0 ? H("rent_none") : land.balance > 0 ? H("rent_left", { amount: cash(land.balance) }) : H("rent_paid");
  const sheetKnown = series.some((x) => x.sheetHas); // the sheet's own Fund rows, once imported
  const fundLine = last ? `<dt><a href="/fund">${H("fund")}</a></dt><dd>${cash(last.running)}${sheetKnown && last.sheetRunning !== last.running ? `<small><a href="/compare/fund">${H("reconciling", { amount: cash(last.sheetRunning) })}</a></small>` : ""}</dd>` : "";
  const body = `<h1>${esc(periodLabel(m))}</h1>
<p class="lead">${H("lead_dues", { count: split.counted, paid: split.paidCount })} ${rent}</p>
<h2>${H("needs_you")}</h2>
${cards.length ? cards.join("") : `<p>${H("nothing")}</p>`}
<h2>${H("this_month")}</h2>
<dl class="nums"><dt><a href="/dues?m=${m}">${H("dues_in")}</a></dt><dd>${cash(split.in)}<small>${H("of", { amount: cash(split.of) })}</small></dd>
<dt><a href="/landlord">${H("rent")}</a></dt><dd>${cash(land.paid)}<small>${H("of_billed", { amount: cash(land.invoiced) })}</small></dd>
${fundLine}</dl>`;
  return page("home.title", body, user, "/", false);
}

// ---------- Dues ----------
const D = (key, vars) => t(`dues.${key}`, vars);
const paymentsMeta = (r) => [
  ...r.payments.map((p) => `${esc(shortDate(p.txn_date))} ${cash(p.cents)} ${label(ACCOUNT_LABEL, p.account)}${p.kind === "dues_offset" ? ` · ${D("offset")}` : ""}${p.personal ? " " + personalBadge() : ""}${confBadge(p.confidence)}`),
  ...(r.credits ? [D("credited", { link: raw(`<a href="/expenses">${D("shop_expenses", { amount: money(r.credits) })}</a>`) })] : []),
].join("<br>");
const memberLink = (r) => `<a href="/members/${r.member.id}">${esc(r.member.name)}</a>${r.member.status !== "active" ? ` ${badge(label(STATUS_LABEL, r.member.status), "mute")}` : ""}`;

export async function duesPage(env, user, url) {
  const d = await loadData(env);
  const m = pickPeriod(url, d);
  const dues = duesFor(d, m);
  const s = duesSplit(dues);
  const openRows = s.open.map((r) => {
    const last = r.payments.filter((p) => p.kind === "dues").map((p) => p.txn_date).sort().pop();
    const how = r.status === "unverified" ? D("no_record_ach") : [label(PAYS_LABEL, r.member.pays_by), r.received ? D("paid_so_far", { amount: cash(r.received) }) : "", last ? D("last_payment", { date: shortDate(last) }) : D("no_payment")].filter(Boolean).join(" · ");
    return `<li><div class="line">${memberLink(r)}<span class="amt">${cash(r.left)}</span></div><div class="meta">${how}${r.payments.length ? `<br>${paymentsMeta(r)}` : ""}</div></li>`;
  }).join("");
  const paidRows = s.paid.map((r) => `<li><div class="line"><span>${memberLink(r)}${r.status !== "paid" ? " " + duesBadge(r.status) : ""}</span><span class="amt">${cash(r.received)}</span></div><div class="meta">${paymentsMeta(r)}</div></li>`).join("");
  const pausedRows = s.paused.map((r) => `<li><div class="line">${memberLink(r)}<span class="amt">${r.received ? cash(r.received) : ""}</span></div>${r.expNote ? `<div class="meta">${esc(r.expNote)}</div>` : ""}</li>`).join("");
  const um = dues.unmatched.length ? `<h2>${D("unmatched")}</h2><ul class="rows">${dues.unmatched.map((p) => `<li><div class="line"><span>${esc(p.counterparty || "?")}</span><span class="amt">${money(p.cents)}</span></div><div class="meta">${esc(p.txn_date)} · ${label(ACCOUNT_LABEL, p.account)}${p.personal ? " " + personalBadge() : ""} · <a href="/ledger/${p.id}">${t("common.assign")}</a></div></li>`).join("")}</ul>` : "";
  const lead = s.counted ? (s.out ? D("lead", { count: s.counted, paid: s.paidCount, amount: cash(s.out) }) : D("lead_done", { count: s.counted, paid: s.paidCount })) : "";
  const body = `<h1>${D("heading", { month: periodLabel(m) })}</h1>${monthNav("/dues", m)}
${dues.rows.length ? `<p class="lead">${lead}</p>
<h2>${D("not_paid")}</h2>${openRows ? `<ul class="rows">${openRows}</ul>` : `<p>${D("all_paid")}</p>`}
${s.own.length ? `<p class="muted">${D("own_share", { names: s.own.map((r) => r.member.name).join(", ") })}</p>` : ""}
${paidRows ? `<details><summary>${D("paid", { count: s.paid.length })}</summary><ul class="rows">${paidRows}</ul></details>` : ""}
${pausedRows ? `<details><summary>${D("paused", { count: s.paused.length })}</summary><ul class="rows">${pausedRows}</ul></details>` : ""}` : `<p class="muted">${D("empty", { link: pageLink("/members", "nav.members") })}</p>`}
${um}<p class="muted">${D("help")}</p><p class="back"><a href="/compare?m=${m}">${D("sheet_link")}</a></p>`;
  return page("dues.title", body, user, "/dues", false);
}

// ---------- Landlord ----------
export async function landlordPage(env, user) {
  const d = await loadData(env);
  const ps = landlordFor(d);
  const blocks = ps.map((p) => `<h2>${esc(periodLabel(p.period))} ${p.balance > 0 ? badge(t("landlord.unpaid", { amount: money(p.balance) }), "bad") : p.balance < 0 ? badge(t("landlord.overpaid", { amount: money(-p.balance) }), "warn") : badge(t("landlord.settled"), "ok")}${p.late.length ? " " + badge(t("landlord.paid_late"), "warn") : ""}</h2>
<div class="row2"><div><b>${t("landlord.billed")}</b>${table(`<tr>${th("landlord.col_suite")}${th("landlord.col_invoice")}${th("landlord.col_line")}${th("landlord.col_amount", "n")}</tr>${p.invoices.map((i) => `<tr><td>${esc(i.suite || "")}</td><td><a href="/ledger/${i.id}">${esc(i.invoice_no || "?")}</a></td><td>${label(LINE_LABEL, i.line)}${confBadge(i.confidence)}</td>${n(i.cents)}</tr>`).join("") || emptyRow(4, t("landlord.no_bill"))}<tr><th colspan="3">${t("common.total")}</th>${nh(p.invoiced)}</tr>`)}</div>
<div><b>${t("landlord.paid")}</b>${table(`<tr>${th("landlord.col_date")}${th("landlord.col_account")}${th("landlord.col_amount", "n")}</tr>${p.payments.map((x) => `<tr><td><a href="/ledger/${x.id}">${esc(x.txn_date)}</a>${x.txn_date > `${p.period}-10` ? " " + badge(t("landlord.late"), "warn") : ""}</td><td>${label(ACCOUNT_LABEL, x.account)}${x.personal ? " " + personalBadge() : ""}${confBadge(x.confidence)}</td>${n(x.cents)}</tr>`).join("") || emptyRow(3, t("landlord.no_payment"))}<tr><th colspan="2">${p.paidPersonal ? t("landlord.total_personal", { amount: money(p.paidPersonal) }) : t("common.total")}</th>${nh(p.paid)}</tr>`)}</div></div>`).join("");
  return page("landlord.title", `${backToMore()}<h1>${t("landlord.title")}</h1><p class="muted">${t("landlord.help")}</p>${blocks || `<p class="muted">${t("landlord.empty")}</p>`}`, user);
}

// ---------- Deposits ----------
export async function depositsPage(env, user) {
  const d = await loadData(env);
  const dep = depositsFor(d);
  // Same count as Home's card: a row needs a check when it has a flag that isn't just background (mute).
  const needs = (r) => r.flags.some((f) => f[1] !== "mute");
  const row = (r) => `<tr><td><a href="/members/${r.member.id}">${esc(r.member.name)}</a> ${r.member.status !== "active" ? badge(label(STATUS_LABEL, r.member.status), r.member.status === "left" || r.member.status === "leaving" ? "warn" : "mute") : ""}</td>${n(r.roster)}${n(r.in)}${n(r.refunds || null)}<td class="n"><b>${money(r.held)}</b></td><td>${r.flags.map((f) => badge(esc(f[0]), f[1])).join(" ") || badge(t("deposits.ok"), "ok")}${r.inferred ? " " + badge(t("badges.inferred"), "warn") : ""}${r.personal ? " " + personalBadge() : ""} <a href="/ledger?member=${r.member.id}&kind=deposit_in">${t("deposits.entries")}</a></td></tr>`;
  const check = dep.rows.filter(needs), rest = dep.rows.filter((r) => !needs(r));
  const um = dep.unmatched.length ? `<h2>${t("deposits.unmatched")}</h2>${table(dep.unmatched.map((x) => `<tr><td class="d">${esc(x.txn_date)}</td><td>${label(KIND_LABEL, x.kind)}</td><td>${esc(x.counterparty || "?")}</td>${n(x.cents)}<td><a href="/ledger/${x.id}">${t("common.assign")}</a></td></tr>`).join(""))}` : "";
  const flagged = check.length;
  const cols = [["deposits.col_member"], ["deposits.col_roster", "n"], ["deposits.col_in", "n"], ["deposits.col_refunded", "n"], ["deposits.col_held", "n"], ["deposits.col_check"]];
  return page("deposits.title", `${backToMore()}<h1>${t("deposits.title")}</h1><p class="muted">${t("deposits.lead")}</p><div class="tiles">${tile(t("deposits.held"), money(dep.held))}${tile(t("deposits.to_check"), String(flagged), t("deposits.to_check_sub"), flagged ? "warn" : "ok")}</div>
${dep.rows.length ? `${check.length ? table(`${head(cols)}<tbody>${check.map(row).join("")}</tbody>`) : `<p>${badge(t("deposits.none_to_check"), "ok")}</p>`}
${rest.length ? `<details><summary>${t("deposits.the_rest", { count: rest.length })}</summary>${table(`${head(cols)}<tbody>${rest.map(row).join("")}</tbody>`)}</details>` : ""}` : `<p class="muted">${t("deposits.empty")}</p>`}${um}`, user);
}

// ---------- Sheet check ----------
export async function comparePage(env, user, url) {
  const d = await loadData(env);
  const rec = await gapStatus(env, d, await fundOpening(env), defaultPeriod(d, nyDate()));
  const fundCard = rec.gap ? `<div class="card todo"><p><b>${t("compare.fund_card", { gap: cash(Math.abs(rec.gap)), open: rec.open, count: rec.count })}</b></p><a class="btn dark" href="/compare/fund">${t("compare.fund_go")}</a></div>` : "";
  const snap = d.syncedAt ? `<p class="muted">${t("compare.snapshot", { at: nyTime(d.syncedAt) })}</p>` : `<div class="banner">${t("compare.no_snapshot", { link: pageLink("/import", "nav.import") })}</div>`;
  const m = url.searchParams.get("m");
  if (!validPeriod(m)) {
    const rows = periodsWithData(d).reverse().map((p) => {
      const c = compareFor(d, p);
      const by = (k) => { const it = c.items[k]; if (!it.length) return `<td></td>`; const bad = it.filter((i) => i.state !== "agree").length; return `<td>${bad ? badge(t("compare.some_differ", { bad, total: it.length }), it.some((i) => i.state === "differ") ? "bad" : "warn") : badge(t("compare.all_agree", { count: it.length }), "ok")}</td>`; };
      return `<tr><td><a href="/compare?m=${p}">${esc(periodLabel(p))}</a>${c.sheetHasPeriod ? "" : " " + badge(t("compare.not_in_sheet"), "mute")}</td>${by("dues")}${by("invoices")}${by("payments")}${by("deposits")}</tr>`;
    }).join("");
    const cols = [["compare.col_month"], ["compare.col_dues"], ["compare.col_bills"], ["compare.col_paid"], ["compare.col_deposits"]];
    return page("compare.title", `${backToMore()}<h1>${t("compare.title")}</h1><p class="lead">${t("compare.lead")}</p>${fundCard}${snap}${table(`${head(cols)}<tbody>${rows || emptyRow(5, t("compare.empty"))}</tbody>`)}`, user);
  }
  const c = compareFor(d, m);
  const rowOf = (i) => `<tr><td>${esc(i.label)}</td>${n(i.ledger)}${n(i.sheet)}<td>${cmpBadge(i.state)}${i.state === "differ" ? ` <span class="muted">${t("compare.off_by", { amount: money(Math.abs(i.ledger - i.sheet)) })}</span>` : ""}</td></tr>`;
  const section = (key, list) => `<h3>${t(key)}</h3>${list.length ? table(`${head([[""], ["compare.col_dashboard", "n"], ["compare.col_sheet", "n"], [""]])}<tbody>${list.slice().sort((a, b) => (a.state === "agree") - (b.state === "agree") || a.label.localeCompare(b.label)).map(rowOf).join("")}</tbody>`) : `<p class="muted">${t("compare.nothing")}</p>`}`;
  // What a person came here for: the lines that don't agree, first. Everything else is folded.
  const all = [...c.items.dues, ...c.items.invoices, ...c.items.payments, ...c.items.deposits];
  const problems = all.filter((i) => i.state !== "agree").sort((a, b) => (a.state !== "differ") - (b.state !== "differ") || Math.abs((b.ledger || 0) - (b.sheet || 0)) - Math.abs((a.ledger || 0) - (a.sheet || 0)));
  const body = `${backToMore()}<h1>${t("compare.heading", { month: periodLabel(m) })}</h1>${monthNav("/compare", m)}<p class="back"><a href="/compare">${t("compare.all_months")}</a></p>${fundCard}${snap}
${c.sheetHasPeriod ? "" : `<div class="banner">${t("compare.sheet_empty")}</div>`}
<div class="tiles">${tile(esc(CMP.agree), String(c.counts.agree), "", "ok")}${tile(esc(CMP.differ), String(c.counts.differ), "", c.counts.differ ? "bad" : "")}${tile(esc(CMP.only_sheet), String(c.counts.only_sheet), "", c.counts.only_sheet ? "warn" : "")}${tile(esc(CMP.only_dash), String(c.counts.only_dash), "", c.counts.only_dash ? "warn" : "")}</div>
${problems.length ? `<h2>${t("compare.problems", { count: problems.length })}</h2>${table(`${head([[""], ["compare.col_dashboard", "n"], ["compare.col_sheet", "n"], [""]])}<tbody>${problems.map(rowOf).join("")}</tbody>`)}` : `<p>${badge(t("compare.no_problems"), "ok")}</p>`}
<details><summary>${t("compare.every_line", { count: all.length })}</summary>${section("compare.dues", c.items.dues)}${section("compare.bills", c.items.invoices)}${section("compare.paid", c.items.payments)}${section("compare.deposits", c.items.deposits)}</details>`;
  return page("compare.title", body, user);
}

// ---------- BKIA Fund ----------
// Gabe's rule (Dec 21, 2026): flex members' dues are the BKIA Fund. The fund pays the gap between rent and
// the full members' $750s, electricity, internet (dues offsets) and shop costs (member expense credits and
// shop purchases). None of it is paid back to Gabe.
// It follows the shared sheet's method: a month's fund covers shop purchases made from the 3rd of the
// month before to the 2nd of the month (the Cost Split period), and electricity from that month's invoices.
export function costSplitPeriod(date) {
  const day = Number(String(date).slice(8, 10));
  const p = String(date).slice(0, 7);
  return day <= 2 ? p : addMonths(p, 1);
}

export function fundFor(d, period) {
  const isFlex = (id) => { const m = d.byId.get(id); return m && (m.type === "flex" || m.type === "flex_laser"); };
  const isFull = (id) => { const m = d.byId.get(id); return m && m.type === "full"; };
  const L = d.ledger.filter((l) => l.period === period);
  const flexRows = L.filter((l) => l.kind === "dues" && isFlex(l.member_id));
  const flexIn = sum(flexRows);
  const rent = sum(L.filter((l) => l.kind === "landlord_invoice" && l.line === "rent"));
  const electricity = sum(L.filter((l) => l.kind === "landlord_invoice" && l.line !== "rent"));
  const fullCharges = sum(d.expected.filter((e) => e.period === period && isFull(e.member_id)));
  const rentGap = rent ? rent - fullCharges : 0;
  const internet = sum(L.filter((l) => l.kind === "dues_offset"));
  const memberCredits = sum(L.filter((l) => l.kind === "expense" && l.account === "member_paid"));
  const purchases = d.ledger.filter((l) => l.kind === "expense" && l.account !== "member_paid" && costSplitPeriod(l.txn_date) === period);
  const shopPurchases = sum(purchases);
  const out = rentGap + electricity + internet + memberCredits + shopPurchases;
  // The sheet's own fund rows for the same month: Bookkeeping (in) and BKIA Fund -> Gabe (out).
  const S = d.sheet.filter((r) => r.period === period);
  const sheetIn = sum(S.filter((r) => /^bkia fund$/i.test(String(r.to_party || "").trim())), (r) => Math.abs(r.cents));
  const sheetOut = sum(S.filter((r) => /^bkia fund$/i.test(String(r.from_party || "").trim())), (r) => Math.abs(r.cents));
  // Flex members whose received dues differ from what the sheet booked for them.
  const flexDiffs = [];
  const sheetFlex = S.filter((r) => r.kind === "dues" && r.member_id && isFlex(r.member_id));
  for (const id of new Set([...flexRows.map((x) => x.member_id), ...sheetFlex.map((r) => r.member_id)])) {
    const a = sum(flexRows.filter((x) => x.member_id === id)), b = sum(sheetFlex.filter((r) => r.member_id === id), (r) => Math.abs(r.cents));
    if (a !== b) flexDiffs.push({ member: d.byId.get(id), dash: a, sheet: b });
  }
  return { period, flexIn, rent, fullCharges, rentGap, electricity, internet, memberCredits, purchases, shopPurchases, out, net: flexIn - out,
    sheetIn, sheetOut, sheetNet: sheetIn - sheetOut, sheetHas: sheetIn + sheetOut > 0, flexDiffs };
}

export async function fundPage(env, user, url, today = nyDate()) {
  const d = await loadData(env);
  const op = await fundOpening(env);
  const rows = fundSeries(d, op);
  const m = defaultPeriod(d, today);
  // The current month's balance. A later month (next month's bills already in, dues not yet) stays in the table.
  const last = rows.filter((x) => x.period <= m).pop() || null;
  // While the sheet and this app disagree, the board hears that the number is being reconciled, not a settled figure.
  const rec = await gapStatus(env, d, op, m);
  const reconciling = !!last && rows.some((x) => x.sheetHas) && last.sheetRunning !== last.running;
  const f = fundFor(d, m);
  const split = duesSplit(duesFor(d, m, today));
  const land = landlordFor(d).find((x) => x.period === m) || { invoiced: 0, paid: 0 };
  const dep = depositsFor(d);
  const shop = f.memberCredits + f.shopPurchases;
  const F = (key, vars) => t(`fund.${key}`, vars);
  const tr = rows.slice().reverse().map((x) => `<tr><td><a href="/?m=${x.period}">${esc(periodLabel(x.period))}</a></td>${n(x.flexIn)}${n(x.rentGap)}${n(x.electricity + x.internet)}${n(x.memberCredits)}${n(x.shopPurchases)}<td class="n">${badge(money(x.net), x.net < 0 ? "bad" : "ok")}</td>${n(x.running)}</tr>`).join("");
  const why = rows.slice().reverse().filter((x) => x.sheetHas && x.net !== x.sheetNet).map((x) => {
    const items = [];
    if (x.flexIn !== x.sheetIn) {
      const list = x.flexDiffs.map((y) => plain("fund.why_flex_member", { name: y.member ? y.member.name : "?", dash: money(y.dash), sheet: money(y.sheet) })).join("; ");
      items.push(list ? F("why_flex_members", { dash: money(x.flexIn), sheet: money(x.sheetIn), list }) : F("why_flex", { dash: money(x.flexIn), sheet: money(x.sheetIn) }));
    }
    if (x.out !== x.sheetOut) {
      items.push(F("why_out", { dash: money(x.out), sheet: money(x.sheetOut) }));
      if (x.purchases.length) items.push(F("why_purchases", { list: x.purchases.map((y) => plain("fund.why_purchase", { vendor: y.counterparty || "?", amount: money(y.cents), date: y.txn_date })).join(", ") }));
      if (x.memberCredits) items.push(F("why_credits", { amount: money(x.memberCredits) }));
    }
    return `<li><b>${esc(periodLabel(x.period))}</b>: ${items.join(" ")}</li>`;
  }).join("");
  const bf = await boardFacts(env, d, m, f, last ? last.running : 0);
  const board = boardSection(bf, last ? last.running : 0, m, reconciling);
  const copy = [
    !last ? "" : reconciling ? plain("fund.copy_reconciling", { app: cash(last.running), sheet: cash(last.sheetRunning), month: periodLabel(last.period) })
      : plain("fund.copy_balance", { amount: cash(last.running), month: periodLabel(last.period) }),
    plain("fund.copy_month", { month: periodLabel(m), in: cash(f.flexIn), out: cash(f.out) }),
    plain("fund.copy_dues", { amount: cash(split.in), total: cash(split.of) }),
    plain("fund.copy_rent", { paid: cash(land.paid), billed: cash(land.invoiced) }),
    plain("fund.copy_deposits", { amount: cash(dep.held) }),
    plain("fund.copy_shop", { amount: cash(shop) }),
    ...board.copy,
  ].filter(Boolean).join("\n");
  const cols = [["fund.col_month"], ["fund.col_flex_in", "n"], ["fund.col_rent_gap", "n"], ["fund.col_power", "n"], ["fund.col_credits", "n"], ["fund.col_purchases", "n"], ["fund.col_net", "n"], ["fund.col_balance", "n"]];
  const body = `${backToMore()}<h1>${F("title")}</h1>
${last ? `<p class="muted">${F("balance_after", { month: periodLabel(last.period) })}</p><div class="big">${cash(last.running)}</div>` : `<p class="muted">${F("empty")}</p>`}
${reconciling ? `<div class="banner">${F("reconciling", { sheet: cash(last.sheetRunning), open: rec.open, count: rec.count })} <a href="/compare/fund">${F("reconcile_go")}</a></div>` : ""}
<p class="lead">${F("lead", { month: periodLabel(m), in: cash(f.flexIn), out: cash(f.out) })}</p>
<dl class="nums"><dt><a href="/dues?m=${m}">${F("dues")}</a></dt><dd>${cash(split.in)}<small>${t("home.of", { amount: cash(split.of) })}</small></dd>
<dt><a href="/landlord">${F("rent")}</a></dt><dd>${cash(land.paid)}<small>${t("home.of_billed", { amount: cash(land.invoiced) })}</small></dd>
<dt><a href="/deposits">${F("deposits")}</a></dt><dd>${cash(dep.held)}</dd>
<dt><a href="/expenses">${F("shop")}</a></dt><dd>${cash(shop)}<small>${F("shop_sub", { credits: cash(f.memberCredits), purchases: cash(f.shopPurchases) })}</small></dd></dl>
${board.html}${reserveForm(bf.goal)}
<h2><label for="copy" style="margin:0">${F("copy")}</label></h2>
<textarea id="copy" class="copy" rows="${copy.split("\n").length + 1}" readonly>${esc(copy)}</textarea>
<button class="btn primary" type="button" onclick="navigator.clipboard.writeText(document.getElementById('copy').value).then(()=>{this.textContent=${esc(JSON.stringify(plain("fund.copied")))}})">${F("copy_button")}</button>
<details><summary>${F("by_month")}</summary>
${table(`${head(cols)}<tbody>${tr || emptyRow(8, F("empty"))}${op ? `<tr class="muted"><td>${F("opening", { date: op.as_of })}</td><td colspan="6"></td>${n(op.cents)}</tr>` : ""}</tbody>`)}</details>
<h2>${F("vs_sheet")}</h2>
<p>${last && rows.some((x) => x.sheetHas) ? (last.sheetRunning === last.running ? F("sheet_line", { amount: cash(last.sheetRunning) })
    : F(last.sheetRunning > last.running ? "sheet_more" : "sheet_less", { amount: cash(last.sheetRunning), gap: cash(Math.abs(last.sheetRunning - last.running)) })) : F("sheet_none")}</p><p class="back"><a href="/compare">${F("sheet_link")}</a></p>
${why ? `<details><summary>${F("why")}</summary><ul>${why}</ul></details>` : `<p>${badge(F("all_agree"), "ok")}</p>`}
<details><summary>${F("how")}</summary><p class="muted">${F("help")}</p><p class="muted">${F("terms")}${op && op.note ? " " + F("opening_note", { note: op.note }) : ""}</p></details>`;
  return page("fund.title", body, user, "/more", false);
}

// ---------- More ----------
// Everything that isn't a weekly job, one line each.
const MORE = [
  ["/fund", "more.fund", "more.fund_line"], ["/landlord", "more.landlord", "more.landlord_line"], ["/deposits", "more.deposits", "more.deposits_line"],
  ["/compare", "more.compare", "more.compare_line"], ["/members", "more.members", "more.members_line"], ["/ledger", "more.ledger", "more.ledger_line"],
  ["/import", "more.import", "more.import_line"], ["/admin", "more.admin", "more.admin_line"],
];
export async function morePage(env, user) {
  const items = MORE.map(([href, name, line]) => `<li><a href="${href}"><b>${t(name)}</b><span>${t(line)}</span></a></li>`).join("");
  return page("more.title", `<h1>${t("more.title")}</h1><p class="lead">${t("more.lead")}</p><ul class="more">${items}</ul>`, user, "/more", false);
}

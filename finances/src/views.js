// Admin dashboard pages (read-only views): Overview, Dues, Landlord, Deposits, Sheet check, Fund.
// Data is loaded once per request and the numbers are worked out in plain functions (easy to test).
// Every word on these pages comes from text.json (see text.js).
import { esc, money, layout, addMonths, periodLabel, validPeriod, nyDate, table } from "./lib.js";
import { memberBalance } from "./expenses.js";
import { t, plain, tGroup, raw } from "./text.js";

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
    const cash = sum(p.filter((x) => x.kind === "dues"));
    const received = sum(p) + sum(cr);
    const duesOnly = p.filter((x) => x.kind === "dues").map((x) => x.txn_date).sort();
    const sheetRows = sheetDues.filter((r) => r.member_id === m.id);
    const sheet = sheetRows.length ? sum(sheetRows, (r) => Math.abs(r.cents)) : null;
    rows.push({
      member: m, expected: e ? e.cents : null, expNote: e ? e.note : null, received,
      credits: sum(cr), business: sum(p.filter((x) => !x.personal)), personal: sum(p.filter((x) => x.personal)), payments: p,
      status: duesStatus({ expected: e ? e.cents : null, received, lastDuesDate: duesOnly[duesOnly.length - 1], paysBy: m.pays_by, period, today }),
      inferred: p.some((x) => x.confidence === "inferred"), unverified: p.some((x) => x.confidence === "unverified"),
      sheet, sheetOk: sheet === null ? null : sheet === cash,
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
const page = (titleKey, body, user, vars) => layout(plain(titleKey, vars), body, user, { wide: true });

// ---------- Overview ----------
export async function overviewPage(env, user, url) {
  const d = await loadData(env);
  const m = pickPeriod(url, d);
  const dues = duesFor(d, m);
  const land = landlordFor(d).find((x) => x.period === m) || { invoiced: 0, paid: 0, paidPersonal: 0, balance: 0, late: [] };
  const dep = depositsFor(d);
  const cmp = compareFor(d, m);
  const review = await env.DB.prepare("SELECT COUNT(*) AS n FROM expenses WHERE status = 'review'").first();
  let mailFails = 0;
  try { mailFails = (await env.DB.prepare("SELECT COUNT(*) AS n FROM mail_failures WHERE at > ?").bind(new Date(Date.now() - 7 * 864e5).toISOString()).first()).n; } catch { mailFails = 0; }
  const owed = await creditsOwed(env, d, m);
  const tt = dues.totals;
  const landSub = [
    land.paidPersonal ? t("overview.landlord_personal", { amount: money(land.paidPersonal) }) : "",
    land.balance > 0 ? t("overview.landlord_unpaid", { amount: money(land.balance) }) : land.balance < 0 ? t("overview.landlord_overpaid", { amount: money(-land.balance) }) : t("overview.landlord_settled"),
  ].filter(Boolean).join(" · ");
  const toCheck = dep.rows.filter((r) => r.flags.some((f) => f[1] !== "mute")).length;
  const differ = cmp.counts.differ + cmp.counts.only_sheet + cmp.counts.only_dash;
  const f = fundFor(d, m);
  const waiting = review ? review.n : 0;
  const tiles = [
    tile(t("overview.expected"), money(tt.expected), t("overview.members", { count: dues.rows.filter((r) => r.expected > 0).length }), "", `/dues?m=${m}`),
    tile(t("overview.received_business"), money(tt.business), tt.offsets ? t("overview.includes_offsets", { amount: money(tt.offsets) }) : "", "", `/dues?m=${m}`),
    tile(t("overview.received_personal"), money(tt.personal), t("overview.reconciled_separately"), tt.personal ? "info" : "", `/ledger?m=${m}&kind=dues`),
    tile(t("overview.missing"), money(tt.missing), t("overview.missing_members", { count: tt.missingCount }), tt.missingCount ? "bad" : "ok", `/dues?m=${m}`),
    tile(t("overview.unverified"), money(tt.unverified), t("overview.unverified_members", { count: tt.unverifiedCount }), tt.unverifiedCount ? "info" : "", `/dues?m=${m}`),
    tile(t("overview.landlord"), t("overview.billed_paid", { billed: money(land.invoiced), paid: money(land.paid) }), landSub, land.balance > 0 ? "warn" : "", "/landlord"),
    tile(t("overview.deposits_held"), money(dep.held), t("overview.to_check", { count: toCheck }), toCheck ? "warn" : "", "/deposits"),
    tile(t("overview.fund"), money(f.net), t("overview.fund_sub", { in: money(f.flexIn), out: money(f.out) }), f.net < 0 ? "bad" : "ok", "/fund"),
    tile(t("overview.owed_to_members"), owed === null ? "" : money(owed.cents), owed === null ? "" : t("overview.credits", { count: owed.count }), owed && owed.cents ? "warn" : "", "/expenses"),
    ...(mailFails ? [tile(t("overview.mail_failed"), String(mailFails), t("overview.mail_failed_sub"), "bad", "/admin")] : []),
    tile(t("overview.to_review"), String(waiting), "", waiting ? "warn" : "ok", "/expenses"),
    tile(t("overview.sheet"), t("overview.sheet_value", { agree: cmp.counts.agree, differ }), cmp.sheetHasPeriod ? (d.syncedAt ? t("overview.sheet_from", { date: d.syncedAt.slice(0, 10) }) : "") : t("overview.sheet_empty"), cmp.counts.differ ? "bad" : cmp.counts.only_sheet + cmp.counts.only_dash ? "warn" : "ok", `/compare?m=${m}`),
  ];
  const rows = periodsWithData(d).reverse().map((p) => {
    const du = duesFor(d, p), la = landlordFor(d).find((x) => x.period === p) || { invoiced: 0, paid: 0 }, c = compareFor(d, p);
    const diff = c.counts.differ + c.counts.only_sheet + c.counts.only_dash;
    const state = c.total ? (diff ? badge(t("overview.differ_count", { count: diff }), c.counts.differ ? "bad" : "warn") : badge(t("overview.all_agree"), "ok")) : badge(t("overview.nothing_to_compare"), "mute");
    return `<tr${p === m ? ' class="warn"' : ""}><td><a href="/?m=${p}">${esc(periodLabel(p))}</a></td>${n(du.totals.expected)}${n(du.totals.business)}${n(du.totals.personal)}<td class="n">${du.totals.missing ? `<a href="/dues?m=${p}">${money(du.totals.missing)}</a>` : ""}</td>${n(la.invoiced)}${n(la.paid)}<td><a href="/compare?m=${p}">${state}</a></td></tr>`;
  }).join("");
  const cols = [["overview.col_month"], ["overview.col_expected", "n"], ["overview.col_received_business", "n"], ["overview.col_received_personal", "n"], ["overview.col_missing", "n"], ["overview.col_landlord_billed", "n"], ["overview.col_landlord_paid", "n"], ["overview.col_sheet"]];
  const body = `<h1>${esc(periodLabel(m))}</h1>${monthNav("/", m)}
<div class="tiles">${tiles.join("")}</div>
<h2>${t("overview.by_month")}</h2>${table(`${head(cols)}<tbody>${rows || emptyRow(8, t("overview.empty", { link: pageLink("/import", "nav.import") }))}</tbody>`)}`;
  return page("overview.title", body, user);
}

// Members with credit (balance below zero) up to the period, from memberBalance. Null if it can't be worked out.
async function creditsOwed(env, d, period) {
  try {
    let cents = 0, count = 0;
    for (const m of d.members) {
      if (m.status === "left") continue;
      const b = await memberBalance(env, m.id, period);
      const bal = b && Number.isFinite(Number(b.balance)) ? Number(b.balance) : 0;
      if (bal < 0) { cents += -bal; count++; }
    }
    return { cents, count };
  } catch (e) {
    console.log("memberBalance failed", e && e.name ? e.name : "error");
    return null;
  }
}

// ---------- Dues ----------
export async function duesPage(env, user, url) {
  const d = await loadData(env);
  const m = pickPeriod(url, d);
  const { rows, unmatched, totals: tt } = duesFor(d, m);
  const tr = rows.map((r) => `<tr><td><a href="/members/${r.member.id}">${esc(r.member.name)}</a>${r.member.status !== "active" ? ` ${badge(label(STATUS_LABEL, r.member.status), "mute")}` : ""}</td>
<td>${label(TYPE_LABEL, r.member.type)}</td><td>${label(PAYS_LABEL, r.member.pays_by)}</td>${n(r.expected)}${n(r.received || null)}
<td>${r.payments.map((p) => `${esc(shortDate(p.txn_date))} <span class="muted">${label(ACCOUNT_LABEL, p.account)}${p.kind === "dues_offset" ? ` · ${t("dues.offset")}` : ""}</span>${p.personal ? " " + personalBadge() : ""}${confBadge(p.confidence)}`).join("<br>")}${r.credits ? `${r.payments.length ? "<br>" : ""}${t("dues.credited", { link: raw(`<a href="/expenses">${t("dues.shop_expenses", { amount: money(r.credits) })}</a>`) })}` : ""}</td>
<td>${r.status ? duesBadge(r.status) : ""}${r.inferred ? " " + badge(t("badges.inferred"), "warn") : ""}</td>
<td class="n">${r.sheet === null ? "" : `${money(r.sheet)} ${r.sheetOk ? badge(t("dues.sheet_match"), "ok", plain("dues.sheet_match_title")) : badge(t("dues.sheet_mismatch"), "bad", plain("dues.sheet_mismatch_title"))}`}</td></tr>`).join("");
  const um = unmatched.length ? `<h2>${t("dues.unmatched")}</h2>${table(`${head([["dues.col_date"], ["dues.col_from"], ["dues.col_amount", "n"], ["dues.col_account"], [""]])}${unmatched.map((p) => `<tr><td>${esc(p.txn_date)}</td><td>${esc(p.counterparty || "?")}</td>${n(p.cents)}<td>${label(ACCOUNT_LABEL, p.account)}${p.personal ? " " + personalBadge() : ""}</td><td><a href="/ledger/${p.id}">${t("common.assign")}</a></td></tr>`).join("")}`)}` : "";
  const cols = [["dues.col_member"], ["dues.col_type"], ["dues.col_pays_by"], ["dues.col_expected", "n"], ["dues.col_received", "n"], ["dues.col_payments"], ["dues.col_status"], ["dues.col_sheet", "n"]];
  const body = `<h1>${t("dues.heading", { month: periodLabel(m) })}</h1>${monthNav("/dues", m)}
<div class="tiles">${tile(t("overview.expected"), money(tt.expected))}${tile(t("overview.received_business"), money(tt.business), tt.offsets ? t("overview.includes_offsets", { amount: money(tt.offsets) }) : "")}${tile(t("overview.received_personal"), money(tt.personal), t("overview.reconciled_separately"), tt.personal ? "info" : "")}${tile(t("overview.missing"), money(tt.missing), t("overview.missing_members", { count: tt.missingCount }), tt.missingCount ? "bad" : "ok")}</div>
${table(`${head(cols)}
<tbody>${tr || emptyRow(8, t("dues.empty", { link: pageLink("/members", "nav.members") }))}</tbody>
<tfoot><tr>${th("common.total")}<th></th><th></th>${nh(tt.expected)}${nh(tt.received)}<th></th><th></th>${nh(tt.sheet)}</tr></tfoot>`)}
<p class="muted">${t("dues.help")}</p>${um}`;
  return page("dues.title", body, user);
}

// ---------- Landlord ----------
export async function landlordPage(env, user) {
  const d = await loadData(env);
  const ps = landlordFor(d);
  const blocks = ps.map((p) => `<h2>${esc(periodLabel(p.period))} ${p.balance > 0 ? badge(t("landlord.unpaid", { amount: money(p.balance) }), "bad") : p.balance < 0 ? badge(t("landlord.overpaid", { amount: money(-p.balance) }), "warn") : badge(t("landlord.settled"), "ok")}${p.late.length ? " " + badge(t("landlord.paid_late"), "warn") : ""}</h2>
<div class="row2"><div><b>${t("landlord.billed")}</b>${table(`<tr>${th("landlord.col_suite")}${th("landlord.col_invoice")}${th("landlord.col_line")}${th("landlord.col_amount", "n")}</tr>${p.invoices.map((i) => `<tr><td>${esc(i.suite || "")}</td><td><a href="/ledger/${i.id}">${esc(i.invoice_no || "?")}</a></td><td>${label(LINE_LABEL, i.line)}${confBadge(i.confidence)}</td>${n(i.cents)}</tr>`).join("") || emptyRow(4, t("landlord.no_bill"))}<tr><th colspan="3">${t("common.total")}</th>${nh(p.invoiced)}</tr>`)}</div>
<div><b>${t("landlord.paid")}</b>${table(`<tr>${th("landlord.col_date")}${th("landlord.col_account")}${th("landlord.col_amount", "n")}</tr>${p.payments.map((x) => `<tr><td><a href="/ledger/${x.id}">${esc(x.txn_date)}</a>${x.txn_date > `${p.period}-10` ? " " + badge(t("landlord.late"), "warn") : ""}</td><td>${label(ACCOUNT_LABEL, x.account)}${x.personal ? " " + personalBadge() : ""}${confBadge(x.confidence)}</td>${n(x.cents)}</tr>`).join("") || emptyRow(3, t("landlord.no_payment"))}<tr><th colspan="2">${p.paidPersonal ? t("landlord.total_personal", { amount: money(p.paidPersonal) }) : t("common.total")}</th>${nh(p.paid)}</tr>`)}</div></div>`).join("");
  return page("landlord.title", `<h1>${t("landlord.title")}</h1><p class="muted">${t("landlord.help")}</p>${blocks || `<p class="muted">${t("landlord.empty")}</p>`}`, user);
}

// ---------- Deposits ----------
export async function depositsPage(env, user) {
  const d = await loadData(env);
  const dep = depositsFor(d);
  const tr = dep.rows.map((r) => `<tr><td><a href="/members/${r.member.id}">${esc(r.member.name)}</a> ${r.member.status !== "active" ? badge(label(STATUS_LABEL, r.member.status), r.member.status === "left" || r.member.status === "leaving" ? "warn" : "mute") : ""}</td>${n(r.roster)}${n(r.in)}${n(r.refunds || null)}<td class="n"><b>${money(r.held)}</b></td><td>${r.flags.map((f) => badge(esc(f[0]), f[1])).join(" ") || badge(t("deposits.ok"), "ok")}${r.inferred ? " " + badge(t("badges.inferred"), "warn") : ""}${r.personal ? " " + personalBadge() : ""} <a href="/ledger?member=${r.member.id}&kind=deposit_in">${t("deposits.entries")}</a></td></tr>`).join("");
  const um = dep.unmatched.length ? `<h2>${t("deposits.unmatched")}</h2>${table(dep.unmatched.map((x) => `<tr><td>${esc(x.txn_date)}</td><td>${label(KIND_LABEL, x.kind)}</td><td>${esc(x.counterparty || "?")}</td>${n(x.cents)}<td><a href="/ledger/${x.id}">${t("common.assign")}</a></td></tr>`).join(""))}` : "";
  const flagged = dep.rows.filter((r) => r.flags.length).length;
  const cols = [["deposits.col_member"], ["deposits.col_roster", "n"], ["deposits.col_in", "n"], ["deposits.col_refunded", "n"], ["deposits.col_held", "n"], ["deposits.col_check"]];
  return page("deposits.title", `<h1>${t("deposits.title")}</h1><div class="tiles">${tile(t("deposits.held"), money(dep.held))}${tile(t("deposits.to_check"), String(flagged), t("deposits.to_check_sub"), flagged ? "warn" : "ok")}</div>
${table(`${head(cols)}<tbody>${tr || emptyRow(6, t("deposits.empty"))}</tbody>`)}${um}`, user);
}

// ---------- Sheet check ----------
export async function comparePage(env, user, url) {
  const d = await loadData(env);
  const snap = d.syncedAt ? `<p class="muted">${t("compare.snapshot", { at: d.syncedAt })}</p>` : `<div class="banner">${t("compare.no_snapshot", { link: pageLink("/import", "nav.import") })}</div>`;
  const m = url.searchParams.get("m");
  if (!validPeriod(m)) {
    const rows = periodsWithData(d).reverse().map((p) => {
      const c = compareFor(d, p);
      const by = (k) => { const it = c.items[k]; if (!it.length) return `<td></td>`; const bad = it.filter((i) => i.state !== "agree").length; return `<td>${bad ? badge(t("compare.some_differ", { bad, total: it.length }), it.some((i) => i.state === "differ") ? "bad" : "warn") : badge(t("compare.all_agree", { count: it.length }), "ok")}</td>`; };
      return `<tr><td><a href="/compare?m=${p}">${esc(periodLabel(p))}</a>${c.sheetHasPeriod ? "" : " " + badge(t("compare.not_in_sheet"), "mute")}</td>${by("dues")}${by("invoices")}${by("payments")}${by("deposits")}</tr>`;
    }).join("");
    const cols = [["compare.col_month"], ["compare.col_dues"], ["compare.col_bills"], ["compare.col_paid"], ["compare.col_deposits"]];
    return page("compare.title", `<h1>${t("compare.title")}</h1>${snap}${table(`${head(cols)}<tbody>${rows || emptyRow(5, t("compare.empty"))}</tbody>`)}`, user);
  }
  const c = compareFor(d, m);
  const section = (key, list) => `<h2>${t(key)}</h2>${list.length ? table(`${head([[""], ["compare.col_dashboard", "n"], ["compare.col_sheet", "n"], [""]])}<tbody>${list.sort((a, b) => (a.state === "agree") - (b.state === "agree") || a.label.localeCompare(b.label)).map((i) => `<tr><td>${esc(i.label)}</td>${n(i.ledger)}${n(i.sheet)}<td>${cmpBadge(i.state)}${i.state === "differ" ? ` <span class="muted">${t("compare.off_by", { amount: money(Math.abs(i.ledger - i.sheet)) })}</span>` : ""}</td></tr>`).join("")}</tbody>`) : `<p class="muted">${t("compare.nothing")}</p>`}`;
  const body = `<h1>${t("compare.heading", { month: periodLabel(m) })}</h1>${monthNav("/compare", m)}<p class="back"><a href="/compare">${t("compare.all_months")}</a></p>${snap}
${c.sheetHasPeriod ? "" : `<div class="banner">${t("compare.sheet_empty")}</div>`}
<div class="tiles">${tile(esc(CMP.agree), String(c.counts.agree), "", "ok")}${tile(esc(CMP.differ), String(c.counts.differ), "", c.counts.differ ? "bad" : "")}${tile(esc(CMP.only_sheet), String(c.counts.only_sheet), "", c.counts.only_sheet ? "warn" : "")}${tile(esc(CMP.only_dash), String(c.counts.only_dash), "", c.counts.only_dash ? "warn" : "")}</div>
${section("compare.dues", c.items.dues)}${section("compare.bills", c.items.invoices)}${section("compare.paid", c.items.payments)}${section("compare.deposits", c.items.deposits)}`;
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

export async function fundPage(env, user) {
  const d = await loadData(env);
  const opening = await env.DB.prepare("SELECT value FROM settings WHERE key = 'fund_opening'").first();
  const op = opening ? JSON.parse(opening.value) : null; // { cents, as_of, note }
  const periods = periodsWithData(d);
  let running = op ? op.cents : 0, sheetRunning = op ? op.cents : 0;
  const rows = periods.map((p) => { const f = fundFor(d, p); running += f.net; sheetRunning += f.sheetNet; return { ...f, running, sheetRunning }; });
  const tr = rows.slice().reverse().map((f) => {
    const diff = f.net - f.sheetNet;
    return `<tr><td><a href="/?m=${f.period}">${esc(periodLabel(f.period))}</a></td>${n(f.flexIn)}${n(f.rentGap)}${n(f.electricity + f.internet)}${n(f.memberCredits)}${n(f.shopPurchases)}<td class="n">${badge(money(f.net), f.net < 0 ? "bad" : "ok")}</td>${n(f.sheetHas ? f.sheetIn : null)}${n(f.sheetHas ? f.sheetOut : null)}<td class="n">${!f.sheetHas ? "" : diff === 0 ? badge(t("fund.agrees"), "ok") : badge(money(diff), "warn")}</td>${n(f.running)}${n(f.sheetRunning)}</tr>`;
  }).join("");
  const why = rows.slice().reverse().filter((f) => f.sheetHas && f.net !== f.sheetNet).map((f) => {
    const items = [];
    if (f.flexIn !== f.sheetIn) {
      const list = f.flexDiffs.map((x) => plain("fund.why_flex_member", { name: x.member ? x.member.name : "?", dash: money(x.dash), sheet: money(x.sheet) })).join("; ");
      items.push(list ? t("fund.why_flex_members", { dash: money(f.flexIn), sheet: money(f.sheetIn), list }) : t("fund.why_flex", { dash: money(f.flexIn), sheet: money(f.sheetIn) }));
    }
    if (f.out !== f.sheetOut) {
      items.push(t("fund.why_out", { dash: money(f.out), sheet: money(f.sheetOut) }));
      if (f.purchases.length) items.push(t("fund.why_purchases", { list: f.purchases.map((x) => plain("fund.why_purchase", { vendor: x.counterparty || "?", amount: money(x.cents), date: x.txn_date })).join(", ") }));
      if (f.memberCredits) items.push(t("fund.why_credits", { amount: money(f.memberCredits) }));
    }
    return `<li><b>${esc(periodLabel(f.period))}</b>: ${items.join(" ")}</li>`;
  }).join("");
  const last = rows[rows.length - 1];
  const cols = [["fund.col_month"], ["fund.col_flex_in", "n"], ["fund.col_rent_gap", "n"], ["fund.col_power", "n"], ["fund.col_credits", "n"], ["fund.col_purchases", "n"], ["fund.col_net", "n"], ["fund.col_sheet_in", "n"], ["fund.col_sheet_out", "n"], ["fund.col_vs_sheet", "n"], ["fund.col_balance", "n"], ["fund.col_sheet_balance", "n"]];
  const tiles = last ? `<div class="tiles">${tile(t("fund.balance"), money(last.running), op ? t("fund.balance_from", { amount: money(op.cents), date: op.as_of }) : t("fund.balance_since"), last.running < 0 ? "bad" : "ok")}${tile(t("fund.sheet_balance"), money(last.sheetRunning), t("fund.sheet_balance_sub"), "")}${tile(esc(periodLabel(last.period)), money(last.net), t("fund.month_sheet", { amount: money(last.sheetNet) }), last.net === last.sheetNet ? "ok" : "warn")}</div>` : "";
  const body = `<h1>${t("fund.title")}</h1>
<p class="muted">${t("fund.help")}</p>
${tiles}
${table(`${head(cols)}<tbody>${tr || emptyRow(12, t("fund.empty"))}${op ? `<tr class="muted"><td>${t("fund.opening", { date: op.as_of })}</td><td colspan="9"></td>${n(op.cents)}${n(op.cents)}</tr>` : ""}</tbody>`)}
${why ? `<h2>${t("fund.why")}</h2><ul>${why}</ul>` : `<p>${badge(t("fund.all_agree"), "ok")}</p>`}
<p class="muted">${t("fund.terms")}${op && op.note ? " " + t("fund.opening_note", { note: op.note }) : ""}</p>`;
  return page("fund.title", body, user);
}

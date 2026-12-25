// Admin dashboard pages (read-only views): Overview, Dues, Landlord, Deposits, vs Sheet.
// Data is loaded once per request and the numbers are worked out in plain functions (easy to test).
import { esc, money, layout, addMonths, periodLabel, validPeriod, nyDate } from "./lib.js";
import { memberBalance } from "./expenses.js";

// ---------- labels ----------
export const KIND_LABEL = {
  dues: "Dues", dues_offset: "Dues offset (shop bill they pay)", deposit_in: "Deposit in", deposit_refund: "Deposit refund",
  landlord_invoice: "Landlord bill", landlord_payment: "Paid landlord", expense: "Member expense (credit)", reimbursement: "Reimbursement paid",
  other_in: "Other money in", other_out: "Other money out",
};
export const ACCOUNT_LABEL = { amex_business: "Amex Business", sofi_personal: "Gabe's SoFi (personal)", chase_bkia: "Chase BKIA", direct_ach: "Direct ACH", member_paid: "Paid by member", other: "Other" };
export const PAYS_LABEL = { amex_zelle: "Zelle → Amex", sofi_zelle: "Zelle → SoFi", novo_chase: "Novo/Chase", direct_ach: "Direct ACH", other: "Other", none: "Doesn't pay" };
export const TYPE_LABEL = { full: "Full", flex: "Flex", flex_laser: "Flex + laser", other: "Other" };
export const STATUS_LABEL = { active: "Active", paused: "Paused", leaving: "Leaving", left: "Left", joining: "Joining" };
export const IN_KINDS = ["dues", "dues_offset", "deposit_in", "other_in"];
export const OUT_KINDS = ["deposit_refund", "landlord_payment", "reimbursement", "other_out"];

export function badge(text, cls = "mute", title = "") {
  return `<span class="badge ${cls}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;
}
export const personalBadge = () => badge("Gabe personal", "info", "Landed in or paid from Gabe's personal account — reconciled separately");
export function confBadge(c) {
  if (c === "inferred") return badge("inferred", "warn", "Worked out from other records, not seen on a statement or alert");
  if (c === "unverified") return badge("unverified", "info", "Not confirmed by any source yet");
  return "";
}
const DUES_STATUS = {
  paid: ["Paid", "ok"], paid_late: ["Paid late", "warn"], partial: ["Partial", "warn"], missing: ["Missing", "bad"], due: ["Not due yet", "mute"],
  paused: ["Paused", "mute"], unverified: ["Unverified (ACH)", "info"], not_expected: ["No amount set", "info"], own: ["Own share (pays the landlord)", "mute"],
};
export const duesBadge = (s) => badge(...DUES_STATUS[s]);
const CMP = { agree: ["Agrees", "ok"], differ: ["Differs", "bad"], only_sheet: ["Only in sheet", "warn"], only_dash: ["Only in dashboard", "warn"] };
export const cmpBadge = (s) => badge(...CMP[s]);

const sum = (arr, f = (x) => x.cents) => arr.reduce((a, x) => a + (Number(f(x)) || 0), 0);
const n = (x) => `<td class="n">${x === null || x === undefined || x === "" ? "—" : money(x)}</td>`;
const nh = (x) => `<th class="n">${x === null || x === undefined || x === "" ? "—" : money(x)}</th>`;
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
    if (rosterOnly && h > 0) flags.push(["Paid before June 2026 · roster amount", "mute"]);
    if (!rosterOnly && (m.deposit_cents || 0) !== h && !(m.status === "left" && h === 0)) flags.push(["Roster says " + money(m.deposit_cents || 0), "bad"]);
    if ((m.status === "left" || m.status === "leaving") && h > 0) flags.push([m.status === "left" ? "Left — deposit still held" : "Leaving — refund due", "warn"]);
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
  const memberLabel = (k, l, s) => (k.startsWith("m") ? name(Number(k.slice(1))) : `Unmatched: ${k.slice(2)}`);
  pair("dues",
    // Cash dues only: the sheet books what was paid (e.g. $669.01 or $687.67), not offsets or expense credits.
    group(L.filter((l) => l.kind === "dues"), (r) => memberKey(r, (x) => x.counterparty), (r) => r.cents),
    group(S.filter((r) => r.kind === "dues"), (r) => memberKey(r, (x) => x.from_party), abs), memberLabel);
  pair("invoices",
    group(L.filter((l) => l.kind === "landlord_invoice"), (r) => `${r.invoice_no || "?"} · ${r.line || "?"}`, (r) => r.cents),
    group(S.filter((r) => r.kind === "landlord_invoice"), (r) => { const m = String(r.description || "").match(/invoice\s*#?\s*([A-Za-z0-9-]+)\s+(rent|electric|heat)/i); return m ? `${m[1]} · ${/^rent$/i.test(m[2]) ? "rent" : /^heat/i.test(m[2]) ? "other" : "electricity"}` : "? · ?"; }, abs),
    (k) => `Invoice ${k}`);
  const lp = L.filter((l) => l.kind === "landlord_payment"), sp = S.filter((r) => r.kind === "landlord_payment");
  if (lp.length || sp.length) items.payments.push({ key: "total", label: "Paid to landlord (month total)", ledger: lp.length ? sum(lp) : null, sheet: sp.length ? sum(sp, abs) : null, state: cmpState(lp.length ? sum(lp) : null, sp.length ? sum(sp, abs) : null) });
  pair("deposits",
    group(L.filter((l) => l.kind === "deposit_in" || l.kind === "deposit_refund"), (r) => `${r.kind}|${memberKey(r, (x) => x.counterparty)}`, (r) => r.cents),
    group(S.filter((r) => r.kind === "deposit_in" || r.kind === "deposit_refund"), (r) => `${r.kind}|${memberKey(r, (x) => (r.kind === "deposit_refund" ? x.to_party : x.from_party))}`, abs),
    (k) => { const [kind, mk] = k.split("|"); return `${kind === "deposit_refund" ? "Refund to" : "Deposit from"} ${memberLabel(mk)}`; });
  const all = [...items.dues, ...items.invoices, ...items.payments, ...items.deposits];
  const counts = { agree: 0, differ: 0, only_sheet: 0, only_dash: 0 };
  for (const i of all) counts[i.state]++;
  return { items, counts, total: all.length, sheetHasPeriod: S.length > 0 };
}

// ---------- page bits ----------
function monthNav(path, m, extra = "") {
  return `<p class="muted"><a href="${path}?m=${addMonths(m, -1)}${extra}">← ${esc(periodLabel(addMonths(m, -1)))}</a> · <b>${esc(periodLabel(m))}</b> · <a href="${path}?m=${addMonths(m, 1)}${extra}">${esc(periodLabel(addMonths(m, 1)))} →</a></p>`;
}
function tile(label, value, sub = "", cls = "", href = "") {
  const inner = `<small>${esc(label)}</small><b>${value}</b>${sub ? `<small>${sub}</small>` : ""}`;
  return href ? `<a class="tile ${cls}" href="${esc(href)}">${inner}</a>` : `<div class="tile ${cls}">${inner}</div>`;
}
const page = (title, body, user) => layout(title, body, user, { wide: true });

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
  const t = dues.totals;
  const tiles = [
    tile("Dues expected", money(t.expected), `${dues.rows.filter((r) => r.expected > 0).length} members`, "", `/dues?m=${m}`),
    tile("Received · business", money(t.business), t.offsets ? `incl. ${money(t.offsets)} dues offsets` : "", "", `/dues?m=${m}`),
    tile("Received · Gabe's personal", money(t.personal), "reconciled separately", t.personal ? "info" : "", `/ledger?m=${m}&kind=dues`),
    tile("Missing", money(t.missing), t.missingCount ? `${t.missingCount} member${t.missingCount === 1 ? "" : "s"}` : "nobody", t.missingCount ? "bad" : "ok", `/dues?m=${m}`),
    tile("Unverified (direct ACH)", money(t.unverified), t.unverifiedCount ? `${t.unverifiedCount} — no record yet` : "none", t.unverifiedCount ? "info" : "", `/dues?m=${m}`),
    tile("Landlord: billed / paid", `${money(land.invoiced)} / ${money(land.paid)}`, `${land.paidPersonal ? `${money(land.paidPersonal)} from personal · ` : ""}${land.balance > 0 ? `${money(land.balance)} unpaid` : land.balance < 0 ? `${money(-land.balance)} overpaid` : "settled"}`, land.balance > 0 ? "warn" : "", "/landlord"),
    tile("Deposits held", money(dep.held), `${dep.rows.filter((r) => r.flags.some((f) => f[1] !== "mute")).length} to check`, dep.rows.some((r) => r.flags.some((f) => f[1] !== "mute")) ? "warn" : "", "/deposits"),
    (() => { const f = fundFor(d, m); return tile("BKIA Fund", money(f.net), `flex in ${money(f.flexIn)} · out ${money(f.out)}`, f.net < 0 ? "bad" : "ok", "/fund"); })(),
    tile("Owed to members", owed === null ? "—" : money(owed.cents), owed === null ? "" : owed.count ? `${owed.count} member${owed.count === 1 ? " has" : "s have"} a credit` : "no credits", owed && owed.cents ? "warn" : "", "/expenses"),
    ...(mailFails ? [tile("Emails not sent", String(mailFails), "in the last 7 days", "bad", "/admin")] : []),
    tile("Expenses to review", String(review ? review.n : 0), review && review.n ? "waiting for you" : "queue is empty", review && review.n ? "warn" : "ok", "/expenses"),
    tile("Sheet agreement", `${cmp.counts.agree} agree · ${cmp.counts.differ + cmp.counts.only_sheet + cmp.counts.only_dash} differ`, cmp.sheetHasPeriod ? (d.syncedAt ? `snapshot ${esc(d.syncedAt.slice(0, 10))}` : "") : "sheet has no rows this month", cmp.counts.differ ? "bad" : cmp.counts.only_sheet + cmp.counts.only_dash ? "warn" : "ok", `/compare?m=${m}`),
  ];
  const rows = periodsWithData(d).reverse().map((p) => {
    const du = duesFor(d, p), la = landlordFor(d).find((x) => x.period === p) || { invoiced: 0, paid: 0 }, c = compareFor(d, p);
    const diff = c.counts.differ + c.counts.only_sheet + c.counts.only_dash;
    return `<tr${p === m ? ' class="warn"' : ""}><td><a href="/?m=${p}">${esc(periodLabel(p))}</a></td>${n(du.totals.expected)}${n(du.totals.business)}${n(du.totals.personal)}<td class="n">${du.totals.missing ? `<a href="/dues?m=${p}">${money(du.totals.missing)}</a>` : "—"}</td>${n(la.invoiced)}${n(la.paid)}<td><a href="/compare?m=${p}">${c.total ? (diff ? badge(`${diff} differ`, c.counts.differ ? "bad" : "warn") : badge("all agree", "ok")) : badge("nothing to compare", "mute")}</a></td></tr>`;
  }).join("");
  const body = `<h1>${esc(periodLabel(m))}</h1>${monthNav("/", m)}
<div class="tiles">${tiles.join("")}</div>
<h2>Month by month</h2><div class="scroll"><table class="t"><thead><tr><th>Month</th><th class="n">Expected</th><th class="n">Received (business)</th><th class="n">Received (personal)</th><th class="n">Missing</th><th class="n">Landlord billed</th><th class="n">Landlord paid</th><th>vs sheet</th></tr></thead><tbody>${rows || `<tr><td colspan="8" class="muted">No data yet. Load some on <a href="/import">Import</a>.</td></tr>`}</tbody></table></div>`;
  return page("Overview", body, user);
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
  const { rows, unmatched, totals: t } = duesFor(d, m);
  const tr = rows.map((r) => `<tr><td><a href="/members/${r.member.id}">${esc(r.member.name)}</a>${r.member.status !== "active" ? ` ${badge(STATUS_LABEL[r.member.status], "mute")}` : ""}</td>
<td>${esc(TYPE_LABEL[r.member.type] || r.member.type)}</td><td>${esc(PAYS_LABEL[r.member.pays_by] || r.member.pays_by)}</td>${n(r.expected)}${n(r.received || null)}
<td>${r.payments.map((p) => `${esc(shortDate(p.txn_date))} <span class="muted">${esc(ACCOUNT_LABEL[p.account] || p.account)}${p.kind === "dues_offset" ? " · offset" : ""}</span>${p.personal ? " " + personalBadge() : ""}${confBadge(p.confidence)}`).join("<br>") || (r.credits ? "" : "—")}${r.credits ? `${r.payments.length ? "<br>" : ""}<a href="/expenses">${money(r.credits)} shop expenses</a> <span class="muted">credited</span>` : ""}</td>
<td>${r.status ? duesBadge(r.status) : ""}${r.inferred ? " " + badge("inferred", "warn") : ""}</td>
<td class="n">${r.sheet === null ? `<span class="muted">—</span>` : `${money(r.sheet)} ${r.sheetOk ? badge("✓", "ok") : badge("✗", "bad")}`}</td></tr>`).join("");
  const um = unmatched.length ? `<h2>Payments not matched to a member</h2><table class="t"><tr><th>Date</th><th>From</th><th class="n">Amount</th><th>Account</th><th></th></tr>${unmatched.map((p) => `<tr><td>${esc(p.txn_date)}</td><td>${esc(p.counterparty || "?")}</td>${n(p.cents)}<td>${esc(ACCOUNT_LABEL[p.account])}${p.personal ? " " + personalBadge() : ""}</td><td><a href="/ledger/${p.id}">Assign</a></td></tr>`).join("")}</table>` : "";
  const body = `<h1>Dues · ${esc(periodLabel(m))}</h1>${monthNav("/dues", m)}
<div class="tiles">${tile("Expected", money(t.expected))}${tile("Received · business", money(t.business), t.offsets ? `incl. ${money(t.offsets)} dues offsets` : "")}${tile("Gabe's personal", money(t.personal), "reconciled separately", t.personal ? "info" : "")}${tile("Missing", money(t.missing), `${t.missingCount} member${t.missingCount === 1 ? "" : "s"}`, t.missingCount ? "bad" : "ok")}</div>
<div class="scroll"><table class="t"><thead><tr><th>Member</th><th>Type</th><th>Pays by</th><th class="n">Expected</th><th class="n">Received</th><th>Payments</th><th>Status</th><th class="n">Sheet</th></tr></thead>
<tbody>${tr || `<tr><td colspan="8" class="muted">Nothing expected or received this month. Set expected amounts on <a href="/members">Members</a>.</td></tr>`}</tbody>
<tfoot><tr><th>Total</th><th></th><th></th>${nh(t.expected)}${nh(t.received)}<th></th><th></th>${nh(t.sheet)}</tr></tfoot></table></div>
<p class="muted">Received counts dues, dues offsets (bills a member pays for BKIA, like internet) and approved shop expenses they paid for. The sheet column compares cash dues only. Paid late = last payment after the 5th. Direct ACH members are "unverified", not missing, when nothing is recorded.</p>${um}`;
  return page("Dues", body, user);
}

// ---------- Landlord ----------
export async function landlordPage(env, user) {
  const d = await loadData(env);
  const ps = landlordFor(d);
  const blocks = ps.map((p) => `<h2>${esc(periodLabel(p.period))} ${p.balance > 0 ? badge(`${money(p.balance)} unpaid`, "bad") : p.balance < 0 ? badge(`${money(-p.balance)} overpaid`, "warn") : badge("settled", "ok")}${p.late.length ? " " + badge("paid after the 10th", "warn") : ""}</h2>
<div class="row2"><div><b>Billed</b><table class="t"><tr><th>Suite</th><th>Invoice</th><th>Line</th><th class="n">Amount</th></tr>${p.invoices.map((i) => `<tr><td>${esc(i.suite || "—")}</td><td><a href="/ledger/${i.id}">${esc(i.invoice_no || "—")}</a></td><td>${esc(i.line || "—")}${confBadge(i.confidence)}</td>${n(i.cents)}</tr>`).join("") || `<tr><td colspan="4" class="muted">No bill recorded</td></tr>`}<tr><th colspan="3">Total</th>${nh(p.invoiced)}</tr></table></div>
<div><b>Paid</b><table class="t"><tr><th>Date</th><th>Account</th><th class="n">Amount</th></tr>${p.payments.map((x) => `<tr><td><a href="/ledger/${x.id}">${esc(x.txn_date)}</a>${x.txn_date > `${p.period}-10` ? " " + badge("late", "warn") : ""}</td><td>${esc(ACCOUNT_LABEL[x.account])}${x.personal ? " " + personalBadge() : ""}${confBadge(x.confidence)}</td>${n(x.cents)}</tr>`).join("") || `<tr><td colspan="3" class="muted">No payment recorded</td></tr>`}<tr><th colspan="2">Total${p.paidPersonal ? ` <span class="muted">(${money(p.paidPersonal)} personal)</span>` : ""}</th>${nh(p.paid)}</tr></table></div></div>`).join("");
  return page("Landlord", `<h1>Landlord</h1><p class="muted">Bills from the landlord for suites 332 and 338 (rent and electricity) against what was paid, by the month the bill is for. A payment dated after the 10th of that month is flagged.</p>${blocks || `<p class="muted">No landlord bills or payments yet.</p>`}`, user);
}

// ---------- Deposits ----------
export async function depositsPage(env, user) {
  const d = await loadData(env);
  const dep = depositsFor(d);
  const tr = dep.rows.map((r) => `<tr><td><a href="/members/${r.member.id}">${esc(r.member.name)}</a> ${r.member.status !== "active" ? badge(STATUS_LABEL[r.member.status], r.member.status === "left" || r.member.status === "leaving" ? "warn" : "mute") : ""}</td>${n(r.roster)}${n(r.in)}${n(r.refunds || null)}<td class="n"><b>${money(r.held)}</b></td><td>${r.flags.map((f) => badge(f[0], f[1])).join(" ") || badge("OK", "ok")}${r.inferred ? " " + badge("inferred", "warn") : ""}${r.personal ? " " + personalBadge() : ""} <a href="/ledger?member=${r.member.id}&kind=deposit_in">entries</a></td></tr>`).join("");
  const um = dep.unmatched.length ? `<h2>Deposit entries not matched to a member</h2><table class="t">${dep.unmatched.map((x) => `<tr><td>${esc(x.txn_date)}</td><td>${esc(KIND_LABEL[x.kind])}</td><td>${esc(x.counterparty || "?")}</td>${n(x.cents)}<td><a href="/ledger/${x.id}">Assign</a></td></tr>`).join("")}</table>` : "";
  return page("Deposits", `<h1>Deposits</h1><div class="tiles">${tile("Held now", money(dep.held))}${tile("To check", String(dep.rows.filter((r) => r.flags.length).length), "roster ≠ ledger, or member left", dep.rows.some((r) => r.flags.length) ? "warn" : "ok")}</div>
<div class="scroll"><table class="t"><thead><tr><th>Member</th><th class="n">Roster</th><th class="n">Paid in</th><th class="n">Refunded</th><th class="n">Held</th><th>Check</th></tr></thead><tbody>${tr || `<tr><td colspan="6" class="muted">No deposits recorded.</td></tr>`}</tbody></table></div>${um}`, user);
}

// ---------- vs Sheet ----------
export async function comparePage(env, user, url) {
  const d = await loadData(env);
  const snap = d.syncedAt ? `<p class="muted">Sheet snapshot taken ${esc(d.syncedAt)}. Compared by month and amount (the sheet books dues on the 1st, so dates are ignored).</p>` : `<div class="banner">No sheet snapshot loaded yet. Import the sheet's Cost Log on <a href="/import">Import</a>.</div>`;
  const m = url.searchParams.get("m");
  if (!validPeriod(m)) {
    const rows = periodsWithData(d).reverse().map((p) => {
      const c = compareFor(d, p);
      const by = (k) => { const it = c.items[k]; if (!it.length) return `<td class="muted">—</td>`; const bad = it.filter((i) => i.state !== "agree").length; return `<td>${bad ? badge(`${bad} of ${it.length} differ`, it.some((i) => i.state === "differ") ? "bad" : "warn") : badge(`${it.length} agree`, "ok")}</td>`; };
      return `<tr><td><a href="/compare?m=${p}">${esc(periodLabel(p))}</a>${c.sheetHasPeriod ? "" : " " + badge("not in sheet", "mute")}</td>${by("dues")}${by("invoices")}${by("payments")}${by("deposits")}</tr>`;
    }).join("");
    return page("vs Sheet", `<h1>Dashboard vs the shared sheet</h1>${snap}<div class="scroll"><table class="t"><thead><tr><th>Month</th><th>Dues</th><th>Landlord bills</th><th>Landlord paid</th><th>Deposits</th></tr></thead><tbody>${rows || `<tr><td colspan="5" class="muted">Nothing to compare yet.</td></tr>`}</tbody></table></div>`, user);
  }
  const c = compareFor(d, m);
  const section = (title, list) => `<h2>${title}</h2>${list.length ? `<table class="t"><thead><tr><th></th><th class="n">Dashboard</th><th class="n">Sheet</th><th></th></tr></thead><tbody>${list.sort((a, b) => (a.state === "agree") - (b.state === "agree") || a.label.localeCompare(b.label)).map((i) => `<tr><td>${esc(i.label)}</td>${n(i.ledger)}${n(i.sheet)}<td>${cmpBadge(i.state)}${i.state === "differ" ? ` <span class="muted">off by ${money(Math.abs(i.ledger - i.sheet))}</span>` : ""}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">Nothing in either.</p>`}`;
  const body = `<h1>vs Sheet · ${esc(periodLabel(m))}</h1>${monthNav("/compare", m)}<p><a href="/compare">All months</a></p>${snap}
${c.sheetHasPeriod ? "" : `<div class="banner">The sheet snapshot has no rows for this month, so everything shows as "Only in dashboard".</div>`}
<div class="tiles">${tile("Agree", String(c.counts.agree), "", "ok")}${tile("Differ", String(c.counts.differ), "", c.counts.differ ? "bad" : "")}${tile("Only in sheet", String(c.counts.only_sheet), "", c.counts.only_sheet ? "warn" : "")}${tile("Only in dashboard", String(c.counts.only_dash), "", c.counts.only_dash ? "warn" : "")}</div>
${section("Dues by member", c.items.dues)}${section("Landlord bills (invoice · line)", c.items.invoices)}${section("Paid to landlord", c.items.payments)}${section("Deposits", c.items.deposits)}`;
  return page("vs Sheet", body, user);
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
    return `<tr><td><a href="/?m=${f.period}">${esc(periodLabel(f.period))}</a></td>${n(f.flexIn)}${n(f.rentGap)}${n(f.electricity + f.internet)}${n(f.memberCredits)}${n(f.shopPurchases)}<td class="n">${badge(money(f.net), f.net < 0 ? "bad" : "ok")}</td>${n(f.sheetHas ? f.sheetIn : null)}${n(f.sheetHas ? f.sheetOut : null)}<td class="n">${!f.sheetHas ? "—" : diff === 0 ? badge("agrees", "ok") : badge(money(diff), "warn")}</td>${n(f.running)}${n(f.sheetRunning)}</tr>`;
  }).join("");
  const why = rows.slice().reverse().filter((f) => f.sheetHas && f.net !== f.sheetNet).map((f) => {
    const items = [];
    if (f.flexIn !== f.sheetIn) items.push(`Flex dues: ${money(f.flexIn)} received vs ${money(f.sheetIn)} booked in the sheet${f.flexDiffs.length ? ` (${f.flexDiffs.map((x) => `${esc(x.member ? x.member.name : "?")}: ${money(x.dash)} received, ${money(x.sheet)} booked`).join("; ")})` : ""}.`);
    if (f.out !== f.sheetOut) items.push(`Paid out: ${money(f.out)} here vs ${money(f.sheetOut)} in the sheet${f.purchases.length ? `. Shop purchases counted here: ${f.purchases.map((x) => `${esc(x.counterparty || "?")} ${money(x.cents)} (${esc(x.txn_date)})`).join(", ")}` : ""}${f.memberCredits ? `. Member expense credits here: ${money(f.memberCredits)}` : ""}.`);
    return `<li><b>${esc(periodLabel(f.period))}</b>: ${items.join(" ")}</li>`;
  }).join("");
  const last = rows[rows.length - 1];
  const body = `<h1>BKIA Fund</h1>
<p class="muted">Flex members' dues are the fund. It covers the gap between rent and the full members' $750s, electricity, internet and shop costs. Nothing here is paid back to Gabe. Months follow the sheet's Cost Split periods (3rd to the 2nd).</p>
${last ? `<div class="tiles">${tile("Fund balance", money(last.running), op ? `from the sheet's ${money(op.cents)} on ${esc(op.as_of)}` : "since tracking started", last.running < 0 ? "bad" : "ok")}${tile("Sheet's balance", money(last.sheetRunning), "same start, sheet's own fund rows", "")}${tile(esc(periodLabel(last.period)), money(last.net), `sheet ${money(last.sheetNet)}`, last.net === last.sheetNet ? "ok" : "warn")}</div>` : ""}
<div class="scroll"><table class="t"><thead><tr><th>Month</th><th class="n">Flex dues in</th><th class="n">Rent gap</th><th class="n">Electricity + internet</th><th class="n">Member expense credits</th><th class="n">Shop purchases</th><th class="n">Net</th><th class="n">Sheet in</th><th class="n">Sheet out</th><th class="n">vs sheet</th><th class="n">Month-end balance</th><th class="n">Sheet month-end</th></tr></thead><tbody>${tr || `<tr><td colspan="12" class="muted">No data yet.</td></tr>`}${op ? `<tr class="muted"><td>Opening, ${esc(op.as_of)}</td><td colspan="9"></td>${n(op.cents)}${n(op.cents)}</tr>` : ""}</tbody></table></div>
${why ? `<h2>Why months differ from the sheet</h2><ul>${why}</ul>` : `<p>${badge("Every month agrees with the sheet", "ok")}</p>`}
<p class="muted">Rent gap = rent on the landlord's invoices minus what full members owe that month (Gabe's own $750 included). Flex dues in = what the bank alerts show; the sheet books flex dues as they're expected.${op && op.note ? " Opening balance: " + esc(op.note) : ""}</p>`;
  return page("BKIA Fund", body, user, { wide: true });
}

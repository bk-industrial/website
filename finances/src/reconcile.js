// Fund reconciliation (Gabe, Dec 27 2026: "We need to reconcile them with Jesse first so have a detailed
// discrepancy section for us to review"). Starts at the sheet's Fund balance, walks every difference, and ends
// at this app's balance with nothing left unexplained. Each line can carry a decision and a note from an admin.
// A decision is a record for the reviewers only: it never changes the ledger, the opening balance or the sheet.
import { esc, cash, money, layout, periodLabel, nyDate, nyTime, nowIso, form, redirect } from "./lib.js";
import { t, plain, tGroup } from "./text.js";
import {
  loadData, fundFor, fundSeries, fundOpening, periodsWithData, defaultPeriod, compareFor,
  badge, backToMore, SOURCE_LABEL, ACCOUNT_LABEL, CONFIDENCE_LABEL,
} from "./views.js";
import { audit, changes } from "./records.js";

const R = (key, vars) => t(`reconcile.${key}`, vars);
const RP = (key, vars) => plain(`reconcile.${key}`, vars);
const DECISIONS = ["open", "sheet", "app", "both"];
const sum = (a, f = (x) => x.cents) => a.reduce((s, x) => s + (Number(f(x)) || 0), 0);
const isFlex = (d, id) => { const m = d.byId.get(id); return !!m && (m.type === "flex" || m.type === "flex_laser"); };

// The items (each { cents }) that add up to target, smallest set first; null when none do. Few items a month.
function subsetSum(items, target) {
  const n = Math.min(items.length, 16);
  let best = null;
  for (let mask = 1; mask < 1 << n; mask++) {
    let s = 0; const pick = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) { s += items[i].cents; pick.push(items[i]); }
    if (s === target && (!best || pick.length < best.length)) best = pick;
  }
  return best;
}

// Every difference between the sheet's Fund and this app's, month by month up to `upTo`.
// line.delta is this app's balance minus the sheet's, for that line: the lines add up to app - sheet.
export function fundGap(d, op, upTo) {
  const series = fundSeries(d, op).filter((x) => x.period <= upTo);
  const last = series[series.length - 1] || null;
  const lines = [];
  for (const p of periodsWithData(d).filter((x) => x <= upTo)) {
    const f = fundFor(d, p);
    if (!f.sheetHas) continue;
    const month = periodLabel(p);
    // Money in: flex dues, member by member.
    let explainedIn = 0;
    for (const y of f.flexDiffs) {
      const id = y.member ? y.member.id : null;
      const name = y.member ? y.member.name : "?";
      const appRows = d.ledger.filter((l) => l.period === p && l.kind === "dues" && l.member_id === id);
      const sheetRows = d.sheet.filter((r) => r.period === p && r.kind === "dues" && r.member_id === id);
      const kind = y.dash === 0 ? "sheet_only" : y.sheet === 0 ? "app_only" : "amount";
      explainedIn += y.sheet - y.dash;
      lines.push({
        key: `dues:${p}:${id}`, period: p, kind, delta: y.dash - y.sheet,
        who: RP("who_dues", { name, month }),
        sheetSays: y.sheet ? RP("sheet_dues", { amount: cash(y.sheet) }) : RP("sheet_dues_none"),
        appSays: y.dash ? RP("app_dues", { amount: cash(y.dash) }) : RP("app_dues_none"),
        appEvidence: appRows.map(evidenceRow), sheetEvidence: sheetRows.map(sheetRow),
        question: kind === "sheet_only" ? RP("q_sheet_only", { name, month }) : kind === "app_only" ? RP("q_app_only", { name, month }) : RP("q_amount", { name, month }),
      });
    }
    const restIn = (f.sheetIn - f.flexIn) - explainedIn;
    if (restIn) lines.push({ key: `in:${p}`, period: p, kind: "in", delta: -restIn, who: RP("who_in", { month }), sheetSays: RP("sheet_in", { amount: cash(f.sheetIn) }), appSays: RP("app_in", { amount: cash(f.flexIn) }), appEvidence: [], sheetEvidence: [], question: RP("q_in") });
    // Money out: the costs this app takes from the Fund that the sheet's rows don't cover, one by one.
    const outGap = f.out - f.sheetOut;
    if (outGap) {
      const items = [
        ...d.ledger.filter((l) => l.period === p && l.kind === "expense" && l.account === "member_paid"),
        ...f.purchases,
      ];
      const pick = outGap > 0 ? subsetSum(items, outGap) : null;
      if (pick) {
        for (const l of pick) lines.push({
          key: `cost:${l.id}`, period: p, kind: "cost", delta: -l.cents,
          who: RP("who_cost", { what: l.counterparty || "?", month }),
          sheetSays: RP("sheet_cost_none"), appSays: RP("app_cost", { amount: cash(l.cents) }),
          appEvidence: [evidenceRow(l)], sheetEvidence: [], question: RP("q_cost"),
        });
      } else {
        lines.push({ key: `costs:${p}`, period: p, kind: "costs", delta: -outGap, who: RP("who_costs", { month }), sheetSays: RP("sheet_out", { amount: cash(f.sheetOut) }), appSays: RP("app_out", { amount: cash(f.out) }), appEvidence: [], sheetEvidence: [], question: RP("q_costs") });
      }
    }
  }
  const gap = last ? last.running - last.sheetRunning : 0;
  const rest = gap - sum(lines, (l) => l.delta);
  if (rest) lines.push({ key: "rest", period: upTo, kind: "rest", delta: rest, who: RP("who_rest"), sheetSays: "", appSays: "", appEvidence: [], sheetEvidence: [], question: RP("q_rest") });
  return { app: last ? last.running : 0, sheet: last ? last.sheetRunning : 0, gap, upTo: last ? last.period : upTo, lines };
}
function evidenceRow(l) {
  return RP("ev_app_row", { date: l.txn_date, amount: cash(l.cents), source: SOURCE_LABEL[l.source] || l.source || "?", account: ACCOUNT_LABEL[l.account] || l.account || "?" })
    + (l.confidence && l.confidence !== "confirmed" ? ` (${CONFIDENCE_LABEL[l.confidence] || l.confidence})` : "");
}
function sheetRow(r) { return RP("ev_sheet_row", { date: r.row_date || "?", amount: cash(Math.abs(r.cents)), what: r.description || "?" }); }

// Differences that don't move the Fund: full members' dues, landlord bills and payments, deposits.
export function otherDiffs(d, upTo) {
  const out = [];
  for (const p of periodsWithData(d).filter((x) => x <= upTo)) {
    const c = compareFor(d, p);
    if (!c.sheetHasPeriod) continue;
    const keep = (i) => i.state !== "agree";
    const dues = c.items.dues.filter((i) => keep(i) && !(i.key.startsWith("m") && isFlex(d, Number(i.key.slice(1)))));
    for (const i of [...dues, ...c.items.invoices.filter(keep), ...c.items.payments.filter(keep), ...c.items.deposits.filter(keep)]) out.push({ period: p, ...i });
  }
  return out.reverse();
}

export async function reviews(env) {
  try { return new Map((await env.DB.prepare("SELECT * FROM fund_review").all()).results.map((r) => [r.key, r])); } catch { return new Map(); }
}
// For Home and Board update: the gap now and how many lines still wait for a decision.
export async function gapStatus(env, d, op, upTo) {
  const g = fundGap(d, op, upTo);
  const rv = await reviews(env);
  const open = g.lines.filter((l) => !decided(rv.get(l.key))).length;
  return { ...g, open, count: g.lines.length };
}
const decided = (r) => !!r && !!r.decision && r.decision !== "open";

export async function reconcilePage(env, user, url) {
  const d = await loadData(env);
  const op = await fundOpening(env);
  const g = fundGap(d, op, defaultPeriod(d, nyDate()));
  const rv = await reviews(env);
  const DEC = tGroup("reconcile.decisions");
  const done = g.lines.filter((l) => decided(rv.get(l.key))).length;
  const saved = url.searchParams.get("saved") === "1" ? `<div class="banner">${R("saved")}</div>` : "";
  const delta = (c) => c > 0 ? R("delta_up", { amount: cash(c) }) : R("delta_down", { amount: cash(-c) });
  const card = (l) => {
    const r = rv.get(l.key) || {};
    const sug = !r.finding ? "" : r.suggest && r.suggest !== "open" && DECISIONS.includes(r.suggest) ? `<p>${badge(RP("suggested", { answer: DEC[r.suggest] }), "info")}</p>` : `<p>${badge(RP("unsettled"), "warn")}</p>`;
    const ev = (label, list, none) => `<p class="muted" style="margin:.2rem 0"><b>${label}</b> ${list.length ? list.map(esc).join("; ") : none}</p>`;
    const opts = DECISIONS.map((k) => `<option value="${k}"${(r.decision || "open") === k ? " selected" : ""}>${esc(DEC[k])}</option>`).join("");
    const by = r.decided_by ? `<p class="muted">${R("decided_by", { who: r.decided_by, when: nyTime(r.decided_at) })}</p>` : "";
    return `<div class="card" id="${esc(l.key)}"><p style="margin:0"><b>${esc(l.who)}</b> ${decided(r) ? badge(DEC[r.decision], "ok") : ""}</p>
<p style="font-size:1.15rem;margin:.3rem 0">${delta(l.delta)}</p>
${l.sheetSays ? `<p style="margin:.2rem 0">${esc(l.sheetSays)} ${esc(l.appSays)}</p>` : ""}
${l.kind === "rest" ? "" : ev(R("ev_app"), l.appEvidence, R(l.kind === "sheet_only" ? "ev_app_none_dues" : "ev_none"))}
${l.kind === "rest" ? "" : ev(R("ev_sheet"), l.sheetEvidence, R("ev_none"))}
${r.finding ? `<p style="margin:.4rem 0"><b>${R("finding_label", { date: nyTime(r.finding_at) })}</b> ${esc(r.finding)}</p>` : ""}${sug}
<p style="margin:.4rem 0"><b>${R("question_label")}</b> ${esc(l.question)}</p>
<details><summary>${R("decide")}</summary><form method="post" action="/compare/fund/${esc(l.key)}">
<label for="d-${esc(l.key)}">${R("decision_label")}</label><select id="d-${esc(l.key)}" name="decision">${opts}</select>
<label for="n-${esc(l.key)}">${R("note_label")}</label><textarea id="n-${esc(l.key)}" name="note" maxlength="1000">${esc(r.note || "")}</textarea>
<button class="btn small dark" type="submit">${R("save")}</button></form><p class="muted">${R("decide_help")}</p></details>${by}</div>`;
  };
  const open = g.lines.filter((l) => !decided(rv.get(l.key)));
  const closed = g.lines.filter((l) => decided(rv.get(l.key)));
  // Lines still to decide, grouped by where the evidence points: the ones it doesn't settle come first.
  const SUG = ["unsettled", "app", "sheet", "both"];
  const sugOf = (l) => { const s = (rv.get(l.key) || {}).suggest; return s && s !== "open" && SUG.includes(s) ? s : "unsettled"; };
  const groups = SUG.map((k) => ({ k, lines: open.filter((l) => sugOf(l) === k) })).filter((x) => x.lines.length);
  const GH = tGroup("reconcile.groups");
  const summary = groups.length ? `<dl class="nums">${groups.map((x) => `<dt><a href="#g-${x.k}">${esc(GH[x.k])}</a></dt><dd>${cash(Math.abs(sum(x.lines, (l) => l.delta)))}<small>${R("group_sub", { count: x.lines.length, dir: sum(x.lines, (l) => l.delta) < 0 ? RP("dir_less") : RP("dir_more") })}</small></dd>`).join("")}</dl>` : "";
  const other = otherDiffs(d, g.upTo);
  const CMP = tGroup("compare_state");
  const otherHtml = other.length ? `<ul class="items">${other.map((i) => `<li style="padding:.5rem .2rem">${esc(periodLabel(i.period))} · <b>${esc(i.label)}</b>: ${R("other_row", { app: i.ledger == null ? RP("none") : money(i.ledger), sheet: i.sheet == null ? RP("none") : money(i.sheet) })} ${badge(CMP[i.state] || i.state, i.state === "differ" ? "bad" : "warn")} <a href="/compare?m=${i.period}">${R("other_open")}</a></li>`).join("")}</ul>` : `<p class="muted">${R("other_empty")}</p>`;
  const body = `${backToMore()}${saved}<h1>${R("title")}</h1>
<p class="lead">${g.gap ? R("lead", { sheet: cash(g.sheet), app: cash(g.app), gap: cash(Math.abs(g.gap)), month: periodLabel(g.upTo) }) : R("agree", { amount: cash(g.app) })}</p>
${g.lines.length ? `<p>${R("progress", { count: g.lines.length, done })}</p>` : ""}
<p class="muted">${R("what_numbers")}</p>
<dl class="nums"><dt>${R("start")}</dt><dd>${cash(g.sheet)}</dd>
<dt>${R("moves", { count: g.lines.length })}</dt><dd>${g.gap > 0 ? "+" : g.gap < 0 ? "-" : ""}${cash(Math.abs(g.gap))}</dd>
<dt>${R("end")}</dt><dd>${cash(g.app)}</dd></dl>
${open.length ? `<h2>${R("open_heading", { count: open.length })}</h2>${summary}${groups.map((x) => `<h3 id="g-${x.k}">${esc(GH[x.k])}</h3>${x.lines.map(card).join("")}`).join("")}` : ""}
${closed.length ? `<h2>${R("closed_heading", { count: closed.length })}</h2>${closed.map(card).join("")}` : ""}
<h2>${R("other_title")}</h2><p class="muted">${R("other_lead")}</p>${otherHtml}
<details><summary>${R("how")}</summary><p class="muted">${R("how_body")}</p></details>`;
  return layout(RP("title"), body, user);
}

export async function reconcilePost(request, env, user, key) {
  const f = await form(request);
  const decision = DECISIONS.includes(f.decision) ? f.decision : "open";
  const note = String(f.note || "").trim().slice(0, 1000);
  const before = await env.DB.prepare("SELECT * FROM fund_review WHERE key = ?").bind(key).first();
  const at = nowIso();
  await env.DB.prepare(`INSERT INTO fund_review (key, decision, note, decided_by, decided_at) VALUES (?, ?, ?, ?, ?)
ON CONFLICT(key) DO UPDATE SET decision = excluded.decision, note = excluded.note, decided_by = excluded.decided_by, decided_at = excluded.decided_at`)
    .bind(key, decision, note, user.email, at).run();
  const diff = changes({ decision: before?.decision ?? null, note: before?.note ?? null }, { decision, note });
  if (Object.keys(diff).length) await audit(env, user.email, "fund_decision", `fund:${key}`, diff);
  return redirect(`/compare/fund?saved=1#${key}`);
}

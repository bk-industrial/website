// What the board asks about at its monthly meeting, beyond the Fund balance (board notes, 2024 to Dec 2026):
// are we safe (reserve goal in months of rent), do flex dues still cover the Fund's costs, who is paused,
// leaving or joining, and what the shop owes members. Built from data already here; nothing is invented.
import { esc, cash, periodLabel, addMonths, form, redirect, sameOrigin } from "./lib.js";
import { t, plain } from "./text.js";
import { audit, changes } from "./records.js";

const B = (key, vars) => t(`board.${key}`, vars);
const BP = (key, vars) => plain(`board.${key}`, vars);
const sum = (a, f = (x) => x.cents) => a.reduce((s, x) => s + (Number(f(x)) || 0), 0);
const isFlex = (m) => m.type === "flex" || m.type === "flex_laser";

// The reserve goal is the board's call, kept as an admin setting: { months } of rent.
export async function reserveGoal(env) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'fund_reserve'").first();
  try { const v = r ? JSON.parse(r.value) : null; return v && Number(v.months) > 0 ? { months: Number(v.months), note: v.note || "" } : null; } catch { return null; }
}

// d: loadData; m: the current month; f: fundFor(d, m); balance: the Fund balance after m.
export async function boardFacts(env, d, m, f, balance) {
  const rent = sum(d.ledger.filter((l) => l.period === m && l.kind === "landlord_invoice" && l.line === "rent"));
  const goal = await reserveGoal(env);
  const flex = d.members.filter(isFlex);
  const paidIds = new Set(d.ledger.filter((l) => l.period === m && l.kind === "dues").map((l) => l.member_id));
  const flexPaying = flex.filter((x) => x.status === "active" && paidIds.has(x.id)).length;
  const flexActive = flex.filter((x) => x.status === "active").length;
  const flexPaused = flex.filter((x) => x.status === "paused").length;
  const next = addMonths(m, 1);
  const expNext = d.expected.filter((e) => e.period === next);
  const flexExpNext = sum(expNext.filter((e) => { const x = d.byId.get(e.member_id); return x && isFlex(x); }));
  const prorated = expNext.filter((e) => { const x = d.byId.get(e.member_id); return x && e.cents > 0 && e.cents < x.dues_cents; })
    .map((e) => ({ name: d.byId.get(e.member_id).name, cents: e.cents }));
  const by = (st) => d.members.filter((x) => x.status === st).map((x) => x.name);
  let owed = { cents: 0, count: 0, period: null }, review = 0;
  try {
    const o = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(cents) AS c, MIN(period) AS p FROM expenses WHERE status = 'approved' AND member_id IS NOT NULL AND period > ?").bind(m).first();
    owed = { cents: Number(o.c || 0), count: Number(o.n || 0), period: o.p };
    review = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM expenses WHERE status = 'review'").first()).n || 0);
  } catch { /* no expenses table in an old copy */ }
  return {
    rent, goal, goalCents: goal && rent ? Math.round(goal.months * rent) : null, monthsCovered: rent ? balance / rent : null,
    flexPaying, flexActive, flexPaused, flexIn: f.flexIn, out: f.out,
    next, expNextSet: expNext.length > 0, flexExpNext, prorated,
    paused: by("paused"), leaving: by("leaving"), joining: by("joining"), owed, review,
  };
}

// The section on Board update, and its lines for the copy text.
export function boardSection(x, balance, m, reconciling = false) {
  const pct = x.goalCents ? Math.min(100, Math.round((balance / x.goalCents) * 100)) : null;
  const reserve = x.goal
    ? `<p>${B("reserve", { balance: cash(balance), goal: cash(x.goalCents || 0), months: x.goal.months })}</p>${pct != null ? `<div class="bar" role="img" aria-label="${esc(BP("reserve_pct", { pct }))}"><span style="width:${pct}%"></span></div><p class="muted">${B("reserve_pct", { pct })}</p>` : ""}`
    : `<p class="muted">${B("reserve_unset")}</p>`;
  const recNote = reconciling && x.goal ? `<p class="muted">${B("reserve_reconciling")}</p>` : "";
  const coverKey = x.out ? (x.flexIn >= x.out ? "cover" : "cover_short") : null;
  const coverVars = { in: cash(x.flexIn), out: cash(x.out), diff: cash(Math.abs(x.flexIn - x.out)), month: periodLabel(m) };
  const covered = x.monthsCovered != null ? `<p>${B("months_covered", { months: x.monthsCovered.toFixed(1), rent: cash(x.rent) })}</p>` : "";
  const flex = `<p>${B("flex", { paying: x.flexPaying, active: x.flexActive, paused: x.flexPaused })}${coverKey ? " " + (coverKey === "cover" ? B("cover", coverVars) : B("cover_short", coverVars)) : ""}</p>`;
  const names = (list) => list.length ? esc(list.join(", ")) : esc(BP("nobody"));
  const changes = `<ul class="plain"><li>${B("paused", { names: names(x.paused) })}</li><li>${B("leaving", { names: names(x.leaving) })}</li><li>${B("joining", { names: names(x.joining) })}</li>${x.prorated.map((p) => `<li>${B("prorated", { name: p.name, amount: cash(p.cents), month: periodLabel(x.next) })}</li>`).join("")}</ul>
<p class="muted">${x.expNextSet ? B("next_flex", { month: periodLabel(x.next), amount: cash(x.flexExpNext) }) : B("next_unset", { month: periodLabel(x.next) })}</p>`;
  const owed = `<p>${x.owed.count ? B("owed", { amount: cash(x.owed.cents), count: x.owed.count, month: periodLabel(x.owed.period) }) : B("owed_none")}${x.review ? " " + B("owed_review", { count: x.review }) : ""} <a href="/expenses">${B("owed_go")}</a></p>`;
  const html = `<h2>${B("safe")}</h2>${reserve}${covered}${recNote}
<h2>${B("flex_heading")}</h2>${flex}
<h2>${B("changes_heading")}</h2>${changes}
<h2>${B("owed_heading")}</h2>${owed}`;
  const copy = [
    x.goal && x.goalCents ? BP(reconciling ? "copy_reserve_reconciling" : "copy_reserve", { balance: cash(balance), goal: cash(x.goalCents), months: x.goal.months, pct }) : "",
    x.monthsCovered != null ? BP("copy_months", { months: x.monthsCovered.toFixed(1) }) : "",
    BP("copy_flex", { paying: x.flexPaying, active: x.flexActive, paused: x.flexPaused }) + (coverKey ? " " + (coverKey === "cover" ? BP("copy_cover", coverVars) : BP("copy_cover_short", coverVars)) : ""),
    x.paused.length ? BP("copy_paused", { names: x.paused.join(", ") }) : "",
    x.leaving.length ? BP("copy_leaving", { names: x.leaving.join(", ") }) : "",
    x.joining.length ? BP("copy_joining", { names: x.joining.join(", ") }) : "",
    x.owed.count ? BP("copy_owed", { amount: cash(x.owed.cents), month: periodLabel(x.owed.period) }) : "",
  ].filter(Boolean);
  return { html, copy };
}

export function reserveForm(goal) {
  return `<details><summary>${B("reserve_set")}</summary><form method="post" action="/fund/reserve" class="inline">
<label for="reserve-months">${B("reserve_label")}</label><input type="number" id="reserve-months" name="months" min="1" max="24" step="0.5" value="${esc(goal ? String(goal.months) : "")}" required>
<label for="reserve-note">${B("reserve_note_label")}</label><input type="text" id="reserve-note" name="note" maxlength="200" value="${esc(goal ? goal.note : "")}">
<button class="btn small dark" type="submit">${B("reserve_save")}</button></form><p class="muted">${B("reserve_help")}</p></details>`;
}

export async function reservePost(request, env, user) {
  if (!sameOrigin(request)) return new Response(plain("errors.forbidden"), { status: 403 });
  const f = await form(request);
  const months = Number(f.months);
  if (!(months > 0 && months <= 24)) return redirect("/fund");
  const note = String(f.note || "").trim().slice(0, 200);
  const before = await reserveGoal(env);
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('fund_reserve', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify({ months, note })).run();
  const diff = changes({ months: before ? before.months : null, note: before ? before.note : null }, { months, note });
  if (Object.keys(diff).length) await audit(env, user.email, "reserve_goal", "settings", diff);
  return redirect("/fund");
}

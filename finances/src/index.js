// BKIA Finances: private dashboard that shadows the board's shared sheet with its own ledger, runs the expense
// workflow and computes the monthly member invoice. Cloudflare Worker + D1 + KV (receipts) + send_email (sign-in).
// Served at https://shop.bkindustrial.art/finances (the old finances.bkindustrial.art forwards there). Everything except sign-in, /healthz and /robots.txt needs a session.
// Privacy: never log names, emails, amounts or payloads. Only counts and error class names.
import {
  BASE, PREFIX, OLD_HOST, nyTime, SESSION_COOKIE, esc, money, toCents, nowIso, addMonths, periodLabel, validPeriod, sha256hex, randomToken, redirect,
  sameOrigin, form, currentUser, memberByEmail, sendMail, layout, table,
} from "./lib.js";
import { t, plain, raw } from "./text.js";
import { applyImport, processStaged, recomputeFor, validateLedgerRow, KINDS, ACCOUNTS, SOURCES, CONFIDENCE, LINES } from "./import.js";
import { handleExpenseEmail, expensesRoute, expensePage } from "./expenses.js";
import { invoicesRoute, recomputeInvoices } from "./invoices.js";
import { reconcilePage, reconcilePost } from "./reconcile.js";
import { reservePost } from "./board.js";
import { audit, changes, recordsRoute, recordsSection, maybeBackup } from "./records.js";
import {
  overviewPage, duesPage, landlordPage, depositsPage, comparePage, fundPage, morePage, backToMore, badge, personalBadge, confBadge,
  KIND_LABEL, ACCOUNT_LABEL, PAYS_LABEL, TYPE_LABEL, STATUS_LABEL, SOURCE_LABEL, CONFIDENCE_LABEL, LINE_LABEL, IN_KINDS, OUT_KINDS,
} from "./views.js";

const TOKEN_MS = 20 * 60 * 1000;
const SESSION_DAYS = { admin: 14, member: 30 };
const errName = (e) => (e && e.name ? e.name : "error");

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Old address: forward, keeping the path and query (older sign-in links and bookmarks).
    if (url.hostname === OLD_HOST) {
      const to = `${BASE}${url.pathname}${url.search}`;
      return new Response(null, { status: ["GET", "HEAD"].includes(request.method) ? 301 : 308, headers: { location: to } });
    }
    // Under the shop's address the app lives at /finances; inside, routes keep their own paths.
    if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + "/")) return new Response(plain("errors.not_found_title"), { status: 404 });
    const inner = new URL(url);
    inner.pathname = url.pathname.slice(PREFIX.length) || "/";
    const req = new Request(inner.toString(), request);
    let res;
    try {
      res = await route(req, env, ctx);
    } catch (e) {
      console.log("error", errName(e));
      res = layout(plain("errors.title"), `<h1>${t("errors.title")}</h1><p>${t("errors.body")}</p><p class="back"><a href="/">${t("errors.back")}</a></p>`, null, { status: 500 });
    }
    return mount(res, inner.pathname);
  },

  async scheduled(event, env, ctx) {
    let staged = 0;
    try { staged = await processStaged(env); } catch (e) { console.log("staged imports failed", errName(e)); }
    try { await recomputeInvoices(env); } catch (e) { console.log("recomputeInvoices failed", errName(e)); }
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM login_tokens WHERE expires_at < ?").bind(Date.now()),
        env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(Date.now()),
        env.DB.prepare("INSERT INTO settings (key, value) VALUES ('last_cron_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(nowIso()),
      ]);
    } catch (e) { console.log("cleanup failed", errName(e)); }
    try { await maybeBackup(env); } catch (e) { console.log("backup failed", errName(e)); }
    if (staged) console.log("staged imports processed", staged);
  },

  // Mail to expenses@bkindustrial.art (Email Routing → this worker).
  async email(message, env, ctx) {
    return handleExpenseEmail(message, env, ctx);
  },
};

// Put /finances in front of our own links, form targets and redirects. Pages are built here, so every
// in-app link is a double-quoted attribute that starts with a single "/".
// Which menu item a path belongs to, for pages that don't say. Anything not in the menu lives under More.
export function navFor(path) {
  const p = path.replace(/\/+$/, "") || "/";
  for (const top of ["/me/expenses", "/me", "/dues", "/expenses", "/invoices", "/more"]) if (p === top || p.startsWith(top + "/")) return top;
  return p === "/" ? "/" : "/more";
}
function markNav(html, path) {
  if (html.includes('aria-current="page"')) return html;
  const nav = html.match(/<nav class="sub[^"]*"[^>]*>[\s\S]*?<\/nav>/);
  if (!nav) return html;
  const marked = nav[0].replace(`<a href="${navFor(path)}">`, `<a href="${navFor(path)}" aria-current="page">`);
  return html.replace(nav[0], marked);
}
export async function mount(res, path = "/") {
  const h = new Headers(res.headers);
  const loc = h.get("location");
  if (loc && loc.startsWith("/") && !loc.startsWith("//")) h.set("location", PREFIX + loc);
  if (!(h.get("content-type") || "").includes("text/html")) return new Response(res.body, { status: res.status, headers: h });
  const html = markNav(await res.text(), path).replace(/(\s(?:href|action|src|formaction)=")\/(?!\/)/g, `$1${PREFIX}/`);
  h.delete("content-length");
  return new Response(html, { status: res.status, headers: h });
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  if (method === "POST" && !sameOrigin(request)) return new Response(plain("errors.forbidden"), { status: 403 });

  // ---- public
  if (path === "/healthz") return new Response("ok", { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });
  if (path === "/login" && method === "POST") return loginPost(request, env, ctx);
  if (path === "/verify" && method === "GET") return verifyForm(url);
  if (path === "/verify" && method === "POST") return verifyPost(request, env);
  if (path === "/logout" && method === "POST") return logout(request, env);

  const user = await currentUser(request, env);
  if (path === "/expense" && method === "GET") return expensePage(env, user, url);
  if (path === "/login") return user ? redirect(user.role === "admin" ? "/" : "/me") : loginPage(url);
  if (!user) return loginPage(url, 401);

  // ---- members: their own pages only
  const isMe = path === "/me" || path.startsWith("/me/");
  if (user.role !== "admin" && !(isMe || path.startsWith("/files/"))) return redirect("/me");

  if (isMe || path === "/expenses" || path.startsWith("/expenses/") || path.startsWith("/files/")) {
    return (await expensesRoute(request, env, ctx, user, url)) || notFound(user);
  }
  if (path === "/invoices" || path.startsWith("/invoices/")) {
    return (await invoicesRoute(request, env, ctx, user, url)) || notFound(user);
  }

  // ---- admin pages
  if (user.role !== "admin") return redirect("/me");
  if (path.startsWith("/admin/") || path === "/settings/auto-approve") {
    const r = await recordsRoute(request, env, user, path);
    if (r) return r;
  }
  let m;
  if (method === "GET") {
    if (path === "/") return overviewPage(env, user, url);
    if (path === "/dues") return duesPage(env, user, url);
    if (path === "/landlord") return landlordPage(env, user, url);
    if (path === "/deposits") return depositsPage(env, user, url);
    if (path === "/fund") return fundPage(env, user, url);
    if (path === "/more") return morePage(env, user);
    if (path === "/compare") return comparePage(env, user, url);
    if (path === "/compare/fund") return reconcilePage(env, user, url);
    if (path === "/ledger") return ledgerList(env, user, url);
    if (path === "/ledger/new") return ledgerForm(env, user, null, url);
    if ((m = path.match(/^\/ledger\/(\d+)$/))) return ledgerForm(env, user, Number(m[1]), url);
    if (path === "/members") return membersList(env, user, url);
    if ((m = path.match(/^\/members\/(\d+)$/))) return memberPage(env, user, Number(m[1]), url);
    if (path === "/import") return importPage(env, user, url);
    if (path === "/admin") return adminPage(env, user, url);
    if (path === "/logout") return redirect("/admin");
  } else if (method === "POST") {
    if (path === "/ledger/new") return ledgerSave(request, env, user, null);
    if ((m = path.match(/^\/ledger\/(\d+)$/))) return ledgerSave(request, env, user, Number(m[1]));
    if ((m = path.match(/^\/ledger\/(\d+)\/delete$/))) return ledgerDelete(request, env, user, Number(m[1]));
    if (path === "/members/new") return memberCreate(request, env, user);
    if ((m = path.match(/^\/members\/(\d+)$/))) return memberSave(request, env, user, Number(m[1]));
    if ((m = path.match(/^\/members\/(\d+)\/expected$/))) return expectedSet(request, env, user, Number(m[1]));
    if ((m = path.match(/^\/members\/(\d+)\/fill$/))) return expectedFill(request, env, user, Number(m[1]));
    if ((m = path.match(/^\/compare\/fund\/([a-z]+(?::[\w-]+){0,2})$/))) return reconcilePost(request, env, user, m[1]);
    if (path === "/fund/reserve") return reservePost(request, env, user);
    if (path === "/import") return importPost(request, env, user);
    if (path === "/import/process") return importProcess(env);
    if (path === "/admin/add") return adminAdd(request, env, user);
    if (path === "/admin/remove") return adminRemove(request, env, user);
  }
  return notFound(user);
}

const notFound = (user) => layout(plain("errors.not_found_title"), `<h1>${t("errors.not_found_title")}</h1><p>${t("errors.not_found_body", { link: raw(`<a href="${user && user.role !== "admin" ? "/me" : "/"}">${t("errors.go_back")}</a>`) })}</p>`, user, { status: 404 });
// Ledger, members, import and admin live under More in the nav.
const wide = (title, body, user, opts = {}) => layout(title, body, user, { wide: true, nav: "/more", ...opts });
// blank: HTML-safe text for an empty first option, or null for none.
const sel = (name, values, labels, current, blank = null) =>
  `<select name="${name}">${blank !== null ? `<option value="">${blank}</option>` : ""}${values.map((v) => `<option value="${esc(v)}"${String(current ?? "") === String(v) ? " selected" : ""}>${esc(labels ? labels[v] || v : v)}</option>`).join("")}</select>`;
const dollars = (c) => (c === null || c === undefined ? "" : (c / 100).toFixed(2));

// ---------- sign-in ----------
function loginPage(url, status = 200) {
  const err = url.searchParams.get("e") ? `<div class="banner danger">${t("signin.expired")}</div>` : "";
  return layout(plain("signin.title"), `${err}<h1>${t("signin.title")}</h1><p>${t("signin.intro")}</p>
<form method="post" action="/login"><label for="email">${t("signin.email_label")}</label><input type="email" id="email" name="email" required autocomplete="email"><button class="btn primary" type="submit">${t("signin.submit")}</button></form>`, null, { status });
}

async function loginPost(request, env, ctx) {
  const f = await form(request);
  const email = String(f.email || "").trim().toLowerCase();
  // Where to land after signing in: only the expense page is allowed, so the link can't be pointed elsewhere.
  const next = f.next === "expense" ? "expense" : "";
  const msg = layout(plain("signin.check_title"), `<h1>${t("signin.check_title")}</h1><p>${t("signin.check_body")}</p><p class="back"><a href="${next ? "/expense" : "/login"}">${t("signin.back")}</a></p>`, null);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return msg;
  const admin = await env.DB.prepare("SELECT email FROM admin_emails WHERE email = ?").bind(email).first();
  if (!admin && !(await memberByEmail(env, email))) return msg;
  // tokens created in the last 15 minutes still have more than 5 minutes left
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ? AND expires_at > ?").bind(email, Date.now() + TOKEN_MS - 15 * 60 * 1000).first();
  if (recent.n >= 3) return msg;
  const token = randomToken();
  await env.DB.prepare("INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?,?,?)").bind(await sha256hex(token), email, Date.now() + TOKEN_MS).run();
  ctx.waitUntil(sendMail(env, email, plain("signin.mail_subject"), plain("signin.mail_body", { link: `${BASE}/verify?t=${token}${next ? `&n=${next}` : ""}` })));
  return msg;
}

function verifyForm(url) {
  const token = url.searchParams.get("t") || "";
  const next = url.searchParams.get("n") === "expense" ? "expense" : "";
  return layout(plain("signin.title"), `<h1>${t("signin.verify_heading")}</h1><form method="post" action="/verify"><input type="hidden" name="t" value="${esc(token)}">${next ? `<input type="hidden" name="n" value="${next}">` : ""}<button class="btn primary" type="submit">${t("signin.verify_button")}</button></form>`, null);
}

async function verifyPost(request, env) {
  const f = await form(request);
  const token = String(f.t || "");
  if (!/^[a-f0-9]{64}$/.test(token)) return redirect("/login?e=1");
  const row = await env.DB.prepare("DELETE FROM login_tokens WHERE token_hash = ? AND expires_at > ? RETURNING email").bind(await sha256hex(token), Date.now()).first();
  if (!row) return redirect("/login?e=1");
  const admin = await env.DB.prepare("SELECT email FROM admin_emails WHERE email = ?").bind(row.email).first();
  const member = admin ? null : await memberByEmail(env, row.email);
  if (!admin && !member) return redirect("/login?e=1");
  const role = admin ? "admin" : "member";
  const maxAge = SESSION_DAYS[role] * 24 * 60 * 60;
  const session = randomToken();
  await env.DB.prepare("INSERT INTO sessions (token_hash, email, role, member_id, expires_at) VALUES (?,?,?,?,?)")
    .bind(await sha256hex(session), row.email, role, member ? member.id : null, Date.now() + maxAge * 1000).run();
  await env.DB.prepare("DELETE FROM login_tokens WHERE expires_at < ?").bind(Date.now()).run();
  return redirect(f.n === "expense" ? "/expense" : role === "admin" ? "/" : "/me", { "set-cookie": `${SESSION_COOKIE}=${session}; Path=${PREFIX}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax` });
}

async function logout(request, env) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`${SESSION_COOKIE}=([a-f0-9]{64})`));
  if (m) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256hex(m[1])).run();
  return redirect("/login", { "set-cookie": `${SESSION_COOKIE}=; Path=${PREFIX}; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
}

// ---------- ledger ----------
async function membersAll(env) {
  return (await env.DB.prepare("SELECT * FROM members ORDER BY sort, name").all()).results;
}
const signed = (l) => (IN_KINDS.includes(l.kind) ? l.cents : OUT_KINDS.includes(l.kind) ? -l.cents : null);

async function ledgerList(env, user, url) {
  const m = url.searchParams.get("m"), kind = url.searchParams.get("kind"), member = url.searchParams.get("member");
  const where = [], args = [];
  if (validPeriod(m)) { where.push("l.period = ?"); args.push(m); }
  if (KINDS.includes(kind)) { where.push("l.kind = ?"); args.push(kind); }
  if (member === "none") where.push("l.member_id IS NULL");
  else if (/^\d+$/.test(member || "")) { where.push("l.member_id = ?"); args.push(Number(member)); }
  const rows = (await env.DB.prepare(`SELECT l.*, mb.name AS member_name FROM ledger l LEFT JOIN members mb ON mb.id = l.member_id ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY l.txn_date DESC, l.id DESC LIMIT 501`).bind(...args).all()).results;
  const more = rows.length > 500;
  if (more) rows.pop();
  const members = await membersAll(env);
  const inBiz = rows.filter((r) => IN_KINDS.includes(r.kind) && !r.personal).reduce((a, r) => a + r.cents, 0);
  const inPer = rows.filter((r) => IN_KINDS.includes(r.kind) && r.personal).reduce((a, r) => a + r.cents, 0);
  const outBiz = rows.filter((r) => OUT_KINDS.includes(r.kind) && !r.personal).reduce((a, r) => a + r.cents, 0);
  const outPer = rows.filter((r) => OUT_KINDS.includes(r.kind) && r.personal).reduce((a, r) => a + r.cents, 0);
  const filters = `<form class="inline noprint" method="get" action="/ledger">
<label>${t("ledger.month")}<br><input type="month" name="m" value="${esc(validPeriod(m) ? m : "")}"></label>
<label>${t("ledger.kind")}<br>${sel("kind", KINDS, KIND_LABEL, kind, t("ledger.all_kinds"))}</label>
<label>${t("ledger.member")}<br><select name="member"><option value="">${t("ledger.everyone")}</option><option value="none"${member === "none" ? " selected" : ""}>${t("ledger.unmatched")}</option>${members.map((x) => `<option value="${x.id}"${String(x.id) === member ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>
<button class="btn small dark" type="submit">${t("ledger.filter")}</button> <a class="btn small" href="/ledger">${t("ledger.clear")}</a> <a class="btn small primary" href="/ledger/new">${t("ledger.add")}</a></form>`;
  const tr = rows.map((r) => {
    const s = signed(r);
    return `<tr><td class="d">${esc(r.txn_date)}</td><td class="d">${esc(r.period)}</td><td>${esc(KIND_LABEL[r.kind] || r.kind)}${r.line ? ` <span class="muted">· ${esc(LINE_LABEL[r.line] || r.line)}${r.suite ? " " + esc(r.suite) : ""}</span>` : ""}</td>
<td>${r.member_name ? `<a href="/members/${r.member_id}">${esc(r.member_name)}</a>` : `<span class="muted">${esc(r.counterparty || "")}</span>`}</td>
<td class="n">${s === null ? `<span class="muted">${money(r.cents)}</span>` : money(s)}</td><td>${esc(ACCOUNT_LABEL[r.account] || r.account)}${r.personal ? " " + personalBadge() : ""}${confBadge(r.confidence)}</td>
<td class="muted">${esc(SOURCE_LABEL[r.source] || r.source)}${r.note ? ` · ${esc(r.note.slice(0, 80))}` : ""}</td><td><a href="/ledger/${r.id}">${t(r.expense_id ? "ledger.view" : "ledger.edit")}</a></td></tr>`;
  }).join("");
  const saved = /^\d+$/.test(url.searchParams.get("saved") || "") ? `<div class="banner">${t("ledger.saved", { id: url.searchParams.get("saved") })}</div>` : "";
  const cols = ["ledger.col_date", "ledger.col_for", "ledger.col_what", "ledger.col_who", "ledger.col_amount", "ledger.col_account", "ledger.col_source", ""];
  const body = `${saved}${backToMore()}<h1>${t("ledger.title")}</h1><p class="muted">${t("ledger.help")}</p>${filters}
<div class="tiles"><div class="tile"><small>${t("ledger.in_business")}</small><b>${money(inBiz)}</b></div><div class="tile"><small>${t("ledger.out_business")}</small><b>${money(outBiz)}</b></div><div class="tile info"><small>${t("ledger.personal")}</small><b>${t("ledger.in_out", { in: money(inPer), out: money(outPer) })}</b><small>${t("overview.reconciled_separately")}</small></div></div>
${table(`<thead><tr>${cols.map((k, i) => `<th${i === 4 ? ' class="n"' : ""}>${k ? t(k) : ""}</th>`).join("")}</tr></thead><tbody>${tr || `<tr><td colspan="8" class="muted">${t("ledger.empty")}</td></tr>`}</tbody>`)}
${more ? `<p class="muted">${t("ledger.more")}</p>` : ""}`;
  return wide(plain("ledger.title"), body, user);
}

async function ledgerForm(env, user, id, url, values = null, errors = []) {
  let row = null;
  if (id) {
    row = await env.DB.prepare("SELECT * FROM ledger WHERE id = ?").bind(id).first();
    if (!row) return notFound(user);
  }
  const members = await membersAll(env);
  const v = values || (row ? { date: row.txn_date, period: row.period, kind: row.kind, member: row.member_id, counterparty: row.counterparty, amount: dollars(row.cents), account: row.account, source: row.source, confidence: row.confidence, personal: row.personal, suite: row.suite, invoice_no: row.invoice_no, line: row.line, ref: row.source_ref, note: row.note } : { date: "", period: url.searchParams.get("m") || "", kind: url.searchParams.get("kind") || "dues", account: "amex_business", source: "manual", confidence: "confirmed" });
  if (row && row.expense_id) {
    const r = (key, val) => `<tr><th>${t(key)}</th><td>${val}</td></tr>`;
    return wide(plain("ledger_form.entry_title"), `<h1>${t("ledger_form.entry_heading", { id: row.id })}</h1><div class="banner">${t("ledger_form.from_expense", { id: row.expense_id, link: raw(`<a href="/expenses">${t("nav.expenses")}</a>`) })}</div>
${table(`${r("ledger_form.date", esc(row.txn_date))}${r("ledger_form.credits_month", esc(row.period))}${r("ledger_form.member", esc((members.find((x) => x.id === row.member_id) || {}).name || ""))}${r("ledger_form.amount_plain", money(row.cents))}${r("ledger_form.note", esc(row.note || ""))}`)}<p class="back"><a href="/ledger">${t("ledger_form.back")}</a></p>`, user);
  }
  const inp = (name, key, type = "text", extra = "") => `<label>${t(key)}<input type="${type}" name="${name}" value="${esc(v[name] ?? "")}"${extra}></label>`;
  const errs = errors.length ? `<div class="banner danger"><b>${t("ledger_form.not_saved")}</b><br>${errors.map(esc).join("<br>")}</div>` : "";
  const body = `<h1>${row ? t("ledger_form.entry_heading", { id: row.id }) : t("ledger_form.add_heading")}</h1>${errs}
<form method="post" action="${row ? `/ledger/${row.id}` : "/ledger/new"}">
<div class="row2">${inp("date", "ledger_form.date", "date", " required")}${inp("period", "ledger_form.period", "month")}</div>
<div class="row2"><label>${t("ledger_form.kind")}${sel("kind", KINDS, KIND_LABEL, v.kind)}</label><label>${t("ledger_form.amount")}<input type="text" inputmode="decimal" name="amount" value="${esc(v.amount ?? "")}" required></label></div>
<div class="row2"><label>${t("ledger_form.member")}<select name="member"><option value="">${t("common.none_option")}</option>${members.map((x) => `<option value="${x.id}"${String(x.id) === String(v.member ?? "") ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>${inp("counterparty", "ledger_form.counterparty")}</div>
<div class="row2"><label>${t("ledger_form.account")}${sel("account", ACCOUNTS, ACCOUNT_LABEL, v.account)}</label><label>${t("ledger_form.source")}${sel("source", SOURCES, SOURCE_LABEL, v.source)}</label></div>
<div class="row2"><label>${t("ledger_form.confidence")}${sel("confidence", CONFIDENCE, CONFIDENCE_LABEL, v.confidence)}</label><label><input type="checkbox" name="personal" value="1"${v.personal && v.personal !== "0" ? " checked" : ""}> ${t("ledger_form.personal")}</label></div>
<details${v.suite || v.invoice_no || v.line ? " open" : ""}><summary>${t("ledger_form.bill_details")}</summary><div class="row2">${inp("suite", "ledger_form.suite")}${inp("invoice_no", "ledger_form.invoice_no")}</div><label>${t("ledger_form.line")}${sel("line", LINES, LINE_LABEL, v.line, t("common.none_option"))}</label></details>
${inp("ref", "ledger_form.ref")}
<label>${t("ledger_form.note")}<textarea name="note">${esc(v.note ?? "")}</textarea></label>
<button class="btn small primary" type="submit">${t(row ? "ledger_form.save" : "ledger_form.add")}</button> <a class="btn small" href="/ledger">${t("ledger_form.cancel")}</a></form>
${row ? `<h2>${t("ledger_form.delete_heading")}</h2><form method="post" action="/ledger/${row.id}/delete" onsubmit="return confirm(${esc(JSON.stringify(plain("ledger_form.delete_confirm")))})"><label><input type="checkbox" name="confirm" value="yes" required> ${t("ledger_form.delete_check", { id: row.id })}</label><button class="btn small danger" type="submit">${t("ledger_form.delete_button")}</button></form>` : ""}`;
  return wide(plain(row ? "ledger_form.entry_title" : "ledger_form.add_title"), body, user, { status: errors.length ? 400 : 200 });
}

async function ledgerSave(request, env, user, id) {
  const f = await form(request);
  const existing = id ? await env.DB.prepare("SELECT * FROM ledger WHERE id = ?").bind(id).first() : null;
  if (id && !existing) return notFound(user);
  if (existing && existing.expense_id) return redirect(`/ledger/${id}`);
  const ids = new Set((await env.DB.prepare("SELECT id FROM members").all()).results.map((r) => String(r.id)));
  const errors = [];
  const row = validateLedgerRow(f, (x) => (ids.has(String(x)) ? Number(x) : null), (field, what) => errors.push(`${field}: ${what}`));
  if (row && row.source_ref) {
    const dup = await env.DB.prepare("SELECT id FROM ledger WHERE source_ref = ? AND id != ?").bind(row.source_ref, id || 0).first();
    if (dup) errors.push(plain("import.errors.ref_taken", { id: dup.id }));
  }
  if (!row || errors.length) return ledgerForm(env, user, id, new URL(request.url), f, errors);
  const cols = ["txn_date", "period", "kind", "member_id", "counterparty", "cents", "account", "source", "confidence", "personal", "suite", "invoice_no", "line", "note", "source_ref"];
  let newId = id;
  if (existing) {
    await env.DB.prepare(`UPDATE ledger SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).bind(...cols.map((c) => row[c]), nowIso(), id).run();
  } else {
    const r = await env.DB.prepare(`INSERT INTO ledger (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`).bind(...cols.map((c) => row[c])).first();
    newId = r.id;
  }
  await audit(env, user.email, existing ? "ledger_edit" : "ledger_add", `ledger:${newId}`, existing ? changes(existing, row, cols) : Object.fromEntries(cols.filter((c) => row[c] !== null && row[c] !== undefined).map((c) => [c, row[c]])));
  const bills = [row.kind === "landlord_invoice" ? row.period : null, existing && existing.kind === "landlord_invoice" ? existing.period : null].filter(Boolean);
  await recomputeFor(env, bills);
  return redirect(`/ledger?m=${row.period}&saved=${newId}`);
}

async function ledgerDelete(request, env, user, id) {
  const f = await form(request);
  const row = await env.DB.prepare("SELECT * FROM ledger WHERE id = ?").bind(id).first();
  if (!row) return notFound(user);
  if (row.expense_id || f.confirm !== "yes") return redirect(`/ledger/${id}`);
  await env.DB.prepare("DELETE FROM ledger WHERE id = ?").bind(id).run();
  await audit(env, user.email, "ledger_delete", `ledger:${id}`, Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)));
  if (row.kind === "landlord_invoice") await recomputeFor(env, [row.period]);
  return redirect(`/ledger?m=${row.period}`);
}

// ---------- members ----------
async function membersList(env, user, url) {
  const members = await membersAll(env);
  const err = url.searchParams.get("e") === "name" ? `<div class="banner danger">${t("members.name_taken")}</div>` : "";
  const signIn = (x) => (x.status === "left" ? `<span class="muted">${t("members.left")}</span>` : x.email ? badge(t("members.can_sign_in"), "info") : `<span class="muted">${t("members.no_email")}</span>`);
  const tr = members.map((x) => `<tr><td><a href="/members/${x.id}">${esc(x.name)}</a>${x.short ? ` <span class="muted">(${esc(x.short)})</span>` : ""}</td><td>${esc(TYPE_LABEL[x.type] || x.type)}</td><td class="n">${money(x.dues_cents)}</td><td>${esc(PAYS_LABEL[x.pays_by] || x.pays_by)}</td><td>${badge(esc(STATUS_LABEL[x.status] || x.status), x.status === "active" ? "ok" : x.status === "left" ? "mute" : "warn")}</td><td class="n">${x.deposit_cents === null ? "" : money(x.deposit_cents)}</td><td class="n">${x.split_weight ?? ""}</td><td>${signIn(x)}</td></tr>`).join("");
  const cols = [["members.col_name"], ["members.col_type"], ["members.col_dues", "n"], ["members.col_pays_by"], ["members.col_status"], ["members.col_deposit", "n"], ["members.col_split", "n"], ["members.col_sign_in"]];
  const body = `${err}${backToMore()}<h1>${t("members.title")}</h1><p class="muted">${t("members.lead")}</p>
${table(`<thead><tr>${cols.map(([k, c]) => `<th${c ? ` class="${c}"` : ""}>${t(k)}</th>`).join("")}</tr></thead><tbody>${tr || `<tr><td colspan="8" class="muted">${t("members.empty", { link: raw(`<a href="/import">${t("nav.import")}</a>`) })}</td></tr>`}</tbody>`)}
<details><summary>${t("members.add")}</summary><div class="card">${memberFields(null)}<p class="muted">${t("members.add_help")}</p></div></details>`;
  return wide(plain("members.title"), body, user);
}

function memberFields(x) {
  const v = (k) => esc(x ? x[k] ?? "" : "");
  const F = (key) => t(`member_form.${key}`);
  if (!x) return `<form method="post" action="/members/new"><label>${F("name")}<input type="text" name="name" required></label><div class="row2"><label>${F("type")}${sel("type", Object.keys(TYPE_LABEL), TYPE_LABEL, "full")}</label><label>${F("dues")}<input type="text" inputmode="decimal" name="dues" required></label></div><button class="btn small primary" type="submit">${F("add")}</button></form>`;
  return `<form method="post" action="/members/${x.id}">
<div class="row2"><label>${F("name")}<input type="text" name="name" value="${v("name")}" required></label><label>${F("short")}<input type="text" name="short" value="${v("short")}"></label></div>
<label>${F("email")}<input type="email" name="email" value="${v("email")}"></label>
<div class="row2"><label>${F("emails_extra")}<textarea name="emails_extra">${v("emails_extra")}</textarea></label><label>${F("aliases")}<textarea name="aliases">${v("aliases")}</textarea></label></div>
<div class="row2"><label>${F("type")}${sel("type", Object.keys(TYPE_LABEL), TYPE_LABEL, x.type)}</label><label>${F("dues")}<input type="text" inputmode="decimal" name="dues" value="${dollars(x.dues_cents)}" required></label></div>
<div class="row2"><label>${F("pays_by")}${sel("pays_by", Object.keys(PAYS_LABEL), PAYS_LABEL, x.pays_by)}</label><label>${F("status")}${sel("status", Object.keys(STATUS_LABEL), STATUS_LABEL, x.status)}</label></div>
<div class="row2"><label>${F("deposit")}<input type="text" inputmode="decimal" name="deposit" value="${dollars(x.deposit_cents)}"></label><label>${F("split_weight")}<input type="text" inputmode="decimal" name="split_weight" value="${v("split_weight")}"></label></div>
<div class="row2"><label>${F("sort")}<input type="number" name="sort" value="${v("sort")}"></label><span></span></div>
<label>${F("notes")}<textarea name="notes">${v("notes")}</textarea></label>
<button class="btn small primary" type="submit">${F("save")}</button></form>`;
}

async function memberCreate(request, env, user) {
  const f = await form(request);
  const name = String(f.name || "").slice(0, 120);
  const dues = toCents(f.dues);
  const type = Object.keys(TYPE_LABEL).includes(f.type) ? f.type : "full";
  if (!name || dues === null || dues < 0) return redirect("/members?e=name");
  const exists = await env.DB.prepare("SELECT id FROM members WHERE lower(name) = lower(?)").bind(name).first();
  if (exists) return redirect("/members?e=name");
  const r = await env.DB.prepare("INSERT INTO members (name, type, dues_cents) VALUES (?,?,?) RETURNING id").bind(name, type, dues).first();
  await audit(env, user.email, "member_add", `member:${r.id}`, { name, type, dues_cents: dues });
  return redirect(`/members/${r.id}`);
}

async function memberPage(env, user, id, url, errors = []) {
  const x = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(id).first();
  if (!x) return notFound(user);
  const exp = (await env.DB.prepare("SELECT * FROM expected WHERE member_id = ? ORDER BY period DESC").bind(id).all()).results;
  const paid = new Map((await env.DB.prepare("SELECT period, SUM(cents) AS c FROM ledger WHERE member_id = ? AND kind IN ('dues','dues_offset') GROUP BY period").bind(id).all()).results.map((r) => [r.period, r.c]));
  const periods = [...new Set([...exp.map((e) => e.period), ...paid.keys()])].sort().reverse();
  const expMap = new Map(exp.map((e) => [e.period, e]));
  const saved = url.searchParams.get("ok") ? `<div class="banner">${t("member.saved")}</div>` : "";
  const errs = errors.length || url.searchParams.get("e") ? `<div class="banner danger">${errors.length ? errors.map(esc).join("<br>") : t("member.not_saved")}</div>` : "";
  const now = new Date().toISOString().slice(0, 7);
  const facts = [esc(TYPE_LABEL[x.type] || x.type), t("member.per_month", { amount: money(x.dues_cents) }), esc(PAYS_LABEL[x.pays_by] || x.pays_by), badge(esc(STATUS_LABEL[x.status] || x.status), x.status === "active" ? "ok" : "warn"), `<a href="/ledger?member=${x.id}">${t("member.ledger_link")}</a>`].join(" · ");
  const owes = periods.map((p) => { const e = expMap.get(p); const r = paid.get(p) || 0; return `<tr><td><a href="/dues?m=${p}">${esc(periodLabel(p))}</a></td><td class="n">${e ? money(e.cents) : ""}</td><td class="n">${r ? money(r) : ""} ${e && e.cents > 0 ? (r >= e.cents ? badge(t("member.paid"), "ok") : r > 0 ? badge(t("member.partial"), "warn") : "") : ""}</td><td class="muted">${esc(e ? e.note || "" : "")}</td></tr>`; }).join("");
  const body = `${saved}${errs}<p class="back"><a href="/members">${t("common.back_to", { page: plain("more.members") })}</a></p><h1>${esc(x.name)}</h1><p class="muted">${facts}</p>
<h2>${t("member.owes_heading")}</h2>
${table(`<thead><tr><th>${t("member.col_month")}</th><th class="n">${t("member.col_expected")}</th><th class="n">${t("member.col_received")}</th><th>${t("member.col_note")}</th></tr></thead><tbody>${owes || `<tr><td colspan="4" class="muted">${t("member.empty")}</td></tr>`}</tbody>`)}
<div class="row2"><form method="post" action="/members/${x.id}/expected" class="card"><b>${t("member.set_heading")}</b><label>${t("member.month")}<input type="month" name="period" value="${now}" required></label><label>${t("member.amount")}<input type="text" inputmode="decimal" name="amount" value="${dollars(x.dues_cents)}"></label><label>${t("member.note")}<input type="text" name="note"></label><button class="btn small dark" type="submit">${t("member.set")}</button></form>
<form method="post" action="/members/${x.id}/fill" class="card"><b>${t("member.fill_heading", { amount: money(x.dues_cents) })}</b><label>${t("member.from")}<input type="month" name="from" value="${now}" required></label><label>${t("member.to")}<input type="month" name="to" value="${addMonths(now, 2)}" required></label><label><input type="checkbox" name="overwrite" value="1"> ${t("member.overwrite")}</label><button class="btn small dark" type="submit">${t("member.fill")}</button></form></div>
<h2>${t("member.details")}</h2><div class="card">${memberFields(x)}</div>`;
  return wide(x.name, body, user, { status: errors.length ? 400 : 200 });
}

async function memberSave(request, env, user, id) {
  const x = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(id).first();
  if (!x) return notFound(user);
  const f = await form(request);
  const errors = [];
  const name = String(f.name || "").slice(0, 120);
  if (!name) errors.push(plain("member.errors.name_required"));
  else if (await env.DB.prepare("SELECT id FROM members WHERE lower(name) = lower(?) AND id != ?").bind(name, id).first()) errors.push(plain("member.errors.name_taken"));
  const email = String(f.email || "").toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push(plain("member.errors.email"));
  const dues = toCents(f.dues);
  if (dues === null || dues < 0) errors.push(plain("member.errors.dues"));
  const deposit = f.deposit ? toCents(f.deposit) : null;
  if (f.deposit && (deposit === null || deposit < 0)) errors.push(plain("member.errors.deposit"));
  const weight = f.split_weight ? Number(f.split_weight) : null;
  if (f.split_weight && !(Number.isFinite(weight) && weight >= 0)) errors.push(plain("member.errors.split_weight"));
  const pick = (k, list, cur) => (list.includes(f[k]) ? f[k] : cur);
  if (errors.length) return memberPage(env, user, id, new URL(request.url), errors);
  const lines = (s) => String(s || "").split(/\r?\n/).map((t) => t.trim()).filter(Boolean).join("\n") || null;
  await env.DB.prepare("UPDATE members SET name=?, short=?, email=?, emails_extra=?, aliases=?, type=?, dues_cents=?, pays_by=?, status=?, deposit_cents=?, split_weight=?, notes=?, sort=?, updated_at=? WHERE id=?")
    .bind(name, f.short || null, email || null, (lines(f.emails_extra) || "").toLowerCase() || null, lines(f.aliases), pick("type", Object.keys(TYPE_LABEL), x.type), dues,
      pick("pays_by", Object.keys(PAYS_LABEL), x.pays_by), pick("status", Object.keys(STATUS_LABEL), x.status), deposit, weight, f.notes ? f.notes.slice(0, 2000) : null,
      Number.isInteger(Number(f.sort)) ? Number(f.sort) : x.sort, nowIso(), id).run();
  const y = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(id).first();
  const diff = changes(x, y, ["name", "short", "email", "emails_extra", "aliases", "type", "dues_cents", "pays_by", "status", "deposit_cents", "split_weight", "notes", "sort"]);
  if (Object.keys(diff).length) await audit(env, user.email, "member_edit", `member:${id}`, diff);
  return redirect(`/members/${id}?ok=1`);
}

async function expectedSet(request, env, user, id) {
  const f = await form(request);
  if (!(await env.DB.prepare("SELECT id FROM members WHERE id = ?").bind(id).first())) return notFound(user);
  if (!validPeriod(f.period)) return redirect(`/members/${id}?e=1`);
  const was = await env.DB.prepare("SELECT cents, note FROM expected WHERE member_id = ? AND period = ?").bind(id, f.period).first();
  if (!f.amount) {
    await env.DB.prepare("DELETE FROM expected WHERE member_id = ? AND period = ?").bind(id, f.period).run();
  } else {
    const c = toCents(f.amount);
    if (c === null || c < 0) return redirect(`/members/${id}?e=1`);
    await env.DB.prepare("INSERT INTO expected (member_id, period, cents, note) VALUES (?,?,?,?) ON CONFLICT(member_id, period) DO UPDATE SET cents = excluded.cents, note = excluded.note")
      .bind(id, f.period, c, f.note ? f.note.slice(0, 300) : null).run();
  }
  await audit(env, user.email, "expected_set", `member:${id}`, { period: f.period, cents: [was ? was.cents : null, f.amount ? toCents(f.amount) : null], note: f.note || undefined });
  await recomputeFor(env, [], [f.period]);
  return redirect(`/members/${id}?ok=1`);
}

async function expectedFill(request, env, user, id) {
  const f = await form(request);
  const x = await env.DB.prepare("SELECT dues_cents FROM members WHERE id = ?").bind(id).first();
  if (!x) return notFound(user);
  if (!validPeriod(f.from) || !validPeriod(f.to) || f.from > f.to) return redirect(`/members/${id}?e=1`);
  const periods = [];
  for (let p = f.from; p <= f.to && periods.length < 36; p = addMonths(p, 1)) periods.push(p);
  const sql = f.overwrite === "1"
    ? "INSERT INTO expected (member_id, period, cents) VALUES (?,?,?) ON CONFLICT(member_id, period) DO UPDATE SET cents = excluded.cents"
    : "INSERT OR IGNORE INTO expected (member_id, period, cents) VALUES (?,?,?)";
  await env.DB.batch(periods.map((p) => env.DB.prepare(sql).bind(id, p, x.dues_cents)));
  await audit(env, user.email, "expected_fill", `member:${id}`, { from: f.from, to: f.to, cents: x.dues_cents, overwrite: f.overwrite === "1" });
  await recomputeFor(env, [], periods);
  return redirect(`/members/${id}?ok=1`);
}

// ---------- import ----------
export function summaryLine(s) {
  if (!s || typeof s !== "object") return "";
  const parts = [];
  const S = (key, vars) => plain(`import.summary.${key}`, vars);
  if (s.members && (s.members.inserted || s.members.updated)) parts.push(S("members", { inserted: s.members.inserted, updated: s.members.updated }));
  if (s.expected && s.expected.upserted) parts.push(S("expected", { count: s.expected.upserted }));
  if (s.ledger && (s.ledger.inserted || s.ledger.updated || s.ledger.skipped || s.ledger.deleted)) parts.push(S(s.ledger.deleted ? "ledger_deleted" : "ledger", { inserted: s.ledger.inserted, updated: s.ledger.updated, skipped: s.ledger.skipped, deleted: s.ledger.deleted || 0 }));
  if (s.sheet && (s.sheet.inserted || s.sheet.deleted)) parts.push(S("sheet", { inserted: s.sheet.inserted, deleted: s.sheet.deleted }));
  if (s.recomputed && s.recomputed.length) parts.push(S("recomputed", { months: s.recomputed.join(", ") }));
  const e = (s.errors || []).length;
  return [parts.join(" · ") || S("nothing"), e ? S("problems", { count: e }) : ""].filter(Boolean).join(" · ");
}

function summaryCard(s) {
  const errs = s.errors || [];
  const kinds = s.sheet && s.sheet.kinds ? Object.entries(s.sheet.kinds).map(([k, n]) => `${k} ${n}`).join(", ") : "";
  return `<div class="card${errs.length ? " danger" : ""}"><h3>${t(errs.length ? "import.applied_problems" : "import.applied")}</h3><p>${esc(summaryLine(s))}</p>${kinds ? `<p class="meta">${t("import.by_kind", { kinds })}</p>` : ""}
${errs.length ? `<details open><summary>${t("import.not_applied", { count: errs.length })}</summary><ul>${errs.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></details>` : ""}</div>`;
}

async function importPage(env, user, url, result = null) {
  const staged = (await env.DB.prepare("SELECT id, created_at, processed_at, result, length(payload) AS bytes FROM staged_imports ORDER BY id DESC LIMIT 20").all()).results;
  const hist = (await env.DB.prepare("SELECT id, source, created_at, summary FROM imports ORDER BY id DESC LIMIT 30").all()).results;
  const parse = (x) => { try { return JSON.parse(x); } catch { return null; } };
  const pending = staged.filter((s) => !s.processed_at).length;
  const when = (x) => esc((x || "").slice(0, 16).replace("T", " "));
  const body = `${backToMore()}<h1>${t("import.title")}</h1>${result ? summaryCard(result) : ""}
<p class="muted">${t("import.help")}</p>
<form method="post" action="/import"><label for="payload">${t("import.label")}</label><textarea id="payload" name="payload" style="min-height:14rem;font-family:monospace;font-size:.85rem" required></textarea><button class="btn small primary" type="submit">${t("import.apply")}</button></form>
<h2>${t("import.staged")}</h2><p class="muted">${t("import.staged_help")} ${t("import.waiting_count", { count: pending })}</p>
<form method="post" action="/import/process"><button class="btn small dark" type="submit">${t("import.process")}</button></form>
${table(`<thead><tr><th>#</th><th>${t("import.col_staged")}</th><th>${t("import.col_processed")}</th><th>${t("import.col_result")}</th></tr></thead><tbody>${staged.map((s) => `<tr><td>${s.id}</td><td>${when(s.created_at)}</td><td>${s.processed_at ? when(s.processed_at) : badge(t("import.waiting"), "warn")}</td><td>${s.result ? esc(summaryLine(parse(s.result))) : ""}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">${t("import.staged_empty")}</td></tr>`}</tbody>`)}
<h2>${t("import.history")}</h2>${table(`<thead><tr><th>#</th><th>${t("import.col_when")}</th><th>${t("import.col_source")}</th><th>${t("import.col_result")}</th></tr></thead><tbody>${hist.map((h) => `<tr><td>${h.id}</td><td>${when(h.created_at)}</td><td>${esc(h.source || "")}</td><td>${esc(summaryLine(parse(h.summary)))}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">${t("import.history_empty")}</td></tr>`}</tbody>`)}`;
  return wide(plain("import.title"), body, user);
}

async function importPost(request, env, user) {
  const f = await form(request);
  const text = String(f.payload || "");
  let result;
  if (new TextEncoder().encode(text).length > 1024 * 1024) result = { errors: [plain("import.errors.too_big")] };
  else {
    let payload;
    try { payload = JSON.parse(text); } catch { payload = undefined; }
    result = payload === undefined ? { errors: [plain("import.errors.not_json")] } : await applyImport(env, payload, "paste");
    if (payload !== undefined) await audit(env, user.email, "import", null, { summary: summaryLine(result) });
  }
  return importPage(env, user, new URL(request.url), result);
}

async function importProcess(env) {
  await processStaged(env, 25);
  return redirect("/import");
}

// ---------- admin ----------
async function adminPage(env, user, url) {
  const admins = (await env.DB.prepare("SELECT email FROM admin_emails ORDER BY email").all()).results;
  const s = new Map((await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('sheet_synced_at','last_cron_at')").all()).results.map((r) => [r.key, r.value]));
  const counts = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM members) AS members, (SELECT COUNT(*) FROM ledger) AS ledger, (SELECT COUNT(*) FROM sheet_rows) AS sheet, (SELECT COUNT(*) FROM sessions WHERE expires_at > ?) AS sessions").bind(Date.now()).first();
  const msgKey = { added: "admin.added", removed: "admin.removed", self: "admin.self", bad: "admin.bad_email", backup: "records.backup_done" }[url.searchParams.get("m")];
  let fails = [];
  try { fails = (await env.DB.prepare("SELECT at, to_addr, subject, code FROM mail_failures ORDER BY id DESC LIMIT 20").all()).results; } catch { fails = []; }
  const failHtml = `<h2>${t("admin.mail_heading")}</h2>${fails.length ? `<p class="muted">${t("admin.mail_help")}</p>${table(`<tr><th>${t("admin.col_when")}</th><th>${t("admin.col_to")}</th><th>${t("admin.col_what")}</th><th>${t("admin.col_reason")}</th></tr>${fails.map((f) => `<tr><td>${esc(nyTime(f.at))}</td><td>${esc(f.to_addr)}</td><td>${esc(f.subject)}</td><td><code>${esc(f.code)}</code></td></tr>`).join("")}`)}` : `<p class="muted">${t("admin.mail_none")}</p>`}`;
  const confirmRemove = esc(JSON.stringify(plain("admin.remove_confirm")));
  const row = (key, val) => `<tr><th>${t(key)}</th><td>${val}</td></tr>`;
  const body = `${msgKey ? `<div class="banner">${t(msgKey)}</div>` : ""}${backToMore()}<h1>${t("admin.title")}</h1><p class="muted">${t("admin.lead")}</p>
<h2>${t("admin.admins")}</h2><p class="muted">${t("admin.admins_help")}</p>
${table(admins.map((a) => `<tr><td>${esc(a.email)}</td><td>${a.email === user.email ? badge(t("admin.you"), "info") : `<form method="post" action="/admin/remove" onsubmit="return confirm(${confirmRemove})"><input type="hidden" name="email" value="${esc(a.email)}"><button class="btn small" type="submit">${t("admin.remove")}</button></form>`}</td></tr>`).join(""))}
<form method="post" action="/admin/add" class="inline"><label>${t("admin.add_label")}<br><input type="email" name="email" required></label><button class="btn small dark" type="submit">${t("admin.add")}</button></form>
<h2>${t("admin.status")}</h2>${table(`${row("admin.sheet_taken", esc(s.get("sheet_synced_at") ? nyTime(s.get("sheet_synced_at")) : plain("admin.never")))}${row("admin.last_run", esc(s.get("last_cron_at") ? nyTime(s.get("last_cron_at")) : plain("admin.never")))}
${row("admin.counts", t("admin.counts_value", { members: counts.members, ledger: counts.ledger, sheet: counts.sheet }))}${row("admin.sessions", String(counts.sessions))}`)}
${failHtml}
${await recordsSection(env)}`;
  return wide(plain("admin.title"), body, user);
}

async function adminAdd(request, env, user) {
  const f = await form(request);
  const email = String(f.email || "").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return redirect("/admin?m=bad");
  const r = await env.DB.prepare("INSERT OR IGNORE INTO admin_emails (email) VALUES (?)").bind(email).run();
  if (r.meta && r.meta.changes) await audit(env, user.email, "admin_add", email, null);
  return redirect("/admin?m=added");
}

async function adminRemove(request, env, user) {
  const f = await form(request);
  const email = String(f.email || "").toLowerCase();
  if (email === user.email) return redirect("/admin?m=self");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_emails WHERE email = ?").bind(email),
    env.DB.prepare("DELETE FROM sessions WHERE email = ? AND role = 'admin'").bind(email),
  ]);
  await audit(env, user.email, "admin_remove", email, null);
  return redirect("/admin?m=removed");
}

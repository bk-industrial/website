// BKIA Finances: private dashboard that shadows the board's shared sheet with its own ledger, runs the expense
// workflow and computes the monthly member invoice. Cloudflare Worker + D1 + KV (receipts) + send_email (sign-in).
// Served at https://shop.bkindustrial.art/finances (the old finances.bkindustrial.art forwards there). Everything except sign-in, /healthz and /robots.txt needs a session.
// Privacy: never log names, emails, amounts or payloads — only counts and error class names.
import {
  BASE, PREFIX, OLD_HOST, SESSION_COOKIE, esc, money, toCents, nowIso, addMonths, periodLabel, validPeriod, sha256hex, randomToken, redirect,
  sameOrigin, form, currentUser, memberByEmail, sendMail, layout,
} from "./lib.js";
import { applyImport, processStaged, recomputeFor, validateLedgerRow, KINDS, ACCOUNTS, SOURCES, CONFIDENCE, LINES } from "./import.js";
import { handleExpenseEmail, expensesRoute } from "./expenses.js";
import { invoicesRoute, recomputeInvoices } from "./invoices.js";
import {
  overviewPage, duesPage, landlordPage, depositsPage, comparePage, fundPage, badge, personalBadge, confBadge,
  KIND_LABEL, ACCOUNT_LABEL, PAYS_LABEL, TYPE_LABEL, STATUS_LABEL, IN_KINDS, OUT_KINDS,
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
    if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + "/")) return new Response("Not found", { status: 404 });
    const inner = new URL(url);
    inner.pathname = url.pathname.slice(PREFIX.length) || "/";
    const req = new Request(inner.toString(), request);
    let res;
    try {
      res = await route(req, env, ctx);
    } catch (e) {
      console.log("error", errName(e));
      res = layout("Something went wrong", `<h1>Something went wrong</h1><p>Please try again in a minute.</p><p><a href="/">Back</a></p>`, null, { status: 500 });
    }
    return mount(res);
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
    if (staged) console.log("staged imports processed", staged);
  },

  // Mail to expenses@bkindustrial.art (Email Routing → this worker).
  async email(message, env, ctx) {
    return handleExpenseEmail(message, env, ctx);
  },
};

// Put /finances in front of our own links, form targets and redirects. Pages are built here, so every
// in-app link is a double-quoted attribute that starts with a single "/".
export async function mount(res) {
  const h = new Headers(res.headers);
  const loc = h.get("location");
  if (loc && loc.startsWith("/") && !loc.startsWith("//")) h.set("location", PREFIX + loc);
  if (!(h.get("content-type") || "").includes("text/html")) return new Response(res.body, { status: res.status, headers: h });
  const html = (await res.text()).replace(/(\s(?:href|action|src|formaction)=")\/(?!\/)/g, `$1${PREFIX}/`);
  h.delete("content-length");
  return new Response(html, { status: res.status, headers: h });
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  if (method === "POST" && !sameOrigin(request)) return new Response("Forbidden", { status: 403 });

  // ---- public
  if (path === "/healthz") return new Response("ok", { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });
  if (path === "/login" && method === "POST") return loginPost(request, env, ctx);
  if (path === "/verify" && method === "GET") return verifyForm(url);
  if (path === "/verify" && method === "POST") return verifyPost(request, env);
  if (path === "/logout" && method === "POST") return logout(request, env);

  const user = await currentUser(request, env);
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
  let m;
  if (method === "GET") {
    if (path === "/") return overviewPage(env, user, url);
    if (path === "/dues") return duesPage(env, user, url);
    if (path === "/landlord") return landlordPage(env, user, url);
    if (path === "/deposits") return depositsPage(env, user, url);
    if (path === "/fund") return fundPage(env, user, url);
    if (path === "/compare") return comparePage(env, user, url);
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
    if (path === "/import") return importPost(request, env, user);
    if (path === "/import/process") return importProcess(env);
    if (path === "/admin/add") return adminAdd(request, env, user);
    if (path === "/admin/remove") return adminRemove(request, env, user);
  }
  return notFound(user);
}

const notFound = (user) => layout("Not found", `<h1>Not found</h1><p>That page isn't here. <a href="${user && user.role !== "admin" ? "/me" : "/"}">Go back</a>.</p>`, user, { status: 404 });
const wide = (title, body, user, opts = {}) => layout(title, body, user, { wide: true, ...opts });
const sel = (name, values, labels, current, blank = "") =>
  `<select name="${name}">${blank !== null && blank !== undefined && blank !== false ? `<option value="">${esc(blank)}</option>` : ""}${values.map((v) => `<option value="${esc(v)}"${String(current ?? "") === String(v) ? " selected" : ""}>${esc(labels ? labels[v] || v : v)}</option>`).join("")}</select>`;
const dollars = (c) => (c === null || c === undefined ? "" : (c / 100).toFixed(2));

// ---------- sign-in ----------
function loginPage(url, status = 200) {
  const err = url.searchParams.get("e") ? `<div class="banner danger">That sign-in link expired or was already used. Ask for a new one.</div>` : "";
  return layout("Sign in", `${err}<h1>Sign in</h1><p>BKIA Finances is private. Enter your email and we'll send you a sign-in link if you're a member or an admin.</p>
<form method="post" action="/login"><label for="email">Email</label><input type="email" id="email" name="email" required autocomplete="email"><button class="btn primary" type="submit">Email me a link</button></form>`, null, { status });
}

async function loginPost(request, env, ctx) {
  const f = await form(request);
  const email = String(f.email || "").trim().toLowerCase();
  const msg = layout("Check your email", `<h1>Check your email</h1><p>If that address belongs to a BKIA member or admin, a sign-in link is on its way. It works for 20 minutes.</p><p><a href="/login">Back</a></p>`, null);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return msg;
  const admin = await env.DB.prepare("SELECT email FROM admin_emails WHERE email = ?").bind(email).first();
  if (!admin && !(await memberByEmail(env, email))) return msg;
  // tokens created in the last 15 minutes still have more than 5 minutes left
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ? AND expires_at > ?").bind(email, Date.now() + TOKEN_MS - 15 * 60 * 1000).first();
  if (recent.n >= 3) return msg;
  const token = randomToken();
  await env.DB.prepare("INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?,?,?)").bind(await sha256hex(token), email, Date.now() + TOKEN_MS).run();
  ctx.waitUntil(sendMail(env, email, "Sign in to BKIA Finances", `Open this link to sign in to BKIA Finances. It works for 20 minutes.\n\n${BASE}/verify?t=${token}\n\nIf you didn't ask for this, ignore this email.`));
  return msg;
}

function verifyForm(url) {
  const t = url.searchParams.get("t") || "";
  return layout("Sign in", `<h1>Sign in to BKIA Finances</h1><form method="post" action="/verify"><input type="hidden" name="t" value="${esc(t)}"><button class="btn primary" type="submit">Sign in</button></form>`, null);
}

async function verifyPost(request, env) {
  const f = await form(request);
  const t = String(f.t || "");
  if (!/^[a-f0-9]{64}$/.test(t)) return redirect("/login?e=1");
  const row = await env.DB.prepare("DELETE FROM login_tokens WHERE token_hash = ? AND expires_at > ? RETURNING email").bind(await sha256hex(t), Date.now()).first();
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
  return redirect(role === "admin" ? "/" : "/me", { "set-cookie": `${SESSION_COOKIE}=${session}; Path=${PREFIX}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax` });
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
<label>Month<br><input type="month" name="m" value="${esc(validPeriod(m) ? m : "")}"></label>
<label>Kind<br>${sel("kind", KINDS, KIND_LABEL, kind, "All kinds")}</label>
<label>Member<br><select name="member"><option value="">Everyone</option><option value="none"${member === "none" ? " selected" : ""}>Not matched to a member</option>${members.map((x) => `<option value="${x.id}"${String(x.id) === member ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>
<button class="btn small dark" type="submit">Filter</button> <a class="btn small" href="/ledger">Clear</a> <a class="btn small primary" href="/ledger/new">Add entry</a></form>`;
  const tr = rows.map((r) => {
    const s = signed(r);
    return `<tr><td>${esc(r.txn_date)}</td><td>${esc(r.period)}</td><td>${esc(KIND_LABEL[r.kind] || r.kind)}${r.line ? ` <span class="muted">· ${esc(r.line)}${r.suite ? " " + esc(r.suite) : ""}</span>` : ""}</td>
<td>${r.member_name ? `<a href="/members/${r.member_id}">${esc(r.member_name)}</a>` : `<span class="muted">${esc(r.counterparty || "—")}</span>`}</td>
<td class="n">${s === null ? `<span class="muted">${money(r.cents)}</span>` : money(s)}</td><td>${esc(ACCOUNT_LABEL[r.account] || r.account)}${r.personal ? " " + personalBadge() : ""}${confBadge(r.confidence)}</td>
<td class="muted">${esc(r.source)}${r.note ? ` · ${esc(r.note.slice(0, 80))}` : ""}</td><td><a href="/ledger/${r.id}">${r.expense_id ? "View" : "Edit"}</a></td></tr>`;
  }).join("");
  const saved = /^\d+$/.test(url.searchParams.get("saved") || "") ? `<div class="banner">Saved entry #${esc(url.searchParams.get("saved"))}.</div>` : "";
  const body = `${saved}<h1>Ledger</h1><p class="muted">Every entry the dashboard knows about, newest first. Money in shows positive, money out negative; landlord bills and member expense credits are shown grey (they are not money moving).</p>${filters}
<div class="tiles"><div class="tile"><small>Money in · business</small><b>${money(inBiz)}</b></div><div class="tile"><small>Money out · business</small><b>${money(outBiz)}</b></div><div class="tile info"><small>Gabe's personal · in / out</small><b>${money(inPer)} / ${money(outPer)}</b><small>reconciled separately</small></div></div>
<div class="scroll"><table class="t"><thead><tr><th>Date</th><th>For</th><th>What</th><th>Who</th><th class="n">Amount</th><th>Account</th><th>Source · note</th><th></th></tr></thead><tbody>${tr || `<tr><td colspan="8" class="muted">No entries match.</td></tr>`}</tbody></table></div>
${more ? `<p class="muted">Showing the newest 500. Narrow the filters to see more.</p>` : ""}`;
  return wide("Ledger", body, user);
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
    return wide("Ledger entry", `<h1>Ledger entry #${row.id}</h1><div class="banner">This entry comes from expense #${row.expense_id}. Change or reject it on the <a href="/expenses">Expenses</a> page so the two stay in step.</div>
<table class="t"><tr><th>Date</th><td>${esc(row.txn_date)}</td></tr><tr><th>Credits month</th><td>${esc(row.period)}</td></tr><tr><th>Member</th><td>${esc((members.find((x) => x.id === row.member_id) || {}).name || "—")}</td></tr><tr><th>Amount</th><td>${money(row.cents)}</td></tr><tr><th>Note</th><td>${esc(row.note || "")}</td></tr></table><p><a href="/ledger">Back to the ledger</a></p>`, user);
  }
  const inp = (name, label, type = "text", extra = "") => `<label>${label}<input type="${type}" name="${name}" value="${esc(v[name] ?? "")}"${extra}></label>`;
  const errs = errors.length ? `<div class="banner danger"><b>Not saved.</b><br>${errors.map(esc).join("<br>")}</div>` : "";
  const body = `<h1>${row ? `Ledger entry #${row.id}` : "Add a ledger entry"}</h1>${errs}
<form method="post" action="${row ? `/ledger/${row.id}` : "/ledger/new"}">
<div class="row2">${inp("date", "Date", "date", " required")}${inp("period", "For month (YYYY-MM; blank = month of the date)", "month")}</div>
<div class="row2"><label>Kind${sel("kind", KINDS, KIND_LABEL, v.kind, null)}</label><label>Amount ($, always positive)<input type="text" inputmode="decimal" name="amount" value="${esc(v.amount ?? "")}" required></label></div>
<div class="row2"><label>Member<select name="member"><option value="">— none —</option>${members.map((x) => `<option value="${x.id}"${String(x.id) === String(v.member ?? "") ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>${inp("counterparty", "Counterparty (name on the alert or bill)")}</div>
<div class="row2"><label>Account${sel("account", ACCOUNTS, ACCOUNT_LABEL, v.account, null)}</label><label>Source${sel("source", SOURCES, null, v.source, null)}</label></div>
<div class="row2"><label>Confidence${sel("confidence", CONFIDENCE, null, v.confidence, null)}</label><label><input type="checkbox" name="personal" value="1"${v.personal && v.personal !== "0" ? " checked" : ""}> Landed in / paid from Gabe's personal account</label></div>
<details${v.suite || v.invoice_no || v.line ? " open" : ""}><summary>Landlord bill details</summary><div class="row2">${inp("suite", "Suite")}${inp("invoice_no", "Invoice no.")}</div><label>Line${sel("line", LINES, null, v.line, "—")}</label></details>
${inp("ref", "Source ref (unique; used to skip duplicates on re-import)")}
<label>Note<textarea name="note">${esc(v.note ?? "")}</textarea></label>
<button class="btn small primary" type="submit">${row ? "Save" : "Add entry"}</button> <a class="btn small" href="/ledger">Cancel</a></form>
${row ? `<h2>Delete</h2><form method="post" action="/ledger/${row.id}/delete" onsubmit="return confirm('Delete this ledger entry? This can\\'t be undone.')"><label><input type="checkbox" name="confirm" value="yes" required> Yes, delete entry #${row.id}</label><button class="btn small danger" type="submit">Delete entry</button></form>` : ""}`;
  return wide(row ? "Ledger entry" : "Add entry", body, user, { status: errors.length ? 400 : 200 });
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
    if (dup) errors.push(`ref: entry #${dup.id} already uses that ref`);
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
  if (row.kind === "landlord_invoice") await recomputeFor(env, [row.period]);
  return redirect(`/ledger?m=${row.period}`);
}

// ---------- members ----------
async function membersList(env, user, url) {
  const members = await membersAll(env);
  const err = url.searchParams.get("e") === "name" ? `<div class="banner danger">A member needs a name that isn't already used.</div>` : "";
  const tr = members.map((x) => `<tr><td><a href="/members/${x.id}">${esc(x.name)}</a>${x.short ? ` <span class="muted">(${esc(x.short)})</span>` : ""}</td><td>${esc(TYPE_LABEL[x.type] || x.type)}</td>${`<td class="n">${money(x.dues_cents)}</td>`}<td>${esc(PAYS_LABEL[x.pays_by] || x.pays_by)}</td><td>${badge(STATUS_LABEL[x.status] || x.status, x.status === "active" ? "ok" : x.status === "left" ? "mute" : "warn")}</td><td class="n">${x.deposit_cents === null ? "—" : money(x.deposit_cents)}</td><td class="n">${x.split_weight ?? "—"}</td><td>${x.status === "left" ? `<span class="muted">left — can't sign in</span>` : x.email ? badge("can sign in", "info") : `<span class="muted">no email</span>`}</td></tr>`).join("");
  const body = `${err}<h1>Members</h1>
<div class="scroll"><table class="t"><thead><tr><th>Name</th><th>Type</th><th class="n">Dues</th><th>Pays by</th><th>Status</th><th class="n">Deposit</th><th class="n">Split</th><th>Sign-in</th></tr></thead><tbody>${tr || `<tr><td colspan="8" class="muted">No members yet. Add one below or load the roster on <a href="/import">Import</a>.</td></tr>`}</tbody></table></div>
<details><summary>Add a member</summary><div class="card">${memberFields(null)}<p class="muted">You can set email, deposit and the rest after adding.</p></div></details>`;
  return wide("Members", body, user);
}

function memberFields(x) {
  const v = (k) => esc(x ? x[k] ?? "" : "");
  if (!x) return `<form method="post" action="/members/new"><label>Name<input type="text" name="name" required></label><div class="row2"><label>Type${sel("type", Object.keys(TYPE_LABEL), TYPE_LABEL, "full", null)}</label><label>Monthly dues ($)<input type="text" inputmode="decimal" name="dues" required></label></div><button class="btn small primary" type="submit">Add member</button></form>`;
  return `<form method="post" action="/members/${x.id}">
<div class="row2"><label>Name<input type="text" name="name" value="${v("name")}" required></label><label>Name in the sheet<input type="text" name="short" value="${v("short")}"></label></div>
<label>Email (for sign-in and forwarded receipts)<input type="email" name="email" value="${v("email")}"></label>
<div class="row2"><label>Other emails they send from (one per line)<textarea name="emails_extra">${v("emails_extra")}</textarea></label><label>Names on payment alerts (one per line)<textarea name="aliases">${v("aliases")}</textarea></label></div>
<div class="row2"><label>Type${sel("type", Object.keys(TYPE_LABEL), TYPE_LABEL, x.type, null)}</label><label>Monthly dues ($)<input type="text" inputmode="decimal" name="dues" value="${dollars(x.dues_cents)}" required></label></div>
<div class="row2"><label>Pays by${sel("pays_by", Object.keys(PAYS_LABEL), PAYS_LABEL, x.pays_by, null)}</label><label>Status${sel("status", Object.keys(STATUS_LABEL), STATUS_LABEL, x.status, null)}</label></div>
<div class="row2"><label>Deposit per roster ($)<input type="text" inputmode="decimal" name="deposit" value="${dollars(x.deposit_cents)}"></label><label>Split weight (member invoice)<input type="text" inputmode="decimal" name="split_weight" value="${v("split_weight")}"></label></div>
<div class="row2"><label>Sort order<input type="number" name="sort" value="${v("sort")}"></label><span></span></div>
<label>Notes<textarea name="notes">${v("notes")}</textarea></label>
<button class="btn small primary" type="submit">Save member</button></form>`;
}

async function memberCreate(request, env) {
  const f = await form(request);
  const name = String(f.name || "").slice(0, 120);
  const dues = toCents(f.dues);
  const type = Object.keys(TYPE_LABEL).includes(f.type) ? f.type : "full";
  if (!name || dues === null || dues < 0) return redirect("/members?e=name");
  const exists = await env.DB.prepare("SELECT id FROM members WHERE lower(name) = lower(?)").bind(name).first();
  if (exists) return redirect("/members?e=name");
  const r = await env.DB.prepare("INSERT INTO members (name, type, dues_cents) VALUES (?,?,?) RETURNING id").bind(name, type, dues).first();
  return redirect(`/members/${r.id}`);
}

async function memberPage(env, user, id, url, errors = []) {
  const x = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(id).first();
  if (!x) return notFound(user);
  const exp = (await env.DB.prepare("SELECT * FROM expected WHERE member_id = ? ORDER BY period DESC").bind(id).all()).results;
  const paid = new Map((await env.DB.prepare("SELECT period, SUM(cents) AS c FROM ledger WHERE member_id = ? AND kind IN ('dues','dues_offset') GROUP BY period").bind(id).all()).results.map((r) => [r.period, r.c]));
  const periods = [...new Set([...exp.map((e) => e.period), ...paid.keys()])].sort().reverse();
  const expMap = new Map(exp.map((e) => [e.period, e]));
  const saved = url.searchParams.get("ok") ? `<div class="banner">Saved.</div>` : "";
  const errs = errors.length || url.searchParams.get("e") ? `<div class="banner danger">${errors.length ? errors.map(esc).join("<br>") : "Not saved: check the month and amount."}</div>` : "";
  const now = new Date().toISOString().slice(0, 7);
  const body = `${saved}${errs}<h1>${esc(x.name)}</h1><p class="muted">${esc(TYPE_LABEL[x.type])} · ${money(x.dues_cents)}/month · ${esc(PAYS_LABEL[x.pays_by])} · ${badge(STATUS_LABEL[x.status], x.status === "active" ? "ok" : "warn")} · <a href="/ledger?member=${x.id}">ledger entries</a></p>
<h2>What they owe each month</h2>
<div class="scroll"><table class="t"><thead><tr><th>Month</th><th class="n">Expected</th><th class="n">Received</th><th>Note</th></tr></thead><tbody>${periods.map((p) => { const e = expMap.get(p); const r = paid.get(p) || 0; return `<tr><td><a href="/dues?m=${p}">${esc(periodLabel(p))}</a></td><td class="n">${e ? money(e.cents) : "—"}</td><td class="n">${r ? money(r) : "—"} ${e && e.cents > 0 ? (r >= e.cents ? badge("paid", "ok") : r > 0 ? badge("partial", "warn") : "") : ""}</td><td class="muted">${esc(e ? e.note || "" : "")}</td></tr>`; }).join("") || `<tr><td colspan="4" class="muted">Nothing set yet.</td></tr>`}</tbody></table></div>
<div class="row2"><form method="post" action="/members/${x.id}/expected" class="card"><b>Set one month</b><label>Month<input type="month" name="period" value="${now}" required></label><label>Amount ($; blank removes the month)<input type="text" inputmode="decimal" name="amount" value="${dollars(x.dues_cents)}"></label><label>Note<input type="text" name="note"></label><button class="btn small dark" type="submit">Set</button></form>
<form method="post" action="/members/${x.id}/fill" class="card"><b>Fill from dues (${money(x.dues_cents)})</b><label>From month<input type="month" name="from" value="${now}" required></label><label>To month<input type="month" name="to" value="${addMonths(now, 2)}" required></label><label><input type="checkbox" name="overwrite" value="1"> Replace months already set</label><button class="btn small dark" type="submit">Fill</button></form></div>
<h2>Details</h2><div class="card">${memberFields(x)}</div>`;
  return wide(x.name, body, user, { status: errors.length ? 400 : 200 });
}

async function memberSave(request, env, user, id) {
  const x = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(id).first();
  if (!x) return notFound(user);
  const f = await form(request);
  const errors = [];
  const name = String(f.name || "").slice(0, 120);
  if (!name) errors.push("Name is required.");
  else if (await env.DB.prepare("SELECT id FROM members WHERE lower(name) = lower(?) AND id != ?").bind(name, id).first()) errors.push("Another member already has that name.");
  const email = String(f.email || "").toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("Email doesn't look right.");
  const dues = toCents(f.dues);
  if (dues === null || dues < 0) errors.push("Dues must be an amount.");
  const deposit = f.deposit ? toCents(f.deposit) : null;
  if (f.deposit && (deposit === null || deposit < 0)) errors.push("Deposit must be an amount.");
  const weight = f.split_weight ? Number(f.split_weight) : null;
  if (f.split_weight && !(Number.isFinite(weight) && weight >= 0)) errors.push("Split weight must be a number.");
  const pick = (k, list, cur) => (list.includes(f[k]) ? f[k] : cur);
  if (errors.length) return memberPage(env, user, id, new URL(request.url), errors);
  const lines = (s) => String(s || "").split(/\r?\n/).map((t) => t.trim()).filter(Boolean).join("\n") || null;
  await env.DB.prepare("UPDATE members SET name=?, short=?, email=?, emails_extra=?, aliases=?, type=?, dues_cents=?, pays_by=?, status=?, deposit_cents=?, split_weight=?, notes=?, sort=?, updated_at=? WHERE id=?")
    .bind(name, f.short || null, email || null, (lines(f.emails_extra) || "").toLowerCase() || null, lines(f.aliases), pick("type", Object.keys(TYPE_LABEL), x.type), dues,
      pick("pays_by", Object.keys(PAYS_LABEL), x.pays_by), pick("status", Object.keys(STATUS_LABEL), x.status), deposit, weight, f.notes ? f.notes.slice(0, 2000) : null,
      Number.isInteger(Number(f.sort)) ? Number(f.sort) : x.sort, nowIso(), id).run();
  return redirect(`/members/${id}?ok=1`);
}

async function expectedSet(request, env, user, id) {
  const f = await form(request);
  if (!(await env.DB.prepare("SELECT id FROM members WHERE id = ?").bind(id).first())) return notFound(user);
  if (!validPeriod(f.period)) return redirect(`/members/${id}?e=1`);
  if (!f.amount) {
    await env.DB.prepare("DELETE FROM expected WHERE member_id = ? AND period = ?").bind(id, f.period).run();
  } else {
    const c = toCents(f.amount);
    if (c === null || c < 0) return redirect(`/members/${id}?e=1`);
    await env.DB.prepare("INSERT INTO expected (member_id, period, cents, note) VALUES (?,?,?,?) ON CONFLICT(member_id, period) DO UPDATE SET cents = excluded.cents, note = excluded.note")
      .bind(id, f.period, c, f.note ? f.note.slice(0, 300) : null).run();
  }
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
  await recomputeFor(env, [], periods);
  return redirect(`/members/${id}?ok=1`);
}

// ---------- import ----------
export function summaryLine(s) {
  if (!s || typeof s !== "object") return "";
  const parts = [];
  if (s.members && (s.members.inserted || s.members.updated)) parts.push(`members +${s.members.inserted} new, ${s.members.updated} updated`);
  if (s.expected && s.expected.upserted) parts.push(`${s.expected.upserted} expected amounts`);
  if (s.ledger && (s.ledger.inserted || s.ledger.updated || s.ledger.skipped || s.ledger.deleted)) parts.push(`ledger +${s.ledger.inserted} new, ${s.ledger.updated} updated, ${s.ledger.skipped} unchanged${s.ledger.deleted ? `, ${s.ledger.deleted} deleted` : ""}`);
  if (s.sheet && (s.sheet.inserted || s.sheet.deleted)) parts.push(`sheet snapshot ${s.sheet.inserted} rows (replaced ${s.sheet.deleted})`);
  if (s.recomputed && s.recomputed.length) parts.push(`member invoice recomputed for ${s.recomputed.join(", ")}`);
  const e = (s.errors || []).length;
  return (parts.join(" · ") || "nothing changed") + (e ? ` · ${e} problem${e === 1 ? "" : "s"}` : "");
}

function summaryCard(s) {
  const errs = s.errors || [];
  const kinds = s.sheet && s.sheet.kinds ? Object.entries(s.sheet.kinds).map(([k, n]) => `${esc(k)} ${n}`).join(", ") : "";
  return `<div class="card${errs.length ? " danger" : ""}"><h3>${errs.length ? "Applied, with problems" : "Applied"}</h3><p>${esc(summaryLine(s))}</p>${kinds ? `<p class="meta">Sheet rows by kind: ${kinds}</p>` : ""}
${errs.length ? `<details open><summary>${errs.length} row${errs.length === 1 ? "" : "s"} not applied</summary><ul>${errs.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></details>` : ""}</div>`;
}

async function importPage(env, user, url, result = null) {
  const staged = (await env.DB.prepare("SELECT id, created_at, processed_at, result, length(payload) AS bytes FROM staged_imports ORDER BY id DESC LIMIT 20").all()).results;
  const hist = (await env.DB.prepare("SELECT id, source, created_at, summary FROM imports ORDER BY id DESC LIMIT 30").all()).results;
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  const pending = staged.filter((s) => !s.processed_at).length;
  const body = `<h1>Import</h1>${result ? summaryCard(result) : ""}
<p class="muted">Paste import JSON (members, expected, ledger, sheet snapshot, delete_refs). It's applied at once; rows with problems are skipped and listed.</p>
<form method="post" action="/import"><label for="payload">Import JSON</label><textarea id="payload" name="payload" style="min-height:14rem;font-family:monospace;font-size:.85rem" required></textarea><button class="btn small primary" type="submit">Apply import</button></form>
<h2>Staged by the monthly routine</h2><p class="muted">Processed every 15 minutes. ${pending ? `${pending} waiting.` : "Nothing waiting."}</p>
<form method="post" action="/import/process"><button class="btn small dark" type="submit">Process staged now</button></form>
<table class="t"><thead><tr><th>#</th><th>Staged</th><th>Processed</th><th>Result</th></tr></thead><tbody>${staged.map((s) => `<tr><td>${s.id}</td><td>${esc((s.created_at || "").slice(0, 16).replace("T", " "))}</td><td>${s.processed_at ? esc(s.processed_at.slice(0, 16).replace("T", " ")) : badge("waiting", "warn")}</td><td>${s.result ? esc(summaryLine(parse(s.result))) : ""}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">None yet.</td></tr>`}</tbody></table>
<h2>History</h2><table class="t"><thead><tr><th>#</th><th>When</th><th>Source</th><th>Result</th></tr></thead><tbody>${hist.map((h) => `<tr><td>${h.id}</td><td>${esc((h.created_at || "").slice(0, 16).replace("T", " "))}</td><td>${esc(h.source || "")}</td><td>${esc(summaryLine(parse(h.summary)))}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">No imports yet.</td></tr>`}</tbody></table>`;
  return wide("Import", body, user);
}

async function importPost(request, env, user) {
  const f = await form(request);
  const text = String(f.payload || "");
  let result;
  if (new TextEncoder().encode(text).length > 1024 * 1024) result = { errors: ["payload: larger than 1 MB; not applied"] };
  else {
    let payload;
    try { payload = JSON.parse(text); } catch { payload = undefined; }
    result = payload === undefined ? { errors: ["payload: not valid JSON; not applied"] } : await applyImport(env, payload, "paste");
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
  const msg = { added: "Admin added.", removed: "Admin removed.", self: "You can't remove yourself.", bad: "That email doesn't look right." }[url.searchParams.get("m")] || "";
  let fails = [];
  try { fails = (await env.DB.prepare("SELECT at, to_addr, subject, code FROM mail_failures ORDER BY id DESC LIMIT 20").all()).results; } catch { fails = []; }
  const failHtml = `<h2>Email that didn't go out</h2>${fails.length ? `<p class="muted">Cloudflare refused these, so the person never got the email. The newest 20 are shown.</p><table class="t"><tr><th>When</th><th>To</th><th>What</th><th>Reason</th></tr>${fails.map((f) => `<tr><td>${esc(f.at.slice(0, 16).replace("T", " "))} UTC</td><td>${esc(f.to_addr)}</td><td>${esc(f.subject)}</td><td><code>${esc(f.code)}</code></td></tr>`).join("")}</table>` : `<p class="muted">None. Every sign-in email so far was accepted.</p>`}`;
  const body = `${msg ? `<div class="banner">${esc(msg)}</div>` : ""}<h1>Admin</h1>
<h2>Admins</h2><p class="muted">Admins see everything. They sign in with an emailed link.</p>
<table class="t">${admins.map((a) => `<tr><td>${esc(a.email)}</td><td>${a.email === user.email ? badge("you", "info") : `<form method="post" action="/admin/remove" onsubmit="return confirm('Remove this admin?')"><input type="hidden" name="email" value="${esc(a.email)}"><button class="btn small" type="submit">Remove</button></form>`}</td></tr>`).join("")}</table>
<form method="post" action="/admin/add" class="inline"><label>Add an admin<br><input type="email" name="email" required></label><button class="btn small dark" type="submit">Add</button></form>
<h2>Status</h2><table class="t"><tr><th>Sheet snapshot taken</th><td>${esc(s.get("sheet_synced_at") || "never")}</td></tr><tr><th>Last scheduled run</th><td>${esc(s.get("last_cron_at") || "never")}</td></tr>
<tr><th>Members · ledger entries · sheet rows</th><td>${counts.members} · ${counts.ledger} · ${counts.sheet}</td></tr><tr><th>Signed-in sessions</th><td>${counts.sessions}</td></tr></table>
${failHtml}
<form method="post" action="/logout"><button class="btn small" type="submit">Sign out</button></form>`;
  return wide("Admin", body, user);
}

async function adminAdd(request, env) {
  const f = await form(request);
  const email = String(f.email || "").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return redirect("/admin?m=bad");
  await env.DB.prepare("INSERT OR IGNORE INTO admin_emails (email) VALUES (?)").bind(email).run();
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
  return redirect("/admin?m=removed");
}

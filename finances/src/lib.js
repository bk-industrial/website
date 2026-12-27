// Shared helpers for BKIA Finances. Both src/index.js and the expenses/invoices modules use these.
// Privacy: never console.log member names, emails, amounts or payloads. Log only counts and error classes.
import { t, plain, attr } from "./text.js";

// The dashboard lives under the shop's address (Gabe, Dec 25 2026: "Maybe we put it under the shop domain").
// A Workers route sends shop.bkindustrial.art/finances* here; the old finances.bkindustrial.art forwards.
export const PREFIX = "/finances";
export const HOST = "shop.bkindustrial.art";
export const OLD_HOST = "finances.bkindustrial.art";
export const BASE = `https://${HOST}${PREFIX}`;
// Sent through Cloudflare Email Sending from the mail. subdomain (onboarded Dec 2026), so it reaches any member,
// not only verified addresses. The root domain is left alone: it also sends through MailerLite.
export const FROM = "finances@mail.bkindustrial.art";
export const SESSION_COOKIE = "bkia_fin_session";

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
// cents -> "$1,234.56" (negative -> "-$12.00")
export function money(cents) {
  if (cents === null || cents === undefined || cents === "") return "";
  const n = Number(cents);
  const s = (Math.abs(n) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (n < 0 ? "-$" : "$") + s;
}
// cents -> "$750" when whole, "$669.01" when not. For sentences people read (the redesign's rule).
export function cash(cents) {
  if (cents === null || cents === undefined || cents === "") return "";
  const n = Number(cents);
  return n % 100 === 0 ? (n < 0 ? "-$" : "$") + (Math.abs(n) / 100).toLocaleString("en-US") : money(n);
}
// "1,234.56" | "$750" | 750 -> cents; null when unreadable
export function toCents(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
export function nowIso() { return new Date().toISOString(); }
export function nyDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
// "Dec 25, 2026, 4:42 PM" in New York time, for when something happened.
export function nyTime(iso) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return String(iso || "");
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}
export function periodOf(dateStr) { return String(dateStr).slice(0, 7); }
export function addMonths(period, n) {
  const [y, m] = period.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
export function periodLabel(period) {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
export function validPeriod(p) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || "")); }
export function validDate(d) { return /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")); }

export async function sha256hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", typeof s === "string" ? new TextEncoder().encode(s) : s);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function randomToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
export function redirect(to, headers = {}) {
  return new Response(null, { status: 303, headers: { location: to, ...headers } });
}
// POSTs must come from our own pages.
export function sameOrigin(request) {
  const own = new URL(request.url).origin;
  const o = request.headers.get("origin");
  if (o) return o === BASE || o === own;
  const r = request.headers.get("referer");
  return !!r && (r.startsWith(BASE + "/") || r.startsWith(own + "/"));
}
// Text fields of a form post (files are left in the FormData; use request.formData() yourself for uploads).
export async function form(request) {
  const f = await request.formData();
  const o = {};
  for (const [k, v] of f.entries()) if (typeof v === "string") o[k] = v.trim();
  return o;
}

// Signed-in user: { email, role: 'admin'|'member', memberId } or null.
export async function currentUser(request, env) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(new RegExp(`${SESSION_COOKIE}=([a-f0-9]{64})`));
  if (!m) return null;
  const s = await env.DB.prepare("SELECT email, role, member_id FROM sessions WHERE token_hash = ? AND expires_at > ?").bind(await sha256hex(m[1]), Date.now()).first();
  if (!s) return null;
  if (s.role === "admin") {
    const a = await env.DB.prepare("SELECT email FROM admin_emails WHERE email = ?").bind(s.email).first();
    if (!a) return null;
  } else {
    const mem = await env.DB.prepare("SELECT id FROM members WHERE id = ? AND status != 'left'").bind(s.member_id).first();
    if (!mem) return null;
  }
  return { email: s.email, role: s.role, memberId: s.member_id ?? null };
}

// Find a member by email (primary or extra), name, short name or payment alias. Case-insensitive.
export async function findMember(env, key) {
  if (!key) return null;
  const k = String(key).trim().toLowerCase();
  if (!k) return null;
  const rows = (await env.DB.prepare("SELECT id, name, short, email, emails_extra, aliases FROM members").all()).results;
  for (const r of rows) {
    const keys = [r.name, r.short, r.email, ...(r.emails_extra || "").split("\n"), ...(r.aliases || "").split("\n")]
      .map((x) => String(x || "").trim().toLowerCase()).filter(Boolean);
    if (keys.includes(k)) return r;
  }
  return null;
}
// Member whose sign-in/receipt email is exactly this address (primary or extra). Null otherwise.
export async function memberByEmail(env, email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return null;
  const rows = (await env.DB.prepare("SELECT id, name, email, emails_extra, status FROM members WHERE status != 'left'").all()).results;
  return rows.find((r) => [r.email, ...(r.emails_extra || "").split("\n")].map((x) => String(x || "").trim().toLowerCase()).includes(e)) || null;
}

// -> true when Cloudflare accepted the mail. A failure is kept in mail_failures so admins see it on /admin;
// the person who asked for the mail is never told (a stranger mustn't learn who is a member).
export async function sendMail(env, to, subject, body) {
  try {
    await env.MAILER.send({ from: { email: FROM, name: plain("app.name") }, to, subject, text: body });
    return true;
  } catch (e) {
    const code = String((e && (e.code || e.name)) || "error").slice(0, 60);
    console.log("send failed", code);
    try {
      await env.DB.prepare("INSERT INTO mail_failures (at, to_addr, subject, code) VALUES (?, ?, ?, ?)").bind(new Date().toISOString(), String(to).slice(0, 200), String(subject).slice(0, 200), code).run();
    } catch { /* table missing: nothing more to do */ }
    return false;
  }
}

export const CSS = `
:root{--paper:#f5f1e7;--paper-deep:#e9e1d1;--ink:#18201e;--muted:#56605a;--signal:#c94732;--signal-dark:#9d321f;--danger:#a3161a;--warn:#b86e00;--ok:#2f6b3a}
*{box-sizing:border-box}
html{background:var(--paper)}
body{margin:0;background:var(--paper);color:var(--ink);font-family:Arial,Helvetica,sans-serif;font-size:18px;line-height:1.45}
.wrap{width:min(100% - 2rem,44rem);margin:0 auto}
header.top{border-bottom:2px solid var(--ink);padding:.9rem 0;margin-bottom:1.4rem}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:.6rem;color:var(--ink);text-decoration:none}
.mark{background:var(--signal);color:var(--paper);font-weight:700;font-size:.75rem;letter-spacing:.08em;padding:.45rem .5rem}
.brand b{display:block;font-size:1.05rem;line-height:1.1}
.brand small{display:block;color:var(--muted);font-size:.78rem}
nav a{color:var(--ink);font-weight:700;font-size:.9rem}
h1{font-size:2rem;line-height:1.1;margin:.2rem 0 .4rem}
h2{font-size:1.2rem;margin:2rem 0 .6rem;text-transform:uppercase;letter-spacing:.04em}
a{color:var(--ink);text-decoration-color:var(--signal);text-underline-offset:3px}
.muted{color:var(--muted)}
.btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:64px;padding:.9rem 1rem;margin:.6rem 0;border:2px solid var(--ink);background:var(--paper);color:var(--ink);font:inherit;font-weight:700;font-size:1.15rem;text-decoration:none;cursor:pointer;text-align:center}
.btn.primary{background:var(--signal);border-color:var(--signal-dark);color:#fff}
.btn.danger{background:var(--danger);border-color:var(--danger);color:#fff}
.btn.dark{background:var(--ink);color:var(--paper)}
.btn.small{min-height:44px;font-size:.95rem;width:auto;display:inline-flex;margin:.2rem .4rem .2rem 0;padding:.4rem .8rem}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
.row2 .btn{margin:.3rem 0}
.banner{padding:1rem 1.1rem;margin:0 0 1rem;border-left:.4rem solid var(--signal);background:var(--paper-deep)}
.banner.danger{border-color:var(--danger);background:#f6dcd8}
.chip{display:inline-block;font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em;padding:.15rem .45rem;margin-left:.4rem;vertical-align:middle;border:1px solid currentColor}
.chip.danger{color:#fff;background:var(--danger);border-color:var(--danger)}
.chip.warn{color:var(--warn)}
.chip.ok{color:var(--ok)}
ul.items{list-style:none;padding:0;margin:0;border-top:1px solid var(--ink)}
ul.items li{border-bottom:1px solid var(--ink)}
ul.items a{display:flex;justify-content:space-between;align-items:center;gap:.6rem;padding:.85rem .2rem;text-decoration:none;min-height:56px}
ul.items .area{color:var(--muted);font-size:.85rem}
input[type=text],input[type=email],input[type=url],input[type=number],textarea,select{width:100%;font:inherit;padding:.7rem;border:2px solid var(--ink);background:#fffdf8;color:var(--ink);border-radius:0}
textarea{min-height:6rem}
label{display:block;font-weight:700;margin:1rem 0 .3rem}
.card{border:2px solid var(--ink);background:#fffdf8;padding:.9rem 1rem;margin:.7rem 0}
.card.danger{border-color:var(--danger)}
.card h3{margin:0 0 .25rem;font-size:1.1rem}
.card .meta{color:var(--muted);font-size:.88rem}
.card pre{white-space:pre-wrap;font-family:inherit;margin:.5rem 0 0}
.card img{max-width:180px;max-height:180px;display:block;margin-top:.5rem;border:1px solid var(--ink)}
.search{margin:.4rem 0 1rem}
ul.buy{list-style:none;padding:0;margin:0 0 1rem;border-top:1px solid var(--ink)}
ul.buy li{display:flex;align-items:center;justify-content:space-between;gap:.6rem;border-bottom:1px solid var(--ink);padding:.7rem .1rem}
ul.buy label{display:flex;gap:.8rem;align-items:flex-start;margin:0;font-weight:400;flex:1}
ul.buy input[type=checkbox]{width:28px;height:28px;flex:none;margin-top:.1rem;accent-color:var(--signal)}
ul.buy .meta{display:block;color:var(--muted);font-size:.85rem;white-space:pre-wrap}
footer.bottom{border-top:2px solid var(--ink);margin-top:3rem;padding:1rem 0 2rem;font-size:.85rem;color:var(--muted)}
table.admin{width:100%;border-collapse:collapse;font-size:.9rem}
table.admin td,table.admin th{border-bottom:1px solid var(--ink);padding:.4rem;text-align:left;vertical-align:top}
details{margin:.6rem 0}
summary{cursor:pointer;font-weight:700;padding:.6rem 0}
.tabs a{margin-right:1rem;font-weight:700}
.tabs a.on{text-decoration:underline;text-decoration-thickness:3px}
.labels{display:grid;grid-template-columns:1fr 1fr;gap:.25in}
.label{border:1.5px dashed var(--ink);padding:.2in;display:flex;gap:.2in;align-items:center;break-inside:avoid;page-break-inside:avoid;background:#fff}
.label .qr{width:1.6in;height:1.6in;flex:none}
.label .qr svg{width:100%;height:100%}
.label b{font-size:1.15rem;display:block;line-height:1.15}
.label .how{font-size:.85rem;margin-top:.3rem}
.label .tag{font-size:.7rem;margin-top:.4rem;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
@media print{header.top,footer.bottom,.noprint{display:none!important}body,html{background:#fff}.wrap{width:100%}.label{border-color:#999}@page{size:letter;margin:.4in}}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:.6rem;margin:1rem 0}
.tile{border:2px solid var(--ink);padding:.7rem;background:#fff}.tile b{display:block;font-size:1.4rem}.tile small{color:var(--muted)}
table.t{width:100%;border-collapse:collapse;font-size:.9rem;margin:.6rem 0}
table.t td,table.t th{border-bottom:1px solid #ccc;padding:.35rem .4rem;text-align:left;vertical-align:top}
table.t td.n,table.t th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
table.t td.d{white-space:nowrap;font-variant-numeric:tabular-nums}
.badge{display:inline-block;padding:.05rem .4rem;border:1px solid var(--ink);font-size:.75rem;white-space:nowrap}
.ok{background:#d9f2d9}.warn{background:#fff1c2}.bad{background:#ffd6d6}.info{background:#e3ecff}.mute{background:#eee}
nav.sub{display:flex;flex-wrap:wrap;gap:0 .9rem;margin:.5rem 0 1rem}
nav.sub a,.monthnav a,p.back a{display:inline-flex;align-items:center;min-height:44px}
nav.sub.main{flex-wrap:nowrap;justify-content:space-between;gap:.4rem;border-bottom:1px solid var(--ink);margin-bottom:1.2rem}
nav.sub.main a{text-decoration:none;padding:0 .1rem;border-bottom:4px solid transparent}
nav.sub a[aria-current=page]{color:var(--signal-dark);border-bottom:4px solid var(--signal);text-decoration:none}
p.lead{font-size:1.15rem;margin:.2rem 0 1rem}
.big{font-size:2.6rem;font-weight:700;line-height:1.1;margin:.4rem 0 .2rem;overflow-wrap:anywhere}
.todo{border-left-width:.5rem}.todo.quiet{border-color:#999;border-left-color:#999;background:transparent}
.todo p{margin:.2rem 0}.todo .btn{margin:.6rem 0 .1rem;min-height:48px;font-size:1rem}
ul.plain{list-style:none;padding:0;margin:.3rem 0}ul.plain li{padding:.15rem 0}
ul.rows{list-style:none;padding:0;margin:.4rem 0 1rem;border-top:1px solid var(--ink)}
ul.rows li{border-bottom:1px solid var(--ink);padding:.6rem .1rem}
ul.rows .line{display:flex;justify-content:space-between;align-items:baseline;gap:.6rem}
ul.rows .line a{display:inline-flex;align-items:center;min-height:44px;font-weight:700}
ul.rows .amt{font-variant-numeric:tabular-nums;white-space:nowrap;font-weight:700}
ul.rows .meta{color:var(--muted);font-size:.88rem}
dl.nums{display:grid;grid-template-columns:1fr auto;gap:.3rem 1rem;margin:.4rem 0 1rem;border-top:1px solid var(--ink);padding-top:.5rem}
dl.nums dt{margin:0}dl.nums dt a,ul.rows .meta a{display:inline-flex;align-items:center;min-height:44px}dl.nums dd{margin:0;text-align:right;font-weight:700;font-variant-numeric:tabular-nums}
dl.nums dd small{display:block;font-weight:400;color:var(--muted)}
textarea.copy{min-height:0;font-size:.95rem;line-height:1.5}
.bar{height:12px;border:1px solid var(--ink);background:var(--paper-deep);margin:.4rem 0}.bar span{display:block;height:100%;background:var(--ok)}
ul.more{list-style:none;padding:0;margin:0;border-top:1px solid var(--ink)}
ul.more li{border-bottom:1px solid var(--ink)}
ul.more a{display:block;padding:.8rem .2rem;min-height:56px;text-decoration:none}
ul.more a b{display:block;text-decoration:underline;text-decoration-color:var(--signal);text-underline-offset:3px}
ul.more a span{color:var(--muted);font-size:.9rem}
summary{min-height:44px}
.monthnav{display:flex;flex-wrap:wrap;align-items:center;gap:0 1rem}
pre.inv{white-space:pre-wrap;border:1px solid #ccc;padding:.7rem;background:#fff;font-size:.85rem}
body.wide .wrap{width:min(100% - 2rem,72rem)}
body.wide nav.sub.main{max-width:44rem}
.scroll{overflow-x:auto;max-width:100%;-webkit-overflow-scrolling:touch}
main{overflow-wrap:break-word}.tile b{overflow-wrap:anywhere}
input[type=checkbox]{width:24px;height:24px;vertical-align:middle;accent-color:var(--signal)}
.vh{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.btn.pick{display:inline-flex;width:auto;min-height:48px;margin:.3rem .6rem .3rem 0;padding:.5rem 1rem;font-size:1rem}
.vh:focus-visible+.pick{outline:3px solid var(--signal);outline-offset:2px}
label.check{display:flex;align-items:center;gap:.6rem;min-height:44px}label.check input{margin:0;flex:none}
.decide{margin-top:.8rem}
a.tile{display:block;color:inherit;text-decoration:none}a.tile:hover{outline:2px solid var(--signal)}
input[type=date],input[type=month],input[type=search]{width:100%;min-height:44px;font:inherit;padding:.55rem;border:2px solid var(--ink);background:#fffdf8;color:var(--ink);border-radius:0}
form.inline{display:flex;flex-wrap:wrap;gap:.5rem;align-items:flex-end;margin:.5rem 0}form.inline label{margin:0;font-size:.85rem}form.inline select,form.inline input{width:auto}
@media (min-width:700px){.btn{display:inline-flex;width:auto;min-width:14rem;min-height:52px;padding:.7rem 1.6rem}.btn.small,.btn.pick{min-width:0;min-height:44px;padding:.4rem .8rem}}
@media (max-width:600px){h1{font-size:1.6rem}.row2{grid-template-columns:1fr}.tiles{grid-template-columns:repeat(2,minmax(0,1fr))}table.t a{display:inline-flex;align-items:center;min-height:44px}.decide .btn.small{width:100%;margin:.4rem 0}form.inline label{flex:1 1 100%}form.inline select,form.inline input{width:100%}}
`;

// Wraps a table so a wide one scrolls inside its own box on a phone, never the whole page.
export function table(inner, cls = "t") {
  return `<div class="scroll"><table class="${cls}">${inner}</table></div>`;
}

// Admin nav: five jobs (redesign, Dec 27 2026). Pages under More mark More as current.
export const ADMIN_NAV = [["/", "nav.home"], ["/dues", "nav.dues"], ["/expenses", "nav.expenses"], ["/invoices", "nav.invoices"], ["/more", "nav.more"]];
const MEMBER_NAV = [["/me", "nav.my_balance"], ["/me/expenses", "nav.my_expenses"]];

// opts.nav: the path of the nav item to mark as the current page ("/", "/dues", "/more"...).
export function layout(title, body, user, opts = {}) {
  const link = (href, key) => `<a href="${href}"${opts.nav === href ? ' aria-current="page"' : ""}>${t(key)}</a>`;
  const nav = !user ? "" : (user.role === "admin" ? ADMIN_NAV : MEMBER_NAV).map(([h, k]) => link(h, k)).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t("app.page_title", { title })}</title><meta name="robots" content="noindex,nofollow">
<link rel="icon" href="https://bkindustrial.art/images/favicon.png">
<style>${CSS}</style></head><body${opts.wide ? ' class="wide"' : ""}>
<header class="top"><div class="wrap"><a class="brand" href="/"><span class="mark">${t("app.mark")}</span><span><b>${t("app.name")}</b><small>${t("app.org")}</small></span></a>
${user ? `<form method="post" action="/logout" style="display:inline"><button class="btn small" type="submit">${t("app.sign_out")}</button></form>` : ""}</div></header>
<main class="wrap">${user ? `<nav class="sub${user && user.role === "admin" ? " main" : ""}" aria-label="${attr("nav.label")}">${nav}</nav>` : ""}${body}</main>
${user ? `<footer class="bottom"><div class="wrap">${t("app.signed_in_as", { email: user.email })}</div></footer>` : ""}
</body></html>`;
  return new Response(html, {
    status: opts.status || 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow", "referrer-policy": "same-origin", "x-frame-options": "DENY", ...(opts.headers || {}) },
  });
}

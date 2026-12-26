// BKIA Shop: scan a QR code to report a low supply or a machine problem.
// Cloudflare Worker + D1 (data) + KV (photos) + Email Routing send_email (alerts).
// Served at https://shop.bkindustrial.art. See ../README.md in this folder.
// Every word people see lives in text.json (see ../TEXT.md); this file only arranges it.
import { EmailMessage } from "cloudflare:email";
import qrcode from "qrcode-generator";
import { esc, t, tHtml, tPlain, tLines, jsText } from "./text.js";

const BASE = "https://shop.bkindustrial.art";
const FROM = "shop-alerts@bkindustrial.art";
// Mail to this address goes to everyone on the shop_inbox list (see the email handler below).
const SHOP_INBOX = "shop@bkindustrial.art";
const SESSION_COOKIE = "bkia_shop_session";
const RATE_LIMIT = 30; // reports or bumps per 10 minutes, shop-wide
const MAX_PHOTO = 8 * 1024 * 1024;
// The "Not sure" choice on items with options; stored as no variant.
const NOT_SURE = "unspecified";

const KIND_LABEL = {
  low: tPlain("kind.low"),
  out: tPlain("kind.out"),
  problem: tPlain("kind.problem"),
  unsafe: tPlain("kind.unsafe"),
};
const KIND_STATUS = {
  low: tPlain("email.alert.status.low"),
  out: tPlain("email.alert.status.out"),
  problem: tPlain("email.alert.status.problem"),
  unsafe: tPlain("email.alert.status.unsafe"),
};
const SEVERITY = { low: 1, out: 2, problem: 1, unsafe: 2 };

export default {
  // Email Routing sends shop@bkindustrial.art here; forward it to the shop_inbox list.
  async email(message, env, ctx) {
    const to = await shopInbox(env);
    if (!to.length) {
      message.setReject(tPlain("email.inboxReject"));
      return;
    }
    for (const addr of to) {
      try {
        await message.forward(addr);
      } catch (e) {
        console.log("forward failed", addr, String(e));
      }
    }
  },

  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      console.log("error", e && e.stack ? e.stack : String(e));
      return page(tPlain("errors.broken.heading"), `<h1>${t("errors.broken.heading")}</h1><p>${t("errors.broken.body")}</p><p><a href="/">${t("errors.home")}</a></p>`, { status: 500 });
    }
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  if (method === "POST" && !sameOrigin(request, url)) {
    return new Response(tPlain("errors.forbidden"), { status: 403 });
  }

  if (path === "/" && method === "GET") return home(env, url);
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /admin\n", { headers: { "content-type": "text/plain" } });
  if (path === "/dashboard" && method === "GET") return dashboard(request, env, url);
  // Submitting an expense lives in the finances app (it needs a member sign-in); these short addresses lead there.
  if ((path === "/expense" || path === "/expenses") && method === "GET") return new Response(null, { status: 302, headers: { location: "/finances/expense" } });
  if (path === "/qr" && method === "GET") return qrSheet(env, url);
  if (path === "/list" && method === "GET") return shoppingList(request, env, url);
  if (path === "/admin" && method === "GET") return adminPage(request, env, url);
  if (path === "/admin/login" && method === "POST") return adminLogin(request, env, ctx);
  if (path === "/admin/verify" && method === "GET") return adminVerifyForm(url);
  if (path === "/admin/verify" && method === "POST") return adminVerify(request, env);
  if (path === "/admin/logout" && method === "POST") return adminLogout(request, env);
  if (path.startsWith("/admin/") && method === "POST") return adminAction(request, env, path);

  let m;
  if ((m = path.match(/^\/photo\/([a-z0-9-]+)$/)) && method === "GET") return photo(env, m[1]);
  if ((m = path.match(/^\/s\/([a-z0-9-]+)$/))) {
    if (method === "GET") return scanPage(env, m[1], url);
    if (method === "POST") return submitReport(request, env, ctx, m[1]);
  }
  if ((m = path.match(/^\/s\/([a-z0-9-]+)\/thanks$/)) && method === "GET") return thanks(env, m[1], url);

  return page(tPlain("errors.notFound.heading"), `<h1>${t("errors.notFound.heading")}</h1><p><a class="btn" href="/">${t("errors.home")}</a></p>`, { status: 404 });
}

// ---------- helpers ----------

function sameOrigin(request, url) {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const ref = request.headers.get("referer");
  if (ref) return new URL(ref).origin === url.origin;
  return false;
}

function nowIso() {
  return new Date().toISOString();
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return tPlain("ago.justNow");
  const m = Math.floor(s / 60);
  if (m < 60) return tPlain("ago.minutes", { count: m });
  const h = Math.floor(m / 60);
  if (h < 24) return tPlain("ago.hours", { count: h });
  const d = Math.floor(h / 24);
  return d === 1 ? tPlain("ago.yesterday") : tPlain("ago.days", { count: d });
}

function nyTime(iso) {
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

async function sha256hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function redirect(to, headers = {}) {
  return new Response(null, { status: 303, headers: { location: to, ...headers } });
}

function cleanUrl(u) {
  u = String(u || "").trim();
  if (!u) return null;
  try {
    const p = new URL(u);
    return p.protocol === "https:" || p.protocol === "http:" ? p.toString() : null;
  } catch {
    return null;
  }
}

function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}

async function getItem(env, slug, includeInactive = false) {
  return env.DB.prepare(`SELECT * FROM items WHERE slug = ?${includeInactive ? "" : " AND active = 1"}`).bind(slug).first();
}

async function openReportFor(env, itemId, variant = null) {
  return env.DB.prepare("SELECT * FROM reports WHERE item_id = ? AND COALESCE(variant, '') = ? AND status = 'open'").bind(itemId, variant || "").first();
}

// An item's options (e.g. screw sizes, sandpaper grits), one per line.
function optionsOf(item) {
  return String(item.options || "").split("\n").map((o) => o.trim()).filter(Boolean);
}

function itemLabel(name, variant) {
  return variant ? `${name} (${variant})` : name;
}

// The name field remembers the last name typed on this phone; the buttons say they're sending.
function reportScript() {
  return `(function(){var f=document.getElementById('f'),n=document.getElementById('name');try{n.value=localStorage.getItem('bkiaName')||''}catch(e){}
var p=document.getElementById('photo'),pn=document.getElementById('photo-name');if(p&&pn)p.addEventListener('change',function(){pn.textContent=p.files&&p.files[0]?p.files[0].name:''});
f.addEventListener('submit',function(ev){try{localStorage.setItem('bkiaName',n.value)}catch(e){};var s=ev.submitter,b=f.querySelectorAll('button');setTimeout(function(){b.forEach(function(x){x.disabled=true});if(s)s.textContent=${jsText(tPlain("scan.sending"))}},0)})})()`;
}

// ---------- layout ----------

const CSS = `
:root{--paper:#f5f1e7;--paper-deep:#e9e1d1;--ink:#18201e;--muted:#56605a;--signal:#c94732;--signal-dark:#9d321f;--danger:#a3161a;--warn:#b86e00;--ok:#2f6b3a}
*{box-sizing:border-box}
html{background:var(--paper);-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font-family:Arial,Helvetica,sans-serif;font-size:18px;line-height:1.45;overflow-wrap:break-word}
.wrap{width:min(100% - 2rem,44rem);margin:0 auto}
header.top{border-bottom:2px solid var(--ink);padding:.6rem 0;margin-bottom:1.2rem}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:.2rem 1rem;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:.6rem;color:var(--ink);text-decoration:none;min-height:44px}
.mark{background:var(--signal);color:var(--paper);font-weight:700;font-size:.75rem;letter-spacing:.08em;padding:.45rem .5rem}
.brand b{display:block;font-size:1.05rem;line-height:1.1}
.brand small{display:block;color:var(--muted);font-size:.78rem}
nav{display:flex;gap:.2rem .9rem;flex-wrap:wrap}
nav a{display:inline-flex;align-items:center;min-height:44px;padding:0 .1rem;color:var(--ink);font-weight:700;font-size:.95rem;text-decoration:none}
nav a:hover{text-decoration:underline}
nav a[aria-current=page]{text-decoration:underline;text-decoration-thickness:3px;text-decoration-color:var(--signal)}
@media (max-width:540px){nav{width:100%;justify-content:space-between;border-top:1px solid var(--paper-deep)}}
h1{font-size:2rem;line-height:1.1;margin:.2rem 0 .5rem}
h2{font-size:1.2rem;margin:2rem 0 .6rem;text-transform:uppercase;letter-spacing:.04em}
a{color:var(--ink);text-decoration-color:var(--signal);text-underline-offset:3px}
.muted{color:var(--muted)}
.btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:64px;padding:.9rem 1rem;margin:.6rem 0;border:2px solid var(--ink);background:var(--paper);color:var(--ink);font:inherit;font-weight:700;font-size:1.15rem;text-decoration:none;cursor:pointer;text-align:center;touch-action:manipulation}
.btn:disabled{opacity:.6}
.btn.primary{background:var(--signal);border-color:var(--signal-dark);color:#fff}
.btn.danger{background:var(--danger);border-color:var(--danger);color:#fff}
.btn.dark{background:var(--ink);color:var(--paper)}
.btn.small{min-height:44px;font-size:.95rem;width:auto;display:inline-flex;margin:.2rem .4rem .2rem 0;padding:.4rem .8rem}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
.row2 .btn{margin:.3rem 0}
.row3{display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem;margin:.6rem 0 1rem}
.row3 .btn{margin:0;min-height:52px;font-size:1rem;padding:.5rem}
.banner{padding:1rem 1.1rem;margin:0 0 1rem;border-left:.4rem solid var(--signal);background:var(--paper-deep)}
.banner.danger{border-color:var(--danger);background:#f6dcd8}
.banner.ok{border-color:var(--ok)}
.banner pre{white-space:pre-wrap;font-family:inherit;margin:.4rem 0 0}
.chip{display:inline-block;font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em;padding:.15rem .45rem;margin-left:.4rem;vertical-align:middle;border:1px solid currentColor}
.chip.danger{color:#fff;background:var(--danger);border-color:var(--danger)}
.chip.warn{color:var(--warn)}
.chip.ok{color:var(--ok)}
ul.items{list-style:none;padding:0;margin:0;border-top:1px solid var(--ink)}
ul.items li{border-bottom:1px solid var(--ink)}
ul.items a{display:flex;justify-content:space-between;align-items:center;gap:.6rem;padding:.85rem .2rem;text-decoration:none;min-height:56px}
ul.items .area{color:var(--muted);font-size:.85rem}
input[type=text],input[type=email],input[type=url],input[type=number],input[type=search],textarea,select{width:100%;min-height:48px;font:inherit;padding:.7rem;border:2px solid var(--ink);background:#fffdf8;color:var(--ink);border-radius:0}
input[type=file]{font-size:1rem;max-width:100%;padding:.5rem 0}
.vh{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.btn.pick{display:inline-flex;width:auto;min-height:48px;margin:1rem .6rem .3rem 0;padding:.5rem 1rem;font-size:1rem}
.vh:focus-visible+.pick{outline:3px solid var(--signal);outline-offset:2px}
.kindbar{display:flex;align-items:center;justify-content:space-between;gap:.6rem}
.kindbar .btn.small{margin:0}
textarea{min-height:6rem}
label{display:block;font-weight:700;margin:1rem 0 .3rem}
.card{border:2px solid var(--ink);background:#fffdf8;padding:.9rem 1rem;margin:.7rem 0}
.card.danger{border-color:var(--danger)}
.card h3,.card h4{margin:0 0 .25rem;font-size:1.1rem}
h3.group{font-size:1rem;margin:1.2rem 0 .4rem;text-transform:uppercase;letter-spacing:.04em}
.card .meta{color:var(--muted);font-size:.9rem}
.card pre{white-space:pre-wrap;font-family:inherit;margin:.5rem 0 0}
.card img{max-width:100%;width:180px;max-height:180px;object-fit:cover;display:block;margin-top:.5rem;border:1px solid var(--ink)}
.handle{display:flex;gap:.5rem;margin-top:.7rem}
.handle input{flex:1;min-width:0}
.handle .btn{width:auto;flex:none;margin:0;min-height:48px;padding:.4rem .9rem;font-size:1rem}
.search{margin:.4rem 0 1rem}
ul.buy{list-style:none;padding:0;margin:0 0 1rem;border-top:1px solid var(--ink)}
ul.buy li{display:flex;align-items:center;justify-content:space-between;gap:.6rem;border-bottom:1px solid var(--ink);padding:.3rem .1rem}
ul.buy label{display:flex;gap:.8rem;align-items:flex-start;margin:0;padding:.5rem 0;font-weight:400;flex:1;min-height:48px;cursor:pointer}
ul.buy input[type=checkbox]{width:28px;height:28px;flex:none;margin-top:.1rem;accent-color:var(--signal)}
ul.buy .meta{display:block;color:var(--muted);font-size:.9rem;white-space:pre-wrap}
ul.buy .btn.small{margin:0}
.stick{position:sticky;bottom:0;background:var(--paper);padding:.2rem 0 .6rem;border-top:2px solid var(--ink)}
.stick .btn{margin:.4rem 0 0}
footer.bottom{border-top:2px solid var(--ink);margin-top:3rem;padding:.6rem 0 2rem;font-size:.9rem;color:var(--muted)}
footer.bottom a{display:inline-block;padding:.6rem 0}
table.admin{width:100%;border-collapse:collapse;font-size:.95rem}
table.admin td,table.admin th{border-bottom:1px solid var(--ink);padding:.4rem;text-align:left;vertical-align:middle;word-break:break-all}
table.admin td:last-child{width:1%;white-space:nowrap;word-break:normal}
.inline{display:flex;gap:.5rem;align-items:flex-end;flex-wrap:wrap}
.inline label{flex:1 1 14rem;margin-bottom:0}
.inline .btn{margin:0;min-height:48px}
details{margin:.6rem 0}
summary{cursor:pointer;font-weight:700;padding:.6rem 0;min-height:44px}
.tabs{display:flex;gap:1rem}
.tabs a{display:inline-flex;align-items:center;min-height:44px;font-weight:700}
.tabs a.on{text-decoration:underline;text-decoration-thickness:3px}
.labels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.25in}
.label>div:last-child{min-width:0}
@media screen and (max-width:640px){.labels{grid-template-columns:1fr}}
.label{border:1.5px dashed var(--ink);padding:.2in;display:flex;gap:.2in;align-items:center;break-inside:avoid;page-break-inside:avoid;background:#fff}
.label .qr{width:1.6in;height:1.6in;flex:none}
.label .qr svg{width:100%;height:100%}
.label b{font-size:1.15rem;display:block;line-height:1.15}
.label .how{font-size:.85rem;margin-top:.3rem}
.label .tag{font-size:.7rem;margin-top:.4rem;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
@media print{header.top,footer.bottom,.noprint{display:none!important}body,html{background:#fff}.wrap{width:100%}.label{border-color:#999}.labels{grid-template-columns:repeat(2,minmax(0,1fr))}@page{size:letter;margin:.4in}}
`;

function page(title, body, opts = {}) {
  // opts.nav names the nav link for this page, so it shows as the current one.
  const navLink = (href, text) => `<a href="${href}"${opts.nav === href ? ' aria-current="page"' : ""}>${text}</a>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t("site.pageTitle", { title })}</title>
<meta name="description" content="${t("site.description")}">
${opts.noindex ? '<meta name="robots" content="noindex">' : ""}
<link rel="icon" href="https://bkindustrial.art/images/favicon.png">
<style>${CSS}</style></head><body>
<header class="top"><div class="wrap"><a class="brand" href="/"><span class="mark">${t("site.mark")}</span><span><b>${t("site.name")}</b><small>${t("site.org")}</small></span></a>
<nav>${navLink("/", t("site.nav.report"))}${navLink("/list", t("site.nav.list"))}${navLink("/dashboard", t("site.nav.dashboard"))}${navLink("/expense", t("site.nav.expenses"))}</nav></div></header>
<main class="wrap">${body}</main>
<footer class="bottom"><div class="wrap"><a href="https://bkindustrial.art">${t("site.footer.website")}</a> · <a href="/qr">${t("site.footer.qr")}</a> · <a href="/finances">${t("site.footer.finances")}</a> · <a href="/admin">${t("site.footer.admin")}</a></div></footer>
${opts.script ? `<script>${opts.script}</script>` : ""}
</body></html>`;
  return new Response(html, { status: opts.status || 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(opts.headers || {}) } });
}

function noItemPage() {
  return page(tPlain("errors.noItem.heading"), `<h1>${t("errors.noItem.heading")}</h1><p><a class="btn" href="/">${t("errors.noItem.pick")}</a></p>`, { status: 404 });
}

// ---------- public pages ----------

async function home(env, url) {
  const items = (await env.DB.prepare("SELECT * FROM items WHERE active = 1 ORDER BY sort, name").all()).results;
  const open = (await env.DB.prepare("SELECT item_id, kind FROM reports WHERE status = 'open'").all()).results;
  const rank = { unsafe: 4, out: 3, problem: 2, low: 1 };
  const byItem = new Map();
  for (const r of open) if (!byItem.has(r.item_id) || rank[r.kind] > rank[byItem.get(r.item_id)]) byItem.set(r.item_id, r.kind);
  const li = (it) => {
    const k = byItem.get(it.id);
    let chip = "";
    if (k === "unsafe") chip = `<span class="chip danger">${t("home.chipUnsafe")}</span>`;
    else if (k === "out") chip = `<span class="chip warn">${t("home.chipOut")}</span>`;
    else if (k) chip = `<span class="chip warn">${t("home.chipReported")}</span>`;
    return `<li data-q="${esc((it.name + " " + (it.area || "") + " " + (it.make || "") + " " + (it.model || "")).toLowerCase())}"><a href="/s/${esc(it.slug)}"><span>${esc(it.name)}${chip}<br><span class="area">${esc(it.area || "")}</span></span><span aria-hidden="true">›</span></a></li>`;
  };
  const machines = items.filter((i) => i.kind === "machine");
  const supplies = items.filter((i) => i.kind === "supply");
  const body = `<h1>${t("home.heading")}</h1>
<p>${t("home.intro")}</p>
<a class="btn dark" href="/expense">${t("home.expense")}</a>
<p class="tabs"><a href="#machines">${t("home.machines")}</a><a href="#supplies">${t("home.supplies")}</a></p>
<input class="search" type="search" id="q" placeholder="${t("home.search")}" aria-label="${t("home.search")}" autocomplete="off">
<h2 id="machines">${t("home.machines")}</h2><ul class="items">${machines.map(li).join("")}</ul>
<h2 id="supplies">${t("home.supplies")}</h2><ul class="items">${supplies.map(li).join("")}</ul>`;
  const script = `document.getElementById('q').addEventListener('input',function(e){var q=e.target.value.trim().toLowerCase();document.querySelectorAll('ul.items li').forEach(function(li){li.style.display=!q||li.dataset.q.indexOf(q)>-1?'':'none'})})`;
  return page(tPlain("home.title"), body, { script, nav: "/" });
}

// The optional note, name and photo fields, shared by every report form.
function detailFields(isMachine, open) {
  const note = `<label for="note">${isMachine ? t("scan.whatsWrong") : t("scan.note")}</label>
<textarea id="note" name="note" maxlength="1000" placeholder="${isMachine ? t("scan.placeholderMachine") : t("scan.placeholderSupply")}"></textarea>
<label for="name">${t("scan.name")}</label><input type="text" id="name" name="name" maxlength="80" autocomplete="given-name">
<input class="vh" type="file" id="photo" name="photo" accept="image/*" capture="environment"><label class="btn pick" for="photo">${t("scan.photo")}</label><span id="photo-name" class="muted" aria-live="polite"></span>`;
  return open ? note : `<details><summary>${t("scan.details")}</summary>${note}</details>`;
}

async function scanPage(env, slug, url) {
  const item = await getItem(env, slug);
  if (!item) return noItemPage();
  const opts = optionsOf(item);
  const open = opts.length ? null : await openReportFor(env, item.id);
  const kind = url.searchParams.get("k");
  const isMachine = item.kind === "machine";
  const allowed = isMachine ? ["problem", "unsafe"] : ["low", "out"];
  const sub = [item.area, [item.make, item.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ");

  let banner = "";
  if (open && open.kind === "unsafe") {
    banner = `<div class="banner danger"><b>${t("scan.unsafeBanner")}</b><br>${esc(ago(open.updated_at))}${open.note ? `<pre>${esc(open.note)}</pre>` : ""}</div>`;
  } else if (open) {
    banner = `<div class="banner">${tHtml("scan.already", { count: open.confirmations, when: esc(ago(open.updated_at)), kind: `<b>${esc(KIND_LABEL[open.kind])}</b>` })}</div>`;
  }
  const head = `<h1>${esc(item.name)}</h1>${sub ? `<p class="muted">${esc(sub)}</p>` : ""}`;
  const notes = item.notes ? `<p class="muted">${linkify(item.notes)}</p>` : "";

  // Supplies: one tap on Running low or Out sends the report. Details are optional and folded away.
  if (!isMachine && !(kind && allowed.includes(kind))) {
    let already = banner;
    let which = "";
    if (opts.length) {
      const openOpts = (await env.DB.prepare("SELECT variant, kind, confirmations, updated_at FROM reports WHERE item_id = ? AND status = 'open'").bind(item.id).all()).results;
      already = openOpts.length ? `<div class="banner">${tHtml("scan.alreadyOptions", { list: openOpts.map((r) => `<b>${r.variant ? esc(r.variant) : t("scan.unspecified")}</b> ${esc(KIND_LABEL[r.kind].toLowerCase())}`).join(", ") })}</div>` : "";
      const pre = url.searchParams.get("v");
      which = `<label for="variant">${t("scan.which")}</label>
<select id="variant" name="variant" required><option value="">${t("scan.choose")}</option>${opts.map((o) => `<option${o === pre ? " selected" : ""}>${esc(o)}</option>`).join("")}<option value="${NOT_SURE}">${t("scan.notSure")}</option></select>`;
    }
    const body = `${already}${head}${notes}
<form method="post" action="/s/${esc(slug)}" enctype="multipart/form-data" id="f">${which}
<div class="row2" style="margin-top:.8rem"><button class="btn primary" type="submit" name="kind" value="low">${t("scan.low")}</button><button class="btn danger" type="submit" name="kind" value="out">${t("scan.out")}</button></div>
${detailFields(false, false)}</form>`;
    return page(item.name, body, { script: reportScript() });
  }

  // A chosen kind (machines, or an old supply link with ?k=): the details form with one Send button.
  if (kind && allowed.includes(kind)) {
    const body = `${banner}${head}
<form method="post" action="/s/${esc(slug)}" enctype="multipart/form-data" id="f">
<input type="hidden" name="kind" value="${esc(kind)}">
<div class="banner kindbar" style="margin-top:1rem"><b>${esc(KIND_LABEL[kind])}</b><a class="btn small" href="/s/${esc(slug)}">${t("scan.change")}</a></div>
${detailFields(isMachine, true)}
<button class="btn ${kind === "unsafe" ? "danger" : "primary"}" type="submit">${t("scan.send")}</button>
</form>`;
    return page(item.name, body, { script: reportScript() });
  }

  const links = [
    item.manual_url ? `<a class="btn" href="${esc(item.manual_url)}" target="_blank" rel="noopener">${t("scan.manual")}</a>` : "",
    item.info_url ? `<a class="btn dark" href="${esc(item.info_url)}" target="_blank" rel="noopener">${t("scan.safety")}</a>` : "",
  ].filter(Boolean);
  const actions = `<a class="btn primary" href="/s/${esc(slug)}?k=problem">${t("scan.problem")}</a>
<a class="btn danger" href="/s/${esc(slug)}?k=unsafe">${t("scan.unsafe")}</a>
${links.length ? `<div class="${links.length === 2 ? "row2" : ""}" style="margin-top:1rem">${links.join("")}</div>` : ""}`;
  return page(item.name, `${banner}${head}${notes}${actions}`);
}

async function thanks(env, slug, url) {
  const item = await getItem(env, slug, true);
  const bumped = url.searchParams.get("b") === "1";
  const v = url.searchParams.get("v");
  const again = !item ? "" : v
    ? `<a class="btn primary" href="/s/${esc(slug)}">${t("thanks.another", { item: item.name.toLowerCase() })}</a>`
    : `<a class="btn" href="/s/${esc(slug)}">${t("thanks.back", { item: item.name })}</a>`;
  return page(tPlain("thanks.title"), `<h1>${t("thanks.heading")}</h1><p>${bumped ? t("thanks.bumped") : t("thanks.sent")}</p>
${again}<a class="btn" href="/">${t("thanks.somethingElse")}</a>`);
}

async function submitReport(request, env, ctx, slug) {
  const item = await getItem(env, slug);
  if (!item) return noItemPage();
  const form = await request.formData();
  const kind = String(form.get("kind") || "");
  const allowed = item.kind === "machine" ? ["problem", "unsafe"] : ["low", "out"];
  if (!allowed.includes(kind)) return redirect(`/s/${slug}`);
  const note = String(form.get("note") || "").trim().slice(0, 1000);
  const name = String(form.get("name") || "").trim().slice(0, 80);
  const opts = optionsOf(item);
  let variant = null;
  if (opts.length) {
    variant = String(form.get("variant") || "");
    if (variant === NOT_SURE) variant = null;
    else if (!opts.includes(variant)) return redirect(`/s/${slug}`);
  }

  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE updated_at > ?").bind(since).first();
  if (recent.n >= RATE_LIMIT) {
    return page(tPlain("report.busy.title"), `<h1>${t("report.busy.heading")}</h1><p>${t("report.busy.body")}</p><a class="btn" href="/s/${esc(slug)}">${t("report.busy.back")}</a>`, { status: 429 });
  }

  let photoKey = null;
  const file = form.get("photo");
  if (file && typeof file === "object" && file.size > 0) {
    if (file.size > MAX_PHOTO || !String(file.type || "").startsWith("image/")) {
      const retry = item.kind === "machine" ? `/s/${esc(slug)}?k=${esc(kind)}` : `/s/${esc(slug)}`;
      return page(tPlain("report.photo.title"), `<h1>${t("report.photo.heading")}</h1><p>${t("report.photo.body")}</p><a class="btn" href="${retry}">${t("report.photo.retry")}</a>`, { status: 400 });
    }
    photoKey = crypto.randomUUID();
    await env.PHOTOS.put(photoKey, await file.arrayBuffer(), { metadata: { type: file.type }, expirationTtl: 60 * 60 * 24 * 120 });
  }

  const now = nowIso();
  const open = await openReportFor(env, item.id, variant);
  let notify = false;
  let bumped = false;
  let reportId;
  if (open) {
    bumped = true;
    reportId = open.id;
    const addNote = note ? (open.note ? open.note + "\n" : "") + (name ? `${name}: ` : "") + note : open.note;
    const newKind = SEVERITY[kind] > SEVERITY[open.kind] ? kind : open.kind;
    notify = newKind !== open.kind;
    await env.DB.prepare("UPDATE reports SET confirmations = confirmations + 1, note = ?, kind = ?, photo_key = COALESCE(?, photo_key), updated_at = ? WHERE id = ?")
      .bind(addNote, newKind, photoKey, now, open.id).run();
  } else {
    const fullNote = note ? (name ? `${name}: ` : "") + note : null;
    const r = await env.DB.prepare("INSERT INTO reports (item_id, variant, kind, note, reporter_name, photo_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?) RETURNING id")
      .bind(item.id, variant, kind, fullNote, name || null, photoKey, now, now).first();
    reportId = r.id;
    notify = true;
  }
  if (notify) ctx.waitUntil(sendAlert(env, reportId));
  const q = new URLSearchParams();
  if (bumped) q.set("b", "1");
  if (variant) q.set("v", variant);
  return redirect(`/s/${slug}/thanks${q.toString() ? "?" + q : ""}`);
}

async function photo(env, key) {
  const { value, metadata } = await env.PHOTOS.getWithMetadata(key, { type: "arrayBuffer" });
  if (!value) return new Response(tPlain("errors.noPhoto"), { status: 404 });
  return new Response(value, { headers: { "content-type": (metadata && metadata.type) || "image/jpeg", "cache-control": "public, max-age=86400" } });
}

async function dashboard(request, env, url) {
  const admin = await currentAdmin(request, env);
  const open = (await env.DB.prepare("SELECT r.*, i.name AS item_name, i.slug, i.area, i.kind AS item_kind, i.buy_url FROM reports r JOIN items i ON i.id = r.item_id WHERE r.status = 'open' ORDER BY r.updated_at DESC").all()).results;
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const handled = (await env.DB.prepare("SELECT r.*, i.name AS item_name, i.slug, i.kind AS item_kind FROM reports r JOIN items i ON i.id = r.item_id WHERE r.status = 'handled' AND r.handled_at > ? ORDER BY r.handled_at DESC LIMIT 100").bind(since).all()).results;

  const card = (r) => {
    const meta = [
      r.area ? esc(r.area) : "",
      t("dashboard.reported", { when: ago(r.created_at) }),
      r.confirmations > 1 ? t("dashboard.repeats", { count: r.confirmations, when: ago(r.updated_at) }) : "",
      r.reporter_name ? t("dashboard.by", { name: r.reporter_name }) : "",
    ].filter(Boolean).join(" · ");
    return `<div class="card${r.kind === "unsafe" ? " danger" : ""}"><h4><a href="/s/${esc(r.slug)}">${esc(itemLabel(r.item_name, r.variant))}</a> <span class="chip ${r.kind === "unsafe" ? "danger" : "warn"}">${esc(KIND_LABEL[r.kind])}</span></h4>
<div class="meta">${meta}</div>
${r.note ? `<pre>${esc(r.note)}</pre>` : ""}${r.photo_key ? `<a href="/photo/${esc(r.photo_key)}" target="_blank"><img src="/photo/${esc(r.photo_key)}" alt="${t("dashboard.photoAlt")}" loading="lazy"></a>` : ""}
${admin ? `<form method="post" action="/admin/handle" class="handle"><input type="hidden" name="id" value="${r.id}"><input type="text" name="handled_note" placeholder="${t("dashboard.handleNote")}" aria-label="${t("dashboard.handleNote")}" maxlength="300"><button class="btn dark" type="submit">${t("dashboard.handle")}</button></form>` : ""}</div>`;
  };

  const groups = [
    [t("dashboard.unsafe"), open.filter((r) => r.kind === "unsafe")],
    [t("dashboard.problems"), open.filter((r) => r.kind === "problem")],
  ].filter(([, rs]) => rs.length);
  const toBuy = open.filter((r) => r.kind === "out" || r.kind === "low");

  // Supplies to buy live on the shopping list; the dashboard links there so machine problems stay on top.
  // Everything inside #live is swapped in place by liveScript() every minute (signed out only).
  const body = `${url.searchParams.get("ok") ? `<div class="banner ok">${t("dashboard.handledBanner")}</div>` : ""}<h1>${t("dashboard.heading")}</h1>
<div id="live">
<h2>${t("dashboard.reportsHeading")}</h2>
<p class="muted">${open.length ? t("dashboard.open", { count: open.length }) : t("dashboard.none")}${admin ? "" : ` <span class="live-note" hidden>${t("dashboard.refresh")}</span>`}</p>
${groups.map(([title, rs]) => `<h3 class="group">${title}</h3>${rs.map(card).join("")}`).join("")}
<h2>${t("dashboard.toBuyHeading")}</h2>
${toBuy.length ? `<a class="btn dark" href="/list">${t("dashboard.toBuy", { count: toBuy.length })}</a>` : `<p>${t("list.empty")}</p>`}
<details id="history"><summary>${t("dashboard.history", { count: handled.length })}</summary>
${handled.map((r) => `<div class="card"><h3>${esc(itemLabel(r.item_name, r.variant))} <span class="chip ok">${r.item_kind === "supply" ? t("dashboard.bought") : t("dashboard.handled")}</span></h3><div class="meta">${esc(KIND_LABEL[r.kind])} · ${t("dashboard.handledWhen", { when: ago(r.handled_at) })}${admin && r.handled_by ? ` ${t("dashboard.by", { name: r.handled_by })}` : ""}</div>${r.handled_note ? `<pre>${esc(r.handled_note)}</pre>` : ""}</div>`).join("") || `<p>${t("dashboard.historyNone")}</p>`}
</details>
</div>`;
  // Admins type notes into the cards, so their dashboard doesn't update by itself.
  return page(tPlain("dashboard.title"), body, { nav: "/dashboard", script: admin ? "" : liveScript() });
}

// Every minute while the tab is showing, fetch the dashboard and swap #live in place,
// keeping which <details> are open and where the page is scrolled. Without JS the page is plain.
function liveScript() {
  // l: the #live box, t: last load, w: loading now. One-letter names keep the English guard quiet.
  return `(function(){var l=document.getElementById('live');if(!l||!window.fetch)return;var t=performance.now(),w=false,s=function(){l.querySelectorAll('.live-note').forEach(function(n){n.hidden=false})},
g=function(){if(w||document.hidden)return;w=true;fetch(location.href,{cache:'no-store',credentials:'same-origin'}).then(function(r){if(!r.ok)throw 0;return r.text()}).then(function(h){var d=document.implementation.createHTMLDocument('');d.documentElement.innerHTML=h;var f=d.getElementById('live');if(!f)return;var o={};l.querySelectorAll('details[id]').forEach(function(x){o[x.id]=x.open});var y=window.scrollY;l.innerHTML=f.innerHTML;l.querySelectorAll('details[id]').forEach(function(x){if(o.hasOwnProperty(x.id))x.open=o[x.id]});s();window.scrollTo(0,y)}).catch(function(){}).then(function(){w=false;t=performance.now()})},
due=function(){return(performance.now()-t>=60000)};
s();setInterval(function(){if(due())g()},5000);
document.addEventListener('visibilitychange',function(){if(!document.hidden&&due())g()})})()`;
}

function nyDate(iso) {
  return new Date(iso).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
}

function sortToBuy(rows) {
  return rows.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "out" ? -1 : 1) || (a.item_sort - b.item_sort) || String(a.variant || "").localeCompare(String(b.variant || ""), undefined, { numeric: true }));
}

// One line per thing to buy. With checkboxes when an admin is using the shopping list.
function shoppingRows(rows, withChecks) {
  return `<ul class="buy">${rows.map((r) => {
    const meta = [t("list.reports", { count: r.confirmations }), t("list.since", { date: nyDate(r.created_at) }), r.area ? esc(r.area) : ""].filter(Boolean).join(" · ");
    return `<li><label>${withChecks ? `<input type="checkbox" name="id" value="${r.id}">` : ""}<span><b>${esc(itemLabel(r.item_name, r.variant))}</b> <span class="chip ${r.kind === "out" ? "danger" : "warn"}">${r.kind === "out" ? t("list.out") : t("list.low")}</span>
<span class="meta">${meta}</span>${r.note ? `<span class="meta">${esc(r.note)}</span>` : ""}</span></label>${r.buy_url ? `<a class="btn small" href="${esc(r.buy_url)}" target="_blank" rel="noopener">${t("list.buy")}</a>` : ""}</li>`;
  }).join("")}</ul>`;
}

async function shoppingList(request, env, url) {
  const admin = await currentAdmin(request, env);
  const rows = sortToBuy((await env.DB.prepare("SELECT r.*, i.name AS item_name, i.slug, i.area, i.buy_url, i.sort AS item_sort FROM reports r JOIN items i ON i.id = r.item_id WHERE r.status = 'open' AND r.kind IN ('low','out')").all()).results);
  const done = parseInt(url.searchParams.get("done") || "0", 10);
  let list = "";
  let script;
  if (rows.length && admin) {
    list = `<form method="post" action="/admin/bought" id="bought">${shoppingRows(rows, true)}
<label for="bought-note">${t("list.note")}</label><input type="text" id="bought-note" name="handled_note" maxlength="300" placeholder="${t("list.notePlaceholder")}">
<div class="stick"><button class="btn primary" type="submit" id="bought-go">${t("list.submitNone")}</button></div></form>`;
    // The button counts what's checked, so it's clear what will be marked bought.
    script = `(function(){var f=document.getElementById('bought'),b=document.getElementById('bought-go');function u(){var n=f.querySelectorAll('input[name=id]:checked').length;b.disabled=!n;b.textContent=!n?${jsText(tPlain("list.submitNone"))}:n===1?${jsText(tPlain("list.submit", { count: 1 }))}:${jsText(tPlain("list.submit", { count: "\u0001" }))}.replace('\u0001',n)}f.addEventListener('change',u);u()})()`;
  } else if (rows.length) {
    list = `${shoppingRows(rows, false)}<p class="muted">${tHtml("list.signIn", { link: `<a href="/admin">${t("list.signInLink")}</a>` })}</p>`;
  }
  const body = `${done > 0 ? `<div class="banner ok">${t("list.done", { count: done })}</div>` : ""}<h1>${t("list.heading")}</h1>
<p class="muted">${rows.length ? t("list.count", { count: rows.length }) : t("list.empty")}</p>
${list}`;
  return page(tPlain("list.title"), body, { script, nav: "/list" });
}

async function qrSheet(env, url) {
  const f = url.searchParams.get("f") || "all";
  const only = url.searchParams.get("slug");
  let items = (await env.DB.prepare("SELECT * FROM items WHERE active = 1 ORDER BY sort, name").all()).results;
  if (f === "machine" || f === "supply") items = items.filter((i) => i.kind === f);
  if (only) items = items.filter((i) => i.slug === only);
  const label = (it) => {
    const q = qrcode(0, "M");
    q.addData(`${BASE}/s/${it.slug}`);
    q.make();
    const svg = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    const how = it.kind === "supply" ? t("qr.howSupply") : it.slug === "other" ? t("qr.howOther") : t("qr.howMachine");
    return `<div class="label"><div class="qr">${svg}</div><div><b>${esc(it.name)}</b><div class="how">${how}</div><div class="tag">${t("qr.tag")}</div></div></div>`;
  };
  const tab = (k, text) => `<a href="/qr?f=${k}" class="${f === k ? "on" : ""}">${text}</a>`;
  const body = `<div class="noprint"><h1>${t("qr.heading")}</h1><p>${t("qr.help")}</p>
<p class="tabs">${tab("all", t("qr.all"))}${tab("machine", t("qr.machines"))}${tab("supply", t("qr.supplies"))}</p>
<button class="btn dark" onclick="window.print()">${t("qr.print", { count: items.length })}</button></div>
<div class="labels">${items.map(label).join("")}</div>`;
  return page(tPlain("qr.title"), body);
}

// ---------- email ----------

function b64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function mime(to, subject, body) {
  const enc = b64(body).replace(/.{1,76}/g, (m) => m + "\r\n");
  return [
    `From: ${tPlain("email.fromName")} <${FROM}>`,
    `To: <${to}>`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Message-ID: <${crypto.randomUUID()}@bkindustrial.art>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    enc,
  ].join("\r\n");
}

async function sendMail(env, to, subject, body, headerTo = to) {
  try {
    await env.MAILER.send(new EmailMessage(FROM, to, mime(headerTo, subject, body)));
    return true;
  } catch (e) {
    console.log("send failed", to, String(e));
    return false;
  }
}

async function shopInbox(env) {
  return (await env.DB.prepare("SELECT email FROM shop_inbox ORDER BY email").all()).results.map((x) => x.email);
}

async function sendAlert(env, reportId) {
  const r = await env.DB.prepare("SELECT r.*, i.name AS item_name, i.slug, i.area FROM reports r JOIN items i ON i.id = r.item_id WHERE r.id = ?").bind(reportId).first();
  if (!r) return;
  const recipients = (await env.DB.prepare("SELECT email FROM alert_recipients").all()).results.map((x) => x.email);
  const item = itemLabel(r.item_name, r.variant);
  const status = KIND_STATUS[r.kind];
  const supply = r.kind === "low" || r.kind === "out";
  const subject = tPlain("email.alert.subject", { item, status });
  const body = tLines("email.alert.lines", {
    item,
    status,
    area: r.area,
    name: r.reporter_name || tPlain("email.alert.noName"),
    when: nyTime(r.updated_at),
    count: r.confirmations > 1 ? r.confirmations : null,
    note: r.note,
    photo: r.photo_key ? `${BASE}/photo/${r.photo_key}` : null,
    list: supply ? `${BASE}/list` : null,
    dashboard: supply ? null : `${BASE}/dashboard`,
    page: `${BASE}/s/${r.slug}`,
    admin: `${BASE}/admin`,
  });
  // Cloudflare only sends to verified addresses, so mail for shop@ goes straight to its forward list,
  // with shop@ in the To header.
  const sent = new Set();
  for (const to of recipients) {
    const targets = to === SHOP_INBOX ? await shopInbox(env) : [to];
    for (const target of targets) {
      if (sent.has(target)) continue;
      sent.add(target);
      await sendMail(env, target, subject, body, to);
    }
  }
}

// ---------- admin ----------

async function currentAdmin(request, env) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(new RegExp(`${SESSION_COOKIE}=([a-f0-9]{64})`));
  if (!m) return null;
  const s = await env.DB.prepare("SELECT s.email FROM sessions s JOIN admin_emails a ON a.email = s.email WHERE s.token_hash = ? AND s.expires_at > ?").bind(await sha256hex(m[1]), Date.now()).first();
  return s ? s.email : null;
}

async function adminLogin(request, env, ctx) {
  const form = await request.formData();
  const email = String(form.get("email") || "").trim().toLowerCase();
  const msg = page(tPlain("admin.check.title"), `<h1>${t("admin.check.title")}</h1><p>${t("admin.check.body")}</p><p><a href="/admin">${t("admin.check.back")}</a></p>`, { noindex: true });
  if (!email) return msg;
  const admin = await env.DB.prepare("SELECT email FROM admin_emails WHERE email = ?").bind(email).first();
  if (!admin) return msg;
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ? AND expires_at > ?").bind(email, Date.now() + 15 * 60 * 1000).first();
  if (recent.n >= 3) return msg;
  const token = randomToken();
  await env.DB.prepare("INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?,?,?)").bind(await sha256hex(token), email, Date.now() + 20 * 60 * 1000).run();
  ctx.waitUntil(sendMail(env, email, tPlain("email.signIn.subject"), tLines("email.signIn.lines", { link: `${BASE}/admin/verify?t=${token}` })));
  return msg;
}

function adminVerifyForm(url) {
  const token = url.searchParams.get("t") || "";
  return page(tPlain("admin.verify.title"), `<h1>${t("admin.verify.heading")}</h1><form method="post" action="/admin/verify"><input type="hidden" name="t" value="${esc(token)}"><button class="btn primary" type="submit">${t("admin.verify.submit")}</button></form>`, { noindex: true });
}

async function adminVerify(request, env) {
  const form = await request.formData();
  const token = String(form.get("t") || "");
  if (!/^[a-f0-9]{64}$/.test(token)) return redirect("/admin?e=1");
  const h = await sha256hex(token);
  const row = await env.DB.prepare("DELETE FROM login_tokens WHERE token_hash = ? AND expires_at > ? RETURNING email").bind(h, Date.now()).first();
  if (!row) return redirect("/admin?e=1");
  const session = randomToken();
  const maxAge = 60 * 60 * 24 * 30;
  await env.DB.prepare("INSERT INTO sessions (token_hash, email, expires_at) VALUES (?,?,?)").bind(await sha256hex(session), row.email, Date.now() + maxAge * 1000).run();
  await env.DB.prepare("DELETE FROM login_tokens WHERE expires_at < ?").bind(Date.now()).run();
  return redirect("/admin", { "set-cookie": `${SESSION_COOKIE}=${session}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax` });
}

async function adminLogout(request, env) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(new RegExp(`${SESSION_COOKIE}=([a-f0-9]{64})`));
  if (m) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256hex(m[1])).run();
  return redirect("/", { "set-cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
}

// A list of addresses with Remove buttons, and a field to add one.
function emailList(emails, removeAction, addAction, addLabel, self) {
  return `<table class="admin">${emails.map((e) => `<tr><td>${esc(e)}</td><td>${e === self ? t("admin.admins.you") : `<form method="post" action="${removeAction}"><input type="hidden" name="email" value="${esc(e)}"><button class="btn small" type="submit">${t("admin.remove")}</button></form>`}</td></tr>`).join("")}</table>
<form method="post" action="${addAction}" class="inline"><label>${addLabel}<input type="email" name="email" required autocomplete="off"></label><button class="btn small dark" type="submit">${t("admin.add")}</button></form>`;
}

async function adminPage(request, env, url) {
  const admin = await currentAdmin(request, env);
  if (!admin) {
    const err = url.searchParams.get("e") ? `<div class="banner danger">${t("admin.signIn.expired")}</div>` : "";
    return page(tPlain("admin.title"), `${err}<h1>${t("admin.signIn.heading")}</h1>
<form method="post" action="/admin/login"><label for="email">${t("admin.signIn.email")}</label><input type="email" id="email" name="email" required autocomplete="email"><button class="btn primary" type="submit">${t("admin.signIn.submit")}</button></form>`, { noindex: true });
  }
  const items = (await env.DB.prepare("SELECT * FROM items ORDER BY active DESC, sort, name").all()).results;
  const recips = (await env.DB.prepare("SELECT email FROM alert_recipients ORDER BY email").all()).results.map((r) => r.email);
  const admins = (await env.DB.prepare("SELECT email FROM admin_emails ORDER BY email").all()).results.map((r) => r.email);
  const inbox = await shopInbox(env);
  const saved = url.searchParams.get("ok") ? `<div class="banner ok">${t("admin.saved")}</div>` : "";
  const field = (it, k, label, type = "text") => `<label>${label}<input type="${type}" name="${k}" value="${esc(it ? it[k] ?? "" : "")}"></label>`;
  const kindName = (k) => (k === "supply" ? t("admin.items.supply") : t("admin.items.machine"));
  const itemForm = (it) => `<form method="post" action="/admin/item">${it ? `<input type="hidden" name="id" value="${it.id}">` : ""}
${field(it, "name", t("admin.items.name"))}${field(it, "slug", t("admin.items.slug"))}
<label>${t("admin.items.kind")}<select name="kind"><option value="machine"${it && it.kind === "machine" ? " selected" : ""}>${t("admin.items.machine")}</option><option value="supply"${it && it.kind === "supply" ? " selected" : ""}>${t("admin.items.supply")}</option></select></label>
${field(it, "area", t("admin.items.area"))}${field(it, "make", t("admin.items.make"))}${field(it, "model", t("admin.items.model"))}${field(it, "buy_url", t("admin.items.buyUrl"), "url")}<label>${t("admin.items.options")}<textarea name="options">${esc(it ? it.options ?? "" : "")}</textarea></label>${field(it, "manual_url", t("admin.items.manualUrl"), "url")}${field(it, "info_url", t("admin.items.infoUrl"), "url")}
<label>${t("admin.items.notes")}<textarea name="notes">${esc(it ? it.notes ?? "" : "")}</textarea></label>${field(it, "sort", t("admin.items.sort"), "number")}
<label><input type="checkbox" name="active" value="1"${!it || it.active ? " checked" : ""}> ${t("admin.items.active")}</label>
<button class="btn small dark" type="submit">${it ? t("admin.items.save") : t("admin.items.create")}</button>${it ? ` <a class="btn small" href="/qr?slug=${esc(it.slug)}">${t("admin.items.printLabel")}</a>` : ""}</form>`;
  const body = `${saved}<h1>${t("admin.heading")}</h1>
<div class="inline"><p class="muted" style="flex:1;margin:0">${t("admin.signedIn", { email: admin })}</p><form method="post" action="/admin/logout"><button class="btn small" type="submit">${t("admin.signOut")}</button></form></div>
<div class="row3"><a class="btn dark" href="/list">${t("admin.links.list")}</a><a class="btn" href="/dashboard">${t("admin.links.dashboard")}</a><a class="btn" href="/qr">${t("admin.links.qr")}</a></div>
<h2>${t("admin.alerts.heading")}</h2><p class="muted">${t("admin.alerts.help")}</p>
${emailList(recips, "/admin/recipient-remove", "/admin/recipient-add", t("admin.alerts.add"))}
<h2>${esc(SHOP_INBOX)}</h2><p class="muted">${t("admin.inbox.help", { address: SHOP_INBOX })}</p>
${emailList(inbox, "/admin/inbox-remove", "/admin/inbox-add", t("admin.inbox.add"))}
<h2>${t("admin.admins.heading")}</h2><p class="muted">${t("admin.admins.help")}</p>
${emailList(admins, "/admin/admin-remove", "/admin/admin-add", t("admin.admins.add"), admin)}
<h2>${t("admin.items.heading")}</h2><details><summary>${t("admin.items.add")}</summary><div class="card">${itemForm(null)}</div></details>
${items.map((it) => `<details><summary>${esc(it.name)} <span class="muted">(${it.active ? kindName(it.kind) : t("admin.items.inactive", { kind: it.kind === "supply" ? tPlain("admin.items.supply") : tPlain("admin.items.machine") })})</span></summary><div class="card">${itemForm(it)}</div></details>`).join("")}`;
  return page(tPlain("admin.title"), body, { noindex: true });
}

function slugify(s) {
  return String(s || "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

async function adminAction(request, env, path) {
  const admin = await currentAdmin(request, env);
  if (!admin) return redirect("/admin");
  const form = await request.formData();
  const email = String(form.get("email") || "").trim().toLowerCase();
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  switch (path) {
    case "/admin/handle": {
      const id = parseInt(form.get("id"), 10);
      const note = String(form.get("handled_note") || "").trim().slice(0, 300) || null;
      await env.DB.prepare("UPDATE reports SET status = 'handled', handled_at = ?, handled_by = ?, handled_note = ? WHERE id = ? AND status = 'open'").bind(nowIso(), admin, note, id).run();
      return redirect("/dashboard?ok=1");
    }
    case "/admin/bought": {
      const ids = form.getAll("id").map((x) => parseInt(x, 10)).filter((x) => x > 0);
      const note = String(form.get("handled_note") || "").trim().slice(0, 300) || tPlain("list.boughtNote");
      for (const id of ids) {
        await env.DB.prepare("UPDATE reports SET status = 'handled', handled_at = ?, handled_by = ?, handled_note = ? WHERE id = ? AND status = 'open' AND kind IN ('low','out')").bind(nowIso(), admin, note, id).run();
      }
      return redirect(`/list${ids.length ? `?done=${ids.length}` : ""}`);
    }
    case "/admin/recipient-add":
      if (validEmail) await env.DB.prepare("INSERT OR IGNORE INTO alert_recipients (email) VALUES (?)").bind(email).run();
      return redirect("/admin?ok=1");
    case "/admin/recipient-remove":
      await env.DB.prepare("DELETE FROM alert_recipients WHERE email = ?").bind(email).run();
      return redirect("/admin?ok=1");
    case "/admin/admin-add":
      if (validEmail) await env.DB.prepare("INSERT OR IGNORE INTO admin_emails (email) VALUES (?)").bind(email).run();
      return redirect("/admin?ok=1");
    case "/admin/inbox-add":
      if (validEmail) await env.DB.prepare("INSERT OR IGNORE INTO shop_inbox (email) VALUES (?)").bind(email).run();
      return redirect("/admin?ok=1");
    case "/admin/inbox-remove":
      await env.DB.prepare("DELETE FROM shop_inbox WHERE email = ?").bind(email).run();
      return redirect("/admin?ok=1");
    case "/admin/admin-remove":
      if (email !== admin) await env.DB.prepare("DELETE FROM admin_emails WHERE email = ?").bind(email).run();
      return redirect("/admin?ok=1");
    case "/admin/item": {
      const id = form.get("id") ? parseInt(form.get("id"), 10) : null;
      const name = String(form.get("name") || "").trim().slice(0, 120);
      const kind = form.get("kind") === "supply" ? "supply" : "machine";
      const slug = slugify(form.get("slug") || name);
      if (!name || !slug) return redirect("/admin");
      const vals = [slug, name, kind,
        String(form.get("area") || "").trim() || null,
        String(form.get("make") || "").trim() || null,
        String(form.get("model") || "").trim() || null,
        cleanUrl(form.get("manual_url")), cleanUrl(form.get("info_url")),
        String(form.get("notes") || "").trim() || null,
        cleanUrl(form.get("buy_url")),
        String(form.get("options") || "").split(/\r?\n/).map((o) => o.trim()).filter(Boolean).join("\n") || null,
        form.get("active") ? 1 : 0,
        parseInt(form.get("sort") || "0", 10) || 0];
      if (id) {
        await env.DB.prepare("UPDATE items SET slug=?, name=?, kind=?, area=?, make=?, model=?, manual_url=?, info_url=?, notes=?, buy_url=?, options=?, active=?, sort=? WHERE id=?").bind(...vals, id).run();
      } else {
        await env.DB.prepare("INSERT INTO items (slug, name, kind, area, make, model, manual_url, info_url, notes, buy_url, options, active, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(...vals).run();
      }
      return redirect("/admin?ok=1");
    }
  }
  return redirect("/admin");
}

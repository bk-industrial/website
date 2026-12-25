// BKIA Shop: scan a QR code to report a low supply or a machine problem.
// Cloudflare Worker + D1 (data) + KV (photos) + Email Routing send_email (alerts).
// Served at https://shop.bkindustrial.art. See ../README.md in this folder.
import { EmailMessage } from "cloudflare:email";
import qrcode from "qrcode-generator";

const BASE = "https://shop.bkindustrial.art";
const FROM = "shop-alerts@bkindustrial.art";
// Mail to this address goes to everyone on the shop_inbox list (see the email handler below).
const SHOP_INBOX = "shop@bkindustrial.art";
const SESSION_COOKIE = "bkia_shop_session";
const RATE_LIMIT = 30; // reports or bumps per 10 minutes, shop-wide
const MAX_PHOTO = 8 * 1024 * 1024;

const KIND_LABEL = {
  low: "Running low",
  out: "Out",
  problem: "Problem",
  unsafe: "Unsafe – do not use",
};
const KIND_SENTENCE = {
  low: "is running low",
  out: "is out",
  problem: "has a problem",
  unsafe: "was reported UNSAFE – do not use",
};
const SEVERITY = { low: 1, out: 2, problem: 1, unsafe: 2 };

export default {
  // Email Routing sends shop@bkindustrial.art here; forward it to the shop_inbox list.
  async email(message, env, ctx) {
    const to = await shopInbox(env);
    if (!to.length) {
      message.setReject("No one is set up to receive this address.");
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
      return page("Something went wrong", `<h1>Something went wrong</h1><p>Please try again in a minute.</p><p><a href="/">Back to BKIA Shop</a></p>`, { status: 500 });
    }
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  if (method === "POST" && !sameOrigin(request, url)) {
    return new Response("Forbidden", { status: 403 });
  }

  if (path === "/" && method === "GET") return home(env, url);
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /admin\n", { headers: { "content-type": "text/plain" } });
  if (path === "/dashboard" && method === "GET") return dashboard(request, env);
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

  return page("Not found", `<h1>Not found</h1><p>That page isn't here. <a href="/">Go to BKIA Shop</a>.</p>`, { status: 404 });
}

// ---------- helpers ----------

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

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
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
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

// ---------- layout ----------

const CSS = `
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
nav a{color:var(--ink);font-weight:700;font-size:.9rem;margin-left:1rem}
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
summary{cursor:pointer;font-weight:700}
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
`;

function page(title, body, opts = {}) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · BKIA Shop</title>
<meta name="description" content="Report low supplies or a machine problem at Brooklyn Industrial Arts.">
${opts.noindex ? '<meta name="robots" content="noindex">' : ""}
${opts.refresh ? `<meta http-equiv="refresh" content="${opts.refresh}">` : ""}
<link rel="icon" href="https://bkindustrial.art/images/favicon.png">
<style>${CSS}</style></head><body>
<header class="top"><div class="wrap"><a class="brand" href="/"><span class="mark">BIA</span><span><b>BKIA Shop</b><small>Brooklyn Industrial Arts</small></span></a>
<nav><a href="/">Report</a><a href="/dashboard">Dashboard</a><a href="/finances">Finances</a></nav></div></header>
<main class="wrap">${body}</main>
<footer class="bottom"><div class="wrap"><a href="https://bkindustrial.art">bkindustrial.art</a> · <a href="/qr">QR labels</a> · <a href="/admin">Admin</a></div></footer>
${opts.script ? `<script>${opts.script}</script>` : ""}
</body></html>`;
  return new Response(html, { status: opts.status || 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(opts.headers || {}) } });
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
    if (k === "unsafe") chip = '<span class="chip danger">Do not use</span>';
    else if (k === "out") chip = '<span class="chip warn">Out</span>';
    else if (k) chip = '<span class="chip warn">Reported</span>';
    return `<li data-q="${esc((it.name + " " + (it.area || "") + " " + (it.make || "") + " " + (it.model || "")).toLowerCase())}"><a href="/s/${esc(it.slug)}"><span>${esc(it.name)}${chip}<br><span class="area">${esc(it.area || "")}</span></span><span aria-hidden="true">›</span></a></li>`;
  };
  const machines = items.filter((i) => i.kind === "machine");
  const supplies = items.filter((i) => i.kind === "supply");
  const body = `<h1>See something low or broken?</h1>
<p>Scan the QR code on it, or pick it here. The Shop Manager will be notified.</p>
<input class="search" type="text" id="q" placeholder="Search machines and supplies" aria-label="Search">
<h2>Machines</h2><ul class="items">${machines.map(li).join("")}</ul>
<h2>Supplies</h2><ul class="items">${supplies.map(li).join("")}</ul>
<p style="margin-top:2rem"><a class="btn dark" href="/dashboard">See open reports</a></p>`;
  const script = `document.getElementById('q').addEventListener('input',function(e){var q=e.target.value.trim().toLowerCase();document.querySelectorAll('ul.items li').forEach(function(li){li.style.display=!q||li.dataset.q.indexOf(q)>-1?'':'none'})})`;
  return page("Report a problem", body, { script });
}

async function scanPage(env, slug, url) {
  const item = await getItem(env, slug);
  if (!item) return page("Not found", `<h1>We couldn't find that label</h1><p>It may have been retired. <a href="/">Pick the item from the list</a>.</p>`, { status: 404 });
  const opts = optionsOf(item);
  const open = opts.length ? null : await openReportFor(env, item.id);
  const kind = url.searchParams.get("k");
  const isMachine = item.kind === "machine";
  const allowed = isMachine ? ["problem", "unsafe"] : ["low", "out"];
  const sub = [item.area, [item.make, item.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ");

  let banner = "";
  if (open && open.kind === "unsafe") {
    banner = `<div class="banner danger"><b>Reported unsafe — do not use.</b><br>${esc(ago(open.updated_at))}${open.note ? `<pre style="white-space:pre-wrap;font-family:inherit;margin:.4rem 0 0">${esc(open.note)}</pre>` : ""}</div>`;
  } else if (open) {
    banner = `<div class="banner">Already reported: <b>${esc(KIND_LABEL[open.kind])}</b>, ${esc(ago(open.updated_at))}${open.confirmations > 1 ? ` (${open.confirmations} people)` : ""}. Tapping below adds your +1.</div>`;
  }

  const head = `${banner}<p class="muted" style="margin:0">${esc(isMachine && slug !== "other" ? "Machine" : isMachine ? "Anything else" : "Supply")}</p><h1>${esc(item.name)}</h1>${sub ? `<p class="muted">${esc(sub)}</p>` : ""}`;

  if (opts.length && !isMachine) {
    const openOpts = (await env.DB.prepare("SELECT variant, kind, confirmations, updated_at FROM reports WHERE item_id = ? AND status = 'open'").bind(item.id).all()).results;
    const already = openOpts.length ? `<div class="banner">Already reported: ${openOpts.map((r) => `<b>${esc(r.variant || "unspecified")}</b> ${esc(KIND_LABEL[r.kind].toLowerCase())}`).join(", ")}. Reporting one again adds your +1.</div>` : "";
    const pre = url.searchParams.get("v");
    const body = `${already}<p class="muted" style="margin:0">Supply</p><h1>${esc(item.name)}</h1>${sub ? `<p class="muted">${esc(sub)}</p>` : ""}${item.notes ? `<p class="muted">${linkify(item.notes)}</p>` : ""}
<form method="post" action="/s/${esc(slug)}" enctype="multipart/form-data" id="f">
<label for="variant">Which one?</label>
<select id="variant" name="variant" required><option value="">Choose…</option>${opts.map((o) => `<option${o === pre ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>
<div class="row2" style="margin-top:.8rem"><button class="btn primary" type="submit" name="kind" value="low">Running low</button><button class="btn danger" type="submit" name="kind" value="out">Out</button></div>
<details><summary>Add a note, your name or a photo (optional)</summary>
<label for="note">Anything to add?</label><textarea id="note" name="note" maxlength="1000"></textarea>
<label for="name">Your first name</label><input type="text" id="name" name="name" maxlength="80" autocomplete="given-name">
<label for="photo">Photo</label><input type="file" id="photo" name="photo" accept="image/*" capture="environment">
</details></form>
<p style="margin-top:2rem"><a href="/">Something else?</a> · <a href="/dashboard">Open reports</a></p>`;
    const script = `(function(){var n=document.getElementById('name');try{n.value=localStorage.getItem('bkiaName')||''}catch(e){}
document.getElementById('f').addEventListener('submit',function(){try{localStorage.setItem('bkiaName',n.value)}catch(e){}})})()`;
    return page(item.name, body, { script });
  }

  if (kind && allowed.includes(kind)) {
    const placeholder = isMachine ? "e.g. blade is dull, belt slipping, won't turn on" : "e.g. only one bottle left";
    const body = `${head}
<form method="post" action="/s/${esc(slug)}" enctype="multipart/form-data" id="f">
<input type="hidden" name="kind" value="${esc(kind)}">
<div class="banner" style="margin-top:1rem"><b>${esc(KIND_LABEL[kind])}</b> · <a href="/s/${esc(slug)}">change</a></div>
<button class="btn ${kind === "unsafe" ? "danger" : "primary"}" type="submit">Send now</button>
<p class="muted" style="text-align:center;margin:.2rem 0 1rem">or add details first (optional)</p>
<label for="note">${isMachine ? "What's wrong?" : "Anything to add?"}</label>
<textarea id="note" name="note" maxlength="1000" placeholder="${esc(placeholder)}"></textarea>
<label for="name">Your first name</label>
<input type="text" id="name" name="name" maxlength="80" autocomplete="given-name">
<label for="photo">Photo</label>
<input type="file" id="photo" name="photo" accept="image/*" capture="environment">
<button class="btn ${kind === "unsafe" ? "danger" : "primary"}" type="submit">Send with details</button>
</form>`;
    const script = `(function(){var n=document.getElementById('name');try{n.value=localStorage.getItem('bkiaName')||''}catch(e){}
document.getElementById('f').addEventListener('submit',function(){try{localStorage.setItem('bkiaName',n.value)}catch(e){};var b=this.querySelectorAll('button');setTimeout(function(){b.forEach(function(x){x.disabled=true;x.textContent='Sending…'})},0)})})()`;
    return page(item.name, body, { script });
  }

  let actions;
  if (isMachine) {
    const links = [
      item.manual_url ? `<a class="btn dark" href="${esc(item.manual_url)}" target="_blank" rel="noopener">Manual</a>` : "",
      item.info_url ? `<a class="btn" href="${esc(item.info_url)}" target="_blank" rel="noopener">Safety &amp; how-to</a>` : "",
    ].filter(Boolean);
    actions = `<a class="btn primary" href="/s/${esc(slug)}?k=problem">Report a problem</a>
<a class="btn danger" href="/s/${esc(slug)}?k=unsafe">Unsafe – do not use</a>
${links.length ? `<div class="${links.length === 2 ? "row2" : ""}" style="margin-top:1rem">${links.join("")}</div>` : ""}`;
  } else {
    actions = `<div class="row2"><a class="btn primary" href="/s/${esc(slug)}?k=low">Running low</a><a class="btn danger" href="/s/${esc(slug)}?k=out">Out</a></div>`;
  }
  const notes = item.notes ? `<p class="muted">${linkify(item.notes)}</p>` : "";
  return page(item.name, `${head}${notes}${actions}<p style="margin-top:2rem"><a href="/">Something else?</a> · <a href="/dashboard">Open reports</a></p>`);
}

async function thanks(env, slug, url) {
  const item = await getItem(env, slug, true);
  const bumped = url.searchParams.get("b") === "1";
  const v = url.searchParams.get("v");
  return page("Thanks", `<h1>Thanks!</h1><p>${bumped ? "That was already reported, so we added your +1 and your note." : "The Shop Manager has been notified."}</p>
${v ? `<a class="btn primary" href="/s/${esc(slug)}">Report another ${esc(item ? item.name.toLowerCase() : "one")}</a>` : `<a class="btn" href="/s/${esc(slug)}">Back to ${esc(item ? item.name : "the item")}</a>`}<a class="btn" href="/">Report something else</a>`);
}

async function submitReport(request, env, ctx, slug) {
  const item = await getItem(env, slug);
  if (!item) return page("Not found", `<h1>Not found</h1>`, { status: 404 });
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
    if (!opts.includes(variant)) return redirect(`/s/${slug}`);
  }

  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE updated_at > ?").bind(since).first();
  if (recent.n >= RATE_LIMIT) {
    return page("Try again soon", `<h1>Too many reports right now</h1><p>Please try again in a few minutes, or tell a board member in person.</p><a class="btn" href="/s/${esc(slug)}">Back</a>`, { status: 429 });
  }

  let photoKey = null;
  const file = form.get("photo");
  if (file && typeof file === "object" && file.size > 0) {
    if (file.size > MAX_PHOTO || !String(file.type || "").startsWith("image/")) {
      return page("Photo too large", `<h1>That photo didn't work</h1><p>Photos must be images under 8 MB.</p><a class="btn" href="/s/${esc(slug)}?k=${esc(kind)}">Try again</a>`, { status: 400 });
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
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, { headers: { "content-type": (metadata && metadata.type) || "image/jpeg", "cache-control": "public, max-age=86400" } });
}

async function dashboard(request, env) {
  const admin = await currentAdmin(request, env);
  const open = (await env.DB.prepare("SELECT r.*, i.name AS item_name, i.slug, i.area, i.kind AS item_kind, i.buy_url FROM reports r JOIN items i ON i.id = r.item_id WHERE r.status = 'open' ORDER BY r.updated_at DESC").all()).results;
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const handled = (await env.DB.prepare("SELECT r.*, i.name AS item_name, i.slug, i.kind AS item_kind FROM reports r JOIN items i ON i.id = r.item_id WHERE r.status = 'handled' AND r.handled_at > ? ORDER BY r.handled_at DESC LIMIT 100").bind(since).all()).results;

  const card = (r) => `<div class="card${r.kind === "unsafe" ? " danger" : ""}"><h3><a href="/s/${esc(r.slug)}">${esc(itemLabel(r.item_name, r.variant))}</a> <span class="chip ${r.kind === "unsafe" ? "danger" : "warn"}">${esc(KIND_LABEL[r.kind])}</span></h3>
<div class="meta">${esc(r.area || "")}${r.area ? " · " : ""}reported ${esc(ago(r.created_at))}${r.confirmations > 1 ? ` · ${r.confirmations} reports, latest ${esc(ago(r.updated_at))}` : ""}${r.reporter_name ? ` · by ${esc(r.reporter_name)}` : ""}</div>
${r.note ? `<pre>${esc(r.note)}</pre>` : ""}${r.photo_key ? `<a href="/photo/${esc(r.photo_key)}" target="_blank"><img src="/photo/${esc(r.photo_key)}" alt="Photo sent with this report" loading="lazy"></a>` : ""}
${admin ? `<form method="post" action="/admin/handle" style="margin-top:.6rem"><input type="hidden" name="id" value="${r.id}"><input type="text" name="handled_note" placeholder="Note (optional), e.g. reordered, new blade" maxlength="300"><button class="btn small dark" type="submit">Mark handled</button></form>` : ""}</div>`;

  const groups = [
    ["Unsafe machines", open.filter((r) => r.kind === "unsafe")],
    ["Machine problems", open.filter((r) => r.kind === "problem")],
  ].filter(([, rs]) => rs.length);
  const toBuy = open.filter((r) => r.kind === "out" || r.kind === "low");
  const sorts = new Map((await env.DB.prepare("SELECT id, sort FROM items").all()).results.map((i) => [i.id, i.sort]));
  toBuy.forEach((r) => (r.item_sort = sorts.get(r.item_id) || 0));
  sortToBuy(toBuy);

  const body = `<h1>Shop dashboard</h1>
<p class="muted">${open.length ? `${open.length} open report${open.length === 1 ? "" : "s"}.` : "Nothing open. The shop is in good shape."}${admin ? ` Signed in as ${esc(admin)}.` : " Updates every minute."}</p>
<h2>Shopping list</h2>
${toBuy.length ? `<p><a class="btn dark" href="/list">Open the shopping list (${toBuy.length})</a></p>${shoppingRows(toBuy, false)}` : "<p>Nothing to buy right now.</p>"}
${groups.map(([t, rs]) => `<h2>${t}</h2>${rs.map(card).join("")}`).join("")}
<details><summary>Handled in the last 30 days (${handled.length})</summary>
${handled.map((r) => `<div class="card"><h3>${esc(itemLabel(r.item_name, r.variant))} <span class="chip ok">${r.item_kind === "supply" ? "Bought" : "Handled"}</span></h3><div class="meta">${esc(KIND_LABEL[r.kind])} · handled ${esc(ago(r.handled_at))}${r.handled_by ? ` by ${esc(r.handled_by)}` : ""}</div>${r.handled_note ? `<pre>${esc(r.handled_note)}</pre>` : ""}</div>`).join("") || "<p>None yet.</p>"}
</details>`;
  return page("Dashboard", body, { refresh: admin ? 0 : 60 });
}

function nyDate(iso) {
  return new Date(iso).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
}

function sortToBuy(rows) {
  return rows.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "out" ? -1 : 1) || (a.item_sort - b.item_sort) || String(a.variant || "").localeCompare(String(b.variant || ""), undefined, { numeric: true }));
}

// One line per thing to buy. With checkboxes when an admin is using the shopping list.
function shoppingRows(rows, withChecks) {
  return `<ul class="buy">${rows.map((r) => `<li><label>${withChecks ? `<input type="checkbox" name="id" value="${r.id}">` : ""}<span><b>${esc(itemLabel(r.item_name, r.variant))}</b> <span class="chip ${r.kind === "out" ? "danger" : "warn"}">${r.kind === "out" ? "Out" : "Low"}</span>
<span class="meta">${r.confirmations > 1 ? `${r.confirmations} reports` : "1 report"} · since ${esc(nyDate(r.created_at))}${r.area ? ` · ${esc(r.area)}` : ""}</span>${r.note ? `<span class="meta">${esc(r.note)}</span>` : ""}</span></label>${r.buy_url ? `<a class="btn small" href="${esc(r.buy_url)}" target="_blank" rel="noopener">Buy</a>` : ""}</li>`).join("")}</ul>`;
}

async function shoppingList(request, env, url) {
  const admin = await currentAdmin(request, env);
  const rows = sortToBuy((await env.DB.prepare("SELECT r.*, i.name AS item_name, i.slug, i.area, i.buy_url, i.sort AS item_sort FROM reports r JOIN items i ON i.id = r.item_id WHERE r.status = 'open' AND r.kind IN ('low','out')").all()).results);
  const done = url.searchParams.get("done");
  const body = `${done ? `<div class="banner">Marked ${esc(done)} bought. Thanks!</div>` : ""}<h1>Shopping list</h1>
<p class="muted">${rows.length ? `${rows.length} thing${rows.length === 1 ? "" : "s"} to buy, out of stock first.` : "Nothing to buy right now."}</p>
${!rows.length ? "" : admin ? `<form method="post" action="/admin/bought">${shoppingRows(rows, true)}
<label>Note (optional)<input type="text" name="handled_note" maxlength="300" placeholder="e.g. Home Depot, $42"></label>
<button class="btn primary" type="submit">Mark checked items bought</button></form>` : `${shoppingRows(rows, false)}<p class="muted"><a href="/admin">Sign in</a> to check items off as you buy them.</p>`}
<p><a href="/dashboard">Back to the dashboard</a></p>`;
  return page("Shopping list", body, { noindex: false });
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
    const how = it.kind === "supply" && it.options ? `Scan to report low or out. Pick the ${it.slug === "sandpaper" ? "grit" : it.slug === "screws" ? "size" : "type"}.` : it.kind === "supply" ? "Scan to report low or out" : it.slug === "other" ? "Scan to report any problem in the shop" : "Scan for the manual or to report a problem";
    return `<div class="label"><div class="qr">${svg}</div><div><b>${esc(it.name)}</b><div class="how">${how}</div><div class="tag">BKIA Shop · shop.bkindustrial.art</div></div></div>`;
  };
  const tab = (k, t) => `<a href="/qr?f=${k}" class="${f === k ? "on" : ""}">${t}</a>`;
  const body = `<div class="noprint"><h1>QR labels</h1><p>Print on letter paper, cut along the dashed lines, and tape each label to its machine or bin. Each code opens that item's page.</p>
<p class="tabs">${tab("all", "All")}${tab("machine", "Machines")}${tab("supply", "Supplies")}</p>
<button class="btn dark" onclick="window.print()">Print ${items.length} labels</button></div>
<div class="labels">${items.map(label).join("")}</div>`;
  return page("QR labels", body);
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
    `From: BKIA Shop <${FROM}>`,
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
  const label = itemLabel(r.item_name, r.variant);
  const subject = `BKIA shop: ${label} ${KIND_SENTENCE[r.kind]}`;
  const body = [
    `${label} ${KIND_SENTENCE[r.kind]}.`,
    "",
    r.area ? `Where: ${r.area}` : null,
    `Reported by: ${r.reporter_name || "(no name given)"}`,
    `When: ${nyTime(r.updated_at)}`,
    r.confirmations > 1 ? `Reports so far: ${r.confirmations}` : null,
    r.note ? `Note:\n${r.note}` : null,
    r.photo_key ? `Photo: ${BASE}/photo/${r.photo_key}` : null,
    "",
    r.kind === "low" || r.kind === "out" ? `Shopping list: ${BASE}/list` : `Dashboard: ${BASE}/dashboard`,
    `Item page: ${BASE}/s/${r.slug}`,
    "",
    `You get this because your address is on the BKIA Shop alert list. Change it at ${BASE}/admin`,
  ].filter((l) => l !== null).join("\n");
  // Cloudflare only sends to verified addresses, so mail for shop@ goes straight to its forward list,
  // with shop@ in the To header.
  const sent = new Set();
  for (const to of recipients) {
    const targets = to === SHOP_INBOX ? await shopInbox(env) : [to];
    for (const t of targets) {
      if (sent.has(t)) continue;
      sent.add(t);
      await sendMail(env, t, subject, body, to);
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
  const msg = page("Check your email", `<h1>Check your email</h1><p>If that address is a BKIA Shop admin, a sign-in link is on its way. It works for 20 minutes.</p><p><a href="/admin">Back</a></p>`, { noindex: true });
  if (!email) return msg;
  const admin = await env.DB.prepare("SELECT email FROM admin_emails WHERE email = ?").bind(email).first();
  if (!admin) return msg;
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ? AND expires_at > ?").bind(email, Date.now() + 15 * 60 * 1000).first();
  if (recent.n >= 3) return msg;
  const token = randomToken();
  await env.DB.prepare("INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?,?,?)").bind(await sha256hex(token), email, Date.now() + 20 * 60 * 1000).run();
  ctx.waitUntil(sendMail(env, email, "Sign in to BKIA Shop", `Open this link to sign in to BKIA Shop admin. It works for 20 minutes.\n\n${BASE}/admin/verify?t=${token}\n\nIf you didn't ask for this, ignore this email.`));
  return msg;
}

function adminVerifyForm(url) {
  const t = url.searchParams.get("t") || "";
  return page("Sign in", `<h1>Sign in to BKIA Shop</h1><form method="post" action="/admin/verify"><input type="hidden" name="t" value="${esc(t)}"><button class="btn primary" type="submit">Sign in</button></form>`, { noindex: true });
}

async function adminVerify(request, env) {
  const form = await request.formData();
  const t = String(form.get("t") || "");
  if (!/^[a-f0-9]{64}$/.test(t)) return redirect("/admin?e=1");
  const h = await sha256hex(t);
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

async function adminPage(request, env, url) {
  const admin = await currentAdmin(request, env);
  if (!admin) {
    const err = url.searchParams.get("e") ? `<div class="banner danger">That sign-in link expired or was already used. Ask for a new one.</div>` : "";
    return page("Admin", `${err}<h1>Admin sign-in</h1><p>Enter your email and we'll send you a sign-in link.</p>
<form method="post" action="/admin/login"><label for="email">Email</label><input type="email" id="email" name="email" required autocomplete="email"><button class="btn primary" type="submit">Email me a link</button></form>`, { noindex: true });
  }
  const items = (await env.DB.prepare("SELECT * FROM items ORDER BY active DESC, sort, name").all()).results;
  const recips = (await env.DB.prepare("SELECT email FROM alert_recipients ORDER BY email").all()).results;
  const admins = (await env.DB.prepare("SELECT email FROM admin_emails ORDER BY email").all()).results;
  const inbox = await shopInbox(env);
  const saved = url.searchParams.get("ok") ? `<div class="banner">Saved.</div>` : "";
  const field = (it, k, label, type = "text") => `<label>${label}<input type="${type}" name="${k}" value="${esc(it ? it[k] ?? "" : "")}"></label>`;
  const itemForm = (it) => `<form method="post" action="/admin/item">${it ? `<input type="hidden" name="id" value="${it.id}">` : ""}
${field(it, "name", "Name")}${field(it, "slug", "Label code (part of the QR link; changing it breaks printed labels)")}
<label>Kind<select name="kind"><option value="machine"${it && it.kind === "machine" ? " selected" : ""}>Machine</option><option value="supply"${it && it.kind === "supply" ? " selected" : ""}>Supply</option></select></label>
${field(it, "area", "Area")}${field(it, "make", "Make")}${field(it, "model", "Model")}${field(it, "buy_url", "Where to buy (link)", "url")}<label>Choices people pick from, one per line (e.g. sizes or grits)<textarea name="options">${esc(it ? it.options ?? "" : "")}</textarea></label>${field(it, "manual_url", "Manual link", "url")}${field(it, "info_url", "Safety & how-to link", "url")}
<label>Notes<textarea name="notes">${esc(it ? it.notes ?? "" : "")}</textarea></label>${field(it, "sort", "Sort order", "number")}
<label><input type="checkbox" name="active" value="1"${!it || it.active ? " checked" : ""}> Active (shows in lists and QR sheet)</label>
<button class="btn small dark" type="submit">${it ? "Save" : "Add item"}</button>${it ? ` <a class="btn small" href="/qr?slug=${esc(it.slug)}">Print label</a>` : ""}</form>`;
  const body = `${saved}<h1>Admin</h1><p class="muted">Signed in as ${esc(admin)}. <form method="post" action="/admin/logout" style="display:inline"><button class="btn small" type="submit">Sign out</button></form></p>
<p><a href="/list">Shopping list</a> (check off what you bought) · <a href="/dashboard">Dashboard</a> (mark machine problems handled) · <a href="/qr">Print QR labels</a></p>
<h2>Alert emails</h2><p class="muted">Every new report emails these addresses. An address must be verified in BKIA's Cloudflare Email Routing before it receives mail.</p>
<table class="admin">${recips.map((r) => `<tr><td>${esc(r.email)}</td><td><form method="post" action="/admin/recipient-remove"><input type="hidden" name="email" value="${esc(r.email)}"><button class="btn small" type="submit">Remove</button></form></td></tr>`).join("")}</table>
<form method="post" action="/admin/recipient-add"><label>Add an alert email<input type="email" name="email" required></label><button class="btn small dark" type="submit">Add</button></form>
<h2>${SHOP_INBOX}</h2><p class="muted">Mail to ${SHOP_INBOX}, including shop alerts sent there, goes to these addresses. Each must be verified in BKIA's Cloudflare Email Routing.</p>
<table class="admin">${inbox.map((e) => `<tr><td>${esc(e)}</td><td><form method="post" action="/admin/inbox-remove"><input type="hidden" name="email" value="${esc(e)}"><button class="btn small" type="submit">Remove</button></form></td></tr>`).join("")}</table>
<form method="post" action="/admin/inbox-add"><label>Add an address<input type="email" name="email" required></label><button class="btn small dark" type="submit">Add</button></form>
<h2>Admins</h2><p class="muted">Admins sign in with an emailed link, so they also need a verified address.</p>
<table class="admin">${admins.map((r) => `<tr><td>${esc(r.email)}</td><td>${r.email === admin ? "you" : `<form method="post" action="/admin/admin-remove"><input type="hidden" name="email" value="${esc(r.email)}"><button class="btn small" type="submit">Remove</button></form>`}</td></tr>`).join("")}</table>
<form method="post" action="/admin/admin-add"><label>Add an admin<input type="email" name="email" required></label><button class="btn small dark" type="submit">Add</button></form>
<h2>Items</h2><details><summary>Add an item</summary><div class="card">${itemForm(null)}</div></details>
${items.map((it) => `<details><summary>${esc(it.name)} <span class="muted">(${esc(it.kind)}${it.active ? "" : ", inactive"})</span></summary><div class="card">${itemForm(it)}</div></details>`).join("")}`;
  return page("Admin", body, { noindex: true });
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
      return redirect("/dashboard");
    }
    case "/admin/bought": {
      const ids = form.getAll("id").map((x) => parseInt(x, 10)).filter((x) => x > 0);
      const note = String(form.get("handled_note") || "").trim().slice(0, 300) || "Bought";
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

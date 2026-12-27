// Records: a change history (audit_log), downloads for admins (CSV, JSON, a zip with receipts) and nightly
// backups to their own KV namespace. A backup and the JSON download share one format, so either can be
// restored into a fresh database (see docs/backups.md and tools/restore.mjs).
// Privacy: everything here stays in D1, KV or the admin's own download. Logs carry counts only.
import { esc, nowIso, nyDate, nyTime, redirect, sameOrigin, form, layout, table, money, toCents } from "./lib.js";
import { t, plain, tGroup } from "./text.js";

export const FORMAT = "bkia-finances-backup";
export const VERSION = 1;
// Parents before children so a restore never trips a foreign key. Sign-in tokens and sessions are left out:
// they're secrets and expire within days anyway.
export const TABLES = ["members", "expenses", "expense_files", "expected", "ledger", "member_invoices", "sheet_rows",
  "imports", "staged_imports", "settings", "admin_emails", "mail_failures", "audit_log", "fund_review"];
const PAGE = 500;
const KEEP_DAILY = 35;        // days of nightly backups kept; the one from the 1st of each month is kept for good
const BACKUP_HOUR = 3;        // New York time
const errName = (e) => (e && e.name ? e.name : "error");

// ---------------------------------------------------------------- change history
// One row per change: who (an admin's email, "auto" for the app's own approvals, "system" for scheduled work),
// what kind of change, what it touched ("expense:12", "member:3") and the details as JSON. Never blocks the change.
export async function audit(env, actor, action, target, detail) {
  try {
    await env.DB.prepare("INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)")
      .bind(nowIso(), String(actor || "system").slice(0, 200), action, target == null ? null : String(target),
        detail == null ? null : JSON.stringify(detail).slice(0, 8000)).run();
  } catch (e) { console.log("audit write failed", errName(e)); }
}

// The fields that differ between two rows, as { field: [before, after] }.
export function changes(before, after, fields) {
  const out = {};
  for (const f of fields || Object.keys(after || {})) {
    const a = before ? before[f] ?? null : null, b = after ? after[f] ?? null : null;
    const norm = (v) => (v === true ? 1 : v === false ? 0 : v);
    const same = typeof a === "object" || typeof b === "object" ? JSON.stringify(a) === JSON.stringify(b) : String(norm(a)) === String(norm(b));
    if (!same) out[f] = [a, b];
  }
  return out;
}

// ---------------------------------------------------------------- snapshot (backup and JSON download)
async function columns(env, name) {
  return (await env.DB.prepare(`PRAGMA table_info(${name})`).all()).results.map((c) => c.name);
}
export async function snapshot(env) {
  const tables = {}, counts = {};
  for (const name of TABLES) {
    const cols = await columns(env, name);
    if (!cols.length) continue; // a table this copy of the app doesn't have yet
    const rows = [];
    for (let off = 0; ; off += PAGE) {
      const r = (await env.DB.prepare(`SELECT * FROM ${name} ORDER BY rowid LIMIT ? OFFSET ?`).bind(PAGE, off).all()).results;
      rows.push(...r.map((x) => ({ ...x })));
      if (r.length < PAGE) break;
    }
    tables[name] = { columns: cols, rows };
    counts[name] = rows.length;
  }
  return { format: FORMAT, version: VERSION, taken_at: nowIso(), counts, tables };
}

// Statements that load a snapshot into an empty database built from schema.sql. Used by tools/restore.mjs and the tests.
export function restoreStatements(snap) {
  if (!snap || snap.format !== FORMAT) throw new Error("not a finances backup");
  const out = [];
  for (const name of TABLES) {
    const tb = snap.tables[name];
    if (!tb) continue;
    for (const row of tb.rows) {
      const cols = tb.columns.filter((c) => c in row);
      out.push({ sql: `INSERT INTO ${name} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, params: cols.map((c) => row[c]) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- CSV
// Plain CSV. Text that starts like a formula gets a leading apostrophe so a spreadsheet shows it as text.
export function csv(columns, rows) {
  const cell = (v) => {
    if (v === null || v === undefined) return "";
    if (typeof v === "number") return String(v);
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map(cell).join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------- zip (stored, no compression; receipts are already compressed)
const CRC = (() => { const tb = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; tb[n] = c >>> 0; } return tb; })();
export function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
export function zip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1);
  const dosDate = ((now.getUTCFullYear() - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate();
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = f.data instanceof Uint8Array ? f.data : enc.encode(String(f.data));
    const crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true); h.setUint32(14, crc, true);
    h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), name, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(e.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of all) { out.set(p, o); o += p.length; }
  return out;
}

const safeName = (s) => String(s || "").replace(/[^\w.\-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "file";

async function receiptFiles(env, kv = env.RECEIPTS) {
  const rows = (await env.DB.prepare("SELECT id, expense_id, kv_key, filename FROM expense_files ORDER BY id").all()).results;
  const out = [];
  let missing = 0;
  for (const r of rows) {
    const buf = await kv.get(r.kv_key, "arrayBuffer");
    if (!buf) { missing++; continue; }
    out.push({ name: `receipts/expense-${r.expense_id}/${r.id}-${safeName(r.filename)}`, data: new Uint8Array(buf) });
  }
  return { files: out, missing };
}

// ---------------------------------------------------------------- downloads
const stamp = () => nyDate().replace(/-/g, "");
function download(body, type, filename) {
  return new Response(body, { headers: { "content-type": type, "content-disposition": `attachment; filename="${filename}"`, "cache-control": "private, no-store", "x-robots-tag": "noindex" } });
}
const readMe = () => plain("records.zip_readme");

export async function exportAll(env) {
  const snap = await snapshot(env);
  const { files, missing } = await receiptFiles(env);
  const entries = [
    { name: "README.txt", data: readMe() },
    { name: "backup.json", data: JSON.stringify(snap) },
    ...Object.entries(snap.tables).map(([n, tb]) => ({ name: `csv/${n}.csv`, data: csv(tb.columns, tb.rows) })),
    ...files,
  ];
  if (missing) console.log("export: receipt files missing", missing);
  return zip(entries);
}

// ---------------------------------------------------------------- nightly backup
const snapKey = (day) => `snap/${day}.json`;

export async function runBackup(env, { force = false } = {}) {
  if (!env.BACKUPS) return { skipped: "no_store" };
  const day = nyDate();
  if (!force && (await env.BACKUPS.get(snapKey(day))) !== null) return { skipped: "done" };
  const snap = await snapshot(env);
  const json = JSON.stringify(snap);
  await env.BACKUPS.put(snapKey(day), json, { metadata: { taken_at: snap.taken_at, bytes: json.length, counts: snap.counts } });
  // Receipts never change once stored, so each one is copied over once.
  let copied = 0;
  const have = new Set((await listAll(env.BACKUPS, "receipt/")).map((k) => k.name));
  for (const r of (await env.DB.prepare("SELECT kv_key FROM expense_files").all()).results) {
    if (have.has(r.kv_key)) continue;
    const { value, metadata } = await env.RECEIPTS.getWithMetadata(r.kv_key, "arrayBuffer");
    if (!value) continue;
    await env.BACKUPS.put(r.kv_key, value, { metadata });
    copied++;
  }
  // Keep the last KEEP_DAILY days, plus every 1st of the month.
  const cutoff = new Date(Date.now() - KEEP_DAILY * 86400000).toISOString().slice(0, 10);
  let pruned = 0;
  for (const k of await listAll(env.BACKUPS, "snap/")) {
    const d = k.name.slice(5, 15);
    if (d < cutoff && !d.endsWith("-01")) { await env.BACKUPS.delete(k.name); pruned++; }
  }
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('last_backup_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(snap.taken_at).run();
  console.log("backup done", "rows", Object.values(snap.counts).reduce((a, b) => a + b, 0), "receipts copied", copied, "pruned", pruned);
  return { day, counts: snap.counts, copied, pruned };
}

async function listAll(kv, prefix) {
  const out = [];
  let cursor;
  do {
    const r = await kv.list({ prefix, cursor });
    out.push(...r.keys);
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return out;
}

// Called from the 15-minute cron: one backup a night, at BACKUP_HOUR New York time or the first run after it.
export async function maybeBackup(env, now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(now));
  if (hour < BACKUP_HOUR) return { skipped: "early" };
  return runBackup(env);
}

// ---------------------------------------------------------------- settings: automatic approval
export const AUTO_DEFAULT_CENTS = 10000;
export async function autoApproveSettings(env) {
  const rows = new Map((await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('auto_approve','auto_approve_max_cents')").all()).results.map((r) => [r.key, r.value]));
  const raw = rows.get("auto_approve_max_cents");
  const max = raw != null && /^\d+$/.test(String(raw).trim()) ? Number(raw) : AUTO_DEFAULT_CENTS;
  return { on: rows.get("auto_approve") !== "0", max };
}
async function saveAutoApprove(request, env, user) {
  if (!sameOrigin(request)) return new Response(plain("errors.forbidden"), { status: 403 });
  const f = await form(request);
  const before = await autoApproveSettings(env);
  const on = f.on === "1";
  const max = toCents(f.max);
  if (max === null || max < 0 || max > 1_000_000) return redirect("/expenses?auto=bad");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('auto_approve', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(on ? "1" : "0"),
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('auto_approve_max_cents', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(max)),
  ]);
  const diff = changes({ on: before.on, max_cents: before.max }, { on, max_cents: max });
  if (Object.keys(diff).length) await audit(env, user.email, "auto_approve_changed", "settings", diff);
  return redirect("/expenses?auto=saved");
}
export function autoApproveForm(cfg, msg) {
  const banner = msg === "saved" ? `<div class="banner">${t("records.auto_saved")}</div>` : msg === "bad" ? `<div class="banner danger">${t("records.auto_bad")}</div>` : "";
  return `${banner}<details><summary>${t("records.auto_change")}</summary>
<form method="post" action="/settings/auto-approve" class="inline">
<label class="check"><input type="checkbox" name="on" value="1"${cfg.on ? " checked" : ""}> ${t("records.auto_on_label")}</label>
<label>${t("records.auto_max_label")}<br><input type="text" inputmode="decimal" name="max" value="${esc((cfg.max / 100).toFixed(2))}" required></label>
<button class="btn small dark" type="submit">${t("records.auto_save")}</button></form>
<p class="muted">${t("records.auto_help")}</p></details>`;
}

// ---------------------------------------------------------------- pages
function actionLabel(a) {
  const m = tGroup("records.actions");
  return m[a] || a;
}
function describe(detail) {
  if (!detail) return "";
  let d;
  try { d = JSON.parse(detail); } catch { return esc(detail); }
  if (d && typeof d === "object" && !Array.isArray(d)) {
    return Object.entries(d).map(([k, v]) => Array.isArray(v) && v.length === 2
      ? `<b>${esc(k)}</b> ${esc(fmt(k, v[0]))} → ${esc(fmt(k, v[1]))}`
      : `<b>${esc(k)}</b> ${esc(fmt(k, v))}`).join("<br>");
  }
  return esc(JSON.stringify(d));
}
const fmt = (k, v) => v === null || v === undefined || v === "" ? plain("records.blank") : /cents$/.test(k) && typeof v === "number" ? money(v) : typeof v === "object" ? JSON.stringify(v) : String(v);

function targetLink(target) {
  const m = /^(expense|ledger|member|invoice):(.+)$/.exec(target || "");
  if (!m) return esc(target || "");
  const href = { expense: `/expenses/${m[2]}`, ledger: `/ledger/${m[2]}`, member: `/members/${m[2]}`, invoice: `/invoices/${m[2]}` }[m[1]];
  return `<a href="${esc(href)}">${esc(target)}</a>`;
}

async function historyPage(env, user, url) {
  const target = url.searchParams.get("target") || "";
  const before = Number(url.searchParams.get("before")) || null;
  const where = [], args = [];
  if (target) { where.push("target = ?"); args.push(target); }
  if (before) { where.push("id < ?"); args.push(before); }
  const rows = (await env.DB.prepare(`SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT 101`).bind(...args).all()).results;
  const more = rows.length > 100;
  const shown = rows.slice(0, 100);
  const list = shown.length ? table(`<tr><th>${t("records.col_when")}</th><th>${t("records.col_who")}</th><th>${t("records.col_what")}</th><th>${t("records.col_item")}</th><th>${t("records.col_details")}</th></tr>${shown.map((r) =>
    `<tr><td>${esc(nyTime(r.at))}</td><td>${esc(r.actor === "auto" ? plain("records.actor_auto") : r.actor === "system" ? plain("records.actor_system") : r.actor)}</td><td>${esc(actionLabel(r.action))}</td><td>${targetLink(r.target)}</td><td>${describe(r.detail)}</td></tr>`).join("")}`)
    : `<p class="muted">${t("records.history_empty")}</p>`;
  const q = (extra) => `/admin/history?${new URLSearchParams({ ...(target ? { target } : {}), ...extra })}`;
  const body = `<p class="back"><a href="/admin">${t("common.back_to", { page: plain("admin.title") })}</a></p>
<h1>${t("records.history_title")}</h1>
${target ? `<p>${t("records.history_for", { item: target })} <a href="/admin/history">${t("records.history_all")}</a></p>` : `<p class="muted">${t("records.history_help")}</p>`}
${list}${more ? `<p><a class="btn small" href="${esc(q({ before: String(shown[shown.length - 1].id) }))}">${t("records.older")}</a></p>` : ""}`;
  return layout(plain("records.history_title"), body, user, { wide: true });
}

// The block on /admin: downloads, backups and a link to the history.
export async function recordsSection(env) {
  const last = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_backup_at'").first())?.value || null;
  let snaps = [];
  if (env.BACKUPS) {
    try { snaps = (await listAll(env.BACKUPS, "snap/")).map((k) => k.name.slice(5, 15)).sort().reverse().slice(0, 7); } catch (e) { console.log("backup list failed", errName(e)); }
  }
  const stale = !!last && Date.now() - Date.parse(last) > 36 * 3600000;
  const names = tGroup("records.tables");
  const opts = TABLES.map((n) => `<option value="${n}">${esc(names[n] || n)}</option>`).join("");
  return `<h2>${t("records.heading")}</h2>
<p><a class="btn dark" href="/admin/export.zip">${t("records.download_all")}</a></p>
<p class="muted">${t("records.download_all_help")}</p>
<form method="get" action="/admin/export.csv" class="inline"><label>${t("records.one_table")}<br><select name="table">${opts}</select></label><button class="btn small" type="submit">${t("records.csv")}</button></form>
<p><a href="/admin/history">${t("records.history_link")}</a></p>
<h3>${t("records.backups")}</h3>
${stale ? `<div class="banner danger">${t("records.backup_stale")}</div>` : ""}
<p class="muted">${last ? t("records.backup_last", { time: nyTime(last) }) : t("records.backup_none")} ${t("records.backup_help")}</p>
${snaps.length ? `<ul>${snaps.map((d) => `<li><a href="/admin/backups/${d}.json">${esc(d)}</a></li>`).join("")}</ul>` : ""}
<form method="post" action="/admin/backup"><button class="btn small" type="submit">${t("records.backup_now")}</button></form>`;
}

// Routes: GET /admin/history, /admin/export.zip, /admin/export.json, /admin/export.csv?table=, /admin/backups/<day>.json;
// POST /admin/backup, /settings/auto-approve. Admins only (the caller checks).
export async function recordsRoute(request, env, user, path) {
  const method = request.method;
  if (method === "GET") {
    if (path === "/admin/history") return historyPage(env, user, new URL(request.url));
    if (path === "/admin/export.zip") {
      await audit(env, user.email, "export_zip", null, null);
      return download(await exportAll(env), "application/zip", `bkia-finances-${stamp()}.zip`);
    }
    if (path === "/admin/export.json") {
      await audit(env, user.email, "export_json", null, null);
      return download(JSON.stringify(await snapshot(env), null, 1), "application/json", `bkia-finances-${stamp()}.json`);
    }
    if (path === "/admin/export.csv") {
      const name = new URL(request.url).searchParams.get("table");
      if (!TABLES.includes(name)) return redirect("/admin");
      const cols = await columns(env, name);
      const rows = (await env.DB.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()).results;
      await audit(env, user.email, "export_csv", name, null);
      return download(csv(cols, rows), "text/csv; charset=utf-8", `bkia-${name}-${stamp()}.csv`);
    }
    const m = /^\/admin\/backups\/(\d{4}-\d{2}-\d{2})\.json$/.exec(path);
    if (m && env.BACKUPS) {
      const v = await env.BACKUPS.get(snapKey(m[1]));
      if (v === null) return null;
      await audit(env, user.email, "export_backup", m[1], null);
      return download(v, "application/json", `bkia-finances-backup-${m[1]}.json`);
    }
  } else if (method === "POST") {
    if (path === "/admin/backup") {
      if (!sameOrigin(request)) return new Response(plain("errors.forbidden"), { status: 403 });
      await runBackup(env, { force: true });
      await audit(env, user.email, "backup_manual", null, null);
      return redirect("/admin?m=backup");
    }
    if (path === "/settings/auto-approve") return saveAutoApprove(request, env, user);
  }
  return null;
}

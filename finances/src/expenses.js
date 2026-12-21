// BKIA Finances — expenses: receipts forwarded to expenses@ or uploaded, review queue, member balance pages.
// Gabe's rule: reimbursable = shop projects and operating expenses only. Approved expenses credit what the
// member owes (ledger kind 'expense', account 'member_paid', source_ref 'expense:<id>').
// Privacy: never log names, emails, amounts or mail content. Only counts and error class names.
import {
  esc, money, toCents, nowIso, nyDate, periodOf, addMonths, periodLabel, validPeriod, validDate,
  randomToken, redirect, sameOrigin, form, memberByEmail, layout,
} from "./lib.js";
import { recomputeInvoices } from "./invoices.js";

export const RAW_CAP = 10 * 1024 * 1024;
export const FILE_CAP = 8 * 1024 * 1024;
export const MAX_FILES = 5;
const BODY_TEXT_CAP = 20000;
export const CATEGORIES = { shop_project: "Shop project", operating: "Operating", other: "Other / not reimbursable" };

// ---------------------------------------------------------------- settings
async function getSetting(env, key) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return r ? r.value : null;
}
async function autoApproveConfig(env) {
  const on = (await getSetting(env, "auto_approve")) !== "0";
  const maxRaw = await getSetting(env, "auto_approve_max_cents");
  const max = maxRaw !== null && /^\d+$/.test(String(maxRaw).trim()) ? Number(maxRaw) : 50000;
  return { on, max };
}

// ---------------------------------------------------------------- byte / text helpers
function bytesToBinary(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return s;
}
function binaryToBytes(s) {
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 0xff;
  return u8;
}
function decodeCharset(bin, charset) {
  const bytes = binaryToBytes(bin);
  let label = String(charset || "utf-8").trim().toLowerCase().replace(/^"|"$/g, "");
  if (!label || label === "us-ascii" || label === "ascii") label = "utf-8";
  try { return new TextDecoder(label, { fatal: false }).decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); }
}
function b64decode(s) {
  const clean = String(s).replace(/[^A-Za-z0-9+/]/g, "");
  const padded = clean + "===".slice((clean.length + 3) % 4);
  try { return atob(padded.length % 4 === 0 ? padded : clean.slice(0, clean.length - (clean.length % 4))); } catch { return ""; }
}
function qpDecode(s) {
  return String(s).replace(/[ \t]+(\r?\n)/g, "$1").replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

// RFC 2047 encoded words in headers (=?utf-8?B?...?= / =?iso-8859-1?Q?...?=).
const raw8 = (s) => (/[\x80-\xff]/.test(s) && !/[^\x00-\xff]/.test(s) ? decodeCharset(s, "utf-8") : s);
export function decodeWords(v, rawBytes = true) {
  if (!v) return "";
  // Raw 8-bit header bytes (binary string) are almost always utf-8.
  let s = rawBytes ? raw8(String(v)) : String(v);
  s = s.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?[^?]+\?[bBqQ]\?)/g, "$1");
  return s.replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bBqQ])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    const bin = enc.toUpperCase() === "B" ? b64decode(txt) : txt.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    return decodeCharset(bin, cs);
  });
}

// ---------------------------------------------------------------- MIME parsing
function splitHead(bin) {
  const m = /\r?\n\r?\n/.exec(bin);
  if (!m) return { head: bin, body: "" };
  return { head: bin.slice(0, m.index), body: bin.slice(m.index + m[0].length) };
}
export function parseHeaders(head) {
  const map = new Map();
  const unfolded = String(head).replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(k)) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(line.slice(i + 1).trim());
  }
  return map;
}
const h1 = (headers, k) => (headers.get(k) || [])[0] || "";

// "type/sub; a=b; c=\"d;e\"" -> { value, params } with RFC 2231 support.
export function parseParams(v) {
  const s = String(v || "");
  const parts = [];
  let cur = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' && s[i - 1] !== "\\") q = !q;
    if (c === ";" && !q) { parts.push(cur); cur = ""; } else cur += c;
  }
  parts.push(cur);
  const value = parts.shift().trim().toLowerCase();
  const params = {}, star = {};
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i < 0) continue;
    const k = p.slice(0, i).trim().toLowerCase();
    let val = p.slice(i + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) val = val.slice(1, -1).replace(/\\(.)/g, "$1");
    const m = /^([^*]+)\*(\d+)?(\*)?$/.exec(k);
    if (m) { (star[m[1]] ||= []).push({ n: Number(m[2] || 0), enc: !!m[3] || (!m[2] && k.endsWith("*")), val }); continue; }
    params[k] = raw8(val);
  }
  for (const [k, segs] of Object.entries(star)) {
    segs.sort((a, b) => a.n - b.n);
    let charset = "utf-8", bin = "";
    segs.forEach((sg, idx) => {
      let v = sg.val;
      if (sg.enc) {
        if (idx === 0) { const mm = /^([^']*)'[^']*'(.*)$/.exec(v); if (mm) { charset = mm[1] || charset; v = mm[2]; } }
        v = v.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      }
      bin += v;
    });
    params[k] = decodeCharset(bin, charset);
  }
  return { value, params };
}

// Parse a binary-string MIME entity into a tree.
export function parseMime(bin, depth = 0) {
  const { head, body } = splitHead(bin);
  const headers = parseHeaders(head);
  const ct = parseParams(h1(headers, "content-type") || "text/plain; charset=us-ascii");
  if (!ct.value.includes("/")) ct.value = "text/plain";
  const disp = parseParams(h1(headers, "content-disposition"));
  const cte = h1(headers, "content-transfer-encoding").toLowerCase().trim();
  const node = { headers, type: ct.value, params: ct.params, disposition: disp.value, dispParams: disp.params, children: [], message: null, data: "" };
  if (depth > 10) return node;
  if (ct.value.startsWith("multipart/") && ct.params.boundary) {
    const b = ct.params.boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|\\r?\\n)--${b}(--)?[ \\t]*(?=\\r?\\n|$)`, "g");
    const marks = [];
    let m;
    while ((m = re.exec(body))) { marks.push({ start: m.index, end: m.index + m[0].length, close: !!m[2] }); if (m[0].length === 0) re.lastIndex++; }
    for (let i = 0; i < marks.length; i++) {
      if (marks[i].close) break;
      const endAt = i + 1 < marks.length ? marks[i + 1].start : body.length;
      const chunk = body.slice(marks[i].end, endAt).replace(/^\r?\n/, "");
      if (chunk.trim()) node.children.push(parseMime(chunk, depth + 1));
    }
    if (!marks.length) node.data = body;
    return node;
  }
  let data = body;
  if (cte === "base64") data = b64decode(body);
  else if (cte === "quoted-printable") data = qpDecode(body);
  if (ct.value === "message/rfc822" || ct.value === "message/global") {
    node.message = parseMime(data, depth + 1);
    return node;
  }
  node.data = data;
  return node;
}

function filenameOf(n) {
  return decodeWords(n.dispParams.filename || n.params.name || "", false).replace(/[\\/\x00-\x1f]/g, "_").slice(0, 200);
}

// Flatten into { texts:[{type,text}], files:[...], nested:[messages] }.
function collect(node, out, inAlt = false) {
  if (node.message) {
    out.nested.push(node.message);
    collect(node.message, out);
    return;
  }
  if (node.type.startsWith("multipart/")) {
    if (node.type === "multipart/alternative") {
      const plain = node.children.find((c) => c.type === "text/plain" && c.disposition !== "attachment");
      const html = node.children.find((c) => c.type === "text/html" && c.disposition !== "attachment");
      const others = node.children.filter((c) => c !== plain && c !== html);
      if (plain) collect(plain, out, true); else if (html) collect(html, out, true);
      // keep the html too (stripped) for amounts that only show in the html version
      if (plain && html) out.altHtml.push(decodeCharset(html.data, html.params.charset));
      for (const c of others) collect(c, out, true);
      return;
    }
    for (const c of node.children) collect(c, out, inAlt);
    return;
  }
  const name = filenameOf(node);
  const isText = (node.type === "text/plain" || node.type === "text/html") && node.disposition !== "attachment" && !name;
  if (isText) {
    const t = decodeCharset(node.data, node.params.charset);
    out.texts.push(node.type === "text/html" ? htmlToText(t) : t);
    return;
  }
  out.files.push({
    filename: name, contentType: guessType(node.type, name), disposition: node.disposition,
    cid: h1(node.headers, "content-id"), bytes: node.data.length, data: node.data,
  });
}
function guessType(type, name) {
  const ext = (String(name).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1];
  const byExt = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif" };
  if ((type === "application/octet-stream" || !type) && byExt[ext]) return byExt[ext];
  return type || "application/octet-stream";
}

export function htmlToText(html) {
  let s = String(html);
  s = s.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, " ");
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h[1-6]|table|section|header|footer|blockquote)\s*>/gi, "\n").replace(/<(td|th)\b[^>]*>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ");
  const named = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", dollar: "$", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', middot: "·", bull: "•", hellip: "…", copy: "©", reg: "®", trade: "™", zwnj: "", zwj: "" };
  s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return " "; } }
    return named[e.toLowerCase()] ?? m;
  });
  s = s.replace(/[\u200b-\u200d\ufeff\u00ad]/g, "");
  return s.split(/\r?\n/).map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim()).filter((l, i, a) => l || (i > 0 && a[i - 1])).join("\n").trim();
}

// ---------------------------------------------------------------- addresses, auth, extraction
export function parseAddress(v) {
  const s = decodeWords(String(v || "")).trim();
  let m = /^(.*)<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(s);
  if (m) return { name: m[1].trim().replace(/^"|"$/g, "").replace(/\\"/g, '"').trim(), address: m[2].toLowerCase() };
  m = /([^\s<>"(),;:]+@[^\s<>"(),;:]+)/.exec(s);
  if (m) return { name: s.replace(m[1], "").replace(/[()"<>]/g, "").trim(), address: m[1].toLowerCase() };
  return { name: s, address: "" };
}
function domainOf(addr) { return String(addr || "").split("@")[1]?.toLowerCase().replace(/\.$/, "") || ""; }
function shortDomain(d) {
  const p = String(d).split(".").filter(Boolean);
  if (p.length <= 2) return p.join(".");
  const sld = p[p.length - 2];
  return (["co", "com", "org", "net", "ac", "gov"].includes(sld) && p.length >= 3 ? p.slice(-3) : p.slice(-2)).join(".");
}
function alignedDomain(d, fromDomain) {
  d = String(d || "").toLowerCase().replace(/\.$/, "");
  return !!d && (fromDomain === d || fromDomain.endsWith("." + d));
}

// Only the topmost Authentication-Results header is trusted: receivers prepend theirs, so anything below
// it could have been written by the sender.
export function senderVerified(headers, fromAddress) {
  const fromDomain = domainOf(fromAddress);
  if (!fromDomain) return false;
  const ar = (headers.get("authentication-results") || [])[0];
  if (!ar) return false;
  const items = ar.split(";").slice(1).map((x) => x.trim().toLowerCase());
  for (const it of items) {
    let m = /^dmarc\s*=\s*pass\b(.*)$/.exec(it);
    if (m) {
      const hf = /header\.from\s*=\s*([^\s;()]+)/.exec(m[1]);
      if (!hf || alignedDomain(hf[1], fromDomain) || hf[1] === fromDomain) return true;
    }
    m = /^dkim\s*=\s*pass\b(.*)$/.exec(it);
    if (m) {
      const d = /header\.(?:d|i)\s*=\s*@?([^\s;()]+)/.exec(m[1]);
      if (d && alignedDomain(d[1].replace(/^.*@/, ""), fromDomain)) return true;
    }
  }
  return false;
}

const MONEY_RE = /(?:US\$|USD\s*\$?|\$)\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!\d)|(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?!\d)(?:\s*USD)?/g;
function moneyIn(line) {
  const out = [];
  for (const m of String(line).matchAll(MONEY_RE)) {
    const whole = (m[1] ?? m[3]).replace(/,/g, "");
    const frac = (m[2] ?? m[4] ?? "0").padEnd(2, "0");
    const c = Number(whole) * 100 + Number(frac);
    if (Number.isFinite(c) && c > 0 && c < 10_000_000) out.push({ cents: c, dollar: m[1] !== undefined });
  }
  return out;
}
const STRONG = /grand\s*total|order\s*total|total\s*charged|amount\s*charged|amount\s*paid|payment\s*total|total\s*paid|invoice\s*total|total\s*due|amount\s*due|balance\s*due|total\s*amount|charged\s*to/i;
const WEAK = /\btotal\b|\bamount\b/i;
const NOT_TOTAL = /sub-?\s?total|saving|discount|you saved|refund|points|reward|\btax(es)?\b|shipping|gift card balance/i;

// Returns { cents, guessed } or null. Takes the largest "total"; falls back to a single distinct $ amount.
export function extractAmount(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.replace(/^[>\s]+/, "").trim());
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const strong = STRONG.test(l);
    if (!strong && !(WEAK.test(l) && !NOT_TOTAL.test(l))) continue;
    let found = moneyIn(l);
    for (let j = i + 1; !found.length && j <= i + 2 && j < lines.length; j++) {
      if (!lines[j]) continue;
      if (/^[^a-z]*$/i.test(lines[j]) || /^(us\$|usd)/i.test(lines[j])) found = moneyIn(lines[j]);
      break;
    }
    for (const f of found) if (!best || f.cents > best) best = f.cents;
  }
  if (best) return { cents: best, guessed: false };
  const all = new Set();
  for (const l of lines) for (const f of moneyIn(l)) if (f.dollar) all.add(f.cents);
  if (all.size === 1) return { cents: [...all][0], guessed: true };
  return null;
}

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
export function parseLooseDate(s) {
  if (!s) return null;
  const t = String(s).replace(/\s+at\s+/i, " ").replace(/\(.*?\)/g, " ").trim();
  let m = /(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return okDate(`${m[1]}-${m[2]}-${m[3]}`);
  // With an explicit zone/offset, convert to New York; otherwise take the calendar date as written.
  if (/\d{1,2}:\d{2}.*([+-]\d{4}|\b(?:GMT|UTC|EST|EDT|CST|CDT|MST|MDT|PST|PDT)\b|Z\b)/i.test(t)) {
    const ms = Date.parse(t.replace(/\b(EST|EDT|CST|CDT|MST|MDT|PST|PDT)\b/i, (z) => ({ EST: "-0500", EDT: "-0400", CST: "-0600", CDT: "-0500", MST: "-0700", MDT: "-0600", PST: "-0800", PDT: "-0700" })[z.toUpperCase()]));
    if (Number.isFinite(ms)) { const d = nyDate(new Date(ms)); if (okDate(d)) return d; }
  }
  m = /\b([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i.exec(t);
  if (m && MONTHS.includes(m[1].toLowerCase())) return okDate(`${m[3]}-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`);
  m = /\b(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})\b/i.exec(t);
  if (m && MONTHS.includes(m[2].toLowerCase())) return okDate(`${m[3]}-${String(MONTHS.indexOf(m[2].toLowerCase()) + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`);
  m = /\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/.exec(t);
  if (m) return okDate(`${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`);
  const ms = Date.parse(t);
  if (Number.isFinite(ms)) { const d = new Date(ms).toISOString().slice(0, 10); if (okDate(d)) return d; }
  return null;
}
function okDate(d) {
  if (!validDate(d)) return null;
  const y = Number(d.slice(0, 4)), mo = Number(d.slice(5, 7)), da = Number(d.slice(8, 10));
  return y >= 2020 && y <= 2100 && mo >= 1 && mo <= 12 && da >= 1 && da <= 31 ? d : null;
}

const FWD_MARK = /(-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message:|-{2,}\s*Original Message\s*-{2,}|^\s*>?\s*-{5,}\s*$)/im;
function forwardBlock(text) {
  const m = FWD_MARK.exec(text);
  const start = m ? m.index + m[0].length : 0;
  const lines = text.slice(start).split(/\r?\n/).slice(0, m ? 20 : 60);
  const res = {};
  for (const raw of lines) {
    const l = raw.replace(/^[>\s*]+/, "").replace(/\*/g, "");
    let mm;
    if (!res.from && (mm = /^From:\s*(.+)$/i.exec(l))) res.from = mm[1].trim();
    else if (!res.date && (mm = /^(?:Date|Sent):\s*(.+)$/i.exec(l))) res.date = mm[1].trim();
    else if (!res.subject && (mm = /^Subject:\s*(.+)$/i.exec(l))) res.subject = mm[1].trim();
  }
  return m || res.from ? res : {};
}
function cleanSubject(s) { return String(s || "").replace(/^\s*((re|fwd?|fw|tr|wg)\s*:\s*)+/i, "").trim(); }

const KW = {
  shop: ["lumber", "plywood", "mdf", "screws?", "glue", "titebond", "epoxy", "blades?", "drill bits?", "router bits?", "bits? set", "filament", "sandpaper", "sanding", "abrasives?", "hardware", "mcmaster", "home ?depot", "lowe'?s", "amazon", "locks?", "lockset", "hinges?", "bolts?", "clamps?", "coolant", "chiller", "laser", "cnc", "router", "saw", "drill", "weld(?:ing|er)?", "argon", "tools?", "omtech", "rockler", "woodcraft", "harbor freight", "uline", "paint", "dust collect(?:or|ion)", "filters?", "vacuum", "bandsaw", "lathe", "acrylic", "steel", "aluminum", "wood", "plywood", "sheet goods", "fasteners?", "anchors?", "tape"],
  ops: ["internet", "verizon", "spectrum", "optimum", "trash", "garbage", "bags", "cleaning", "cleaner", "paper towels?", "toilet paper", "soap", "janitorial", "electric(?:ity)?", "con ?ed(?:ison)?", "utilit(?:y|ies)", "first aid", "extinguishers?", "light bulbs?", "bulbs", "batteries", "mop", "broom"],
  personal: ["restaurant", "doordash", "grubhub", "uber ?eats", "seamless", "uber", "lyft", "netflix", "spotify", "hulu", "flights?", "airlines?", "hotel", "airbnb", "clothing", "apparel", "pharmacy", "cvs", "walgreens", "grocer(?:y|ies)", "whole foods", "trader joe'?s", "wine", "liquor", "beer", "cocktails?", "movie", "concert", "ticketmaster", "salon", "\\bspa\\b"],
};
const kwRe = (list) => new RegExp(`\\b(?:${list.join("|")})\\b`, "gi");
const KW_RE = { shop: kwRe(KW.shop), ops: kwRe(KW.ops), personal: kwRe(KW.personal) };
const hits = (re, s) => (String(s).match(re) || []).length;

// -> { category, personal }
export function guessCategory(headline, body = "") {
  const head = String(headline || "");
  const text = head + "\n" + String(body || "").slice(0, 4000);
  const p = hits(KW_RE.personal, head), pb = hits(KW_RE.personal, text);
  const s = hits(KW_RE.shop, text), o = hits(KW_RE.ops, text);
  if (p > 0 || (pb > 0 && s + o === 0)) return { category: "other", personal: true };
  if (s + o === 0) return { category: "other", personal: false };
  return { category: o > s ? "operating" : "shop_project", personal: false };
}

// Everything we need from one raw message (binary string).
export function analyzeMessage(bin) {
  const root = parseMime(bin);
  const out = { texts: [], files: [], nested: [], altHtml: [] };
  collect(root, out);
  const from = parseAddress(h1(root.headers, "from"));
  const subject = decodeWords(h1(root.headers, "subject")).slice(0, 300);
  const text = out.texts.join("\n\n").replace(/\r\n/g, "\n");
  const fwd = forwardBlock(text);
  const nested = out.nested[0];
  let vendor = "", dateStr = null;
  if (nested) {
    const nf = parseAddress(h1(nested.headers, "from"));
    vendor = nf.name || shortDomain(domainOf(nf.address));
    dateStr = parseLooseDate(h1(nested.headers, "date"));
  }
  if (!vendor && fwd.from) { const f = parseAddress(fwd.from); vendor = f.name || shortDomain(domainOf(f.address)); }
  if (!dateStr && fwd.date) dateStr = parseLooseDate(fwd.date);
  if (!dateStr) {
    const m = /(?:order(?:ed)?\s*(?:date|placed)?|purchase\s*date|date\s*of\s*purchase|invoice\s*date|receipt\s*date|transaction\s*date)\s*:?\s*([^\n]{6,40})/i.exec(text);
    if (m) dateStr = parseLooseDate(m[1]);
  }
  if (!dateStr) dateStr = parseLooseDate(h1(root.headers, "date"));
  const nestedSubject = nested ? decodeWords(h1(nested.headers, "subject")) : "";
  const description = cleanSubject(subject) || cleanSubject(nestedSubject) || cleanSubject(fwd.subject) || "";
  if (!vendor) vendor = description;
  let amount = extractAmount(text);
  if (!amount || amount.guessed) {
    const alt = extractAmount(out.altHtml.map(htmlToText).join("\n"));
    if (alt && (!amount || !alt.guessed)) amount = alt;
  }
  const cat = guessCategory(`${subject}\n${vendor}\n${nestedSubject}`, text);
  return {
    headers: root.headers, from, subject, text, vendor: vendor.slice(0, 120), purchaseDate: dateStr,
    description: description.slice(0, 300), amount, category: cat.category, personal: cat.personal, files: out.files,
  };
}

function storableFiles(files) {
  const ok = files.filter((f) => {
    const t = f.contentType;
    if (f.bytes > FILE_CAP || f.bytes === 0) return false;
    if (t === "application/pdf") return true;
    if (!t.startsWith("image/")) return false;
    // skip logos/spacers embedded in html receipts
    if (f.disposition === "attachment") return true;
    return !!f.filename && f.bytes >= 20 * 1024;
  });
  return { keep: ok.slice(0, MAX_FILES), dropped: files.length - Math.min(ok.length, MAX_FILES) };
}

// ---------------------------------------------------------------- decisions, ledger
export async function creditPeriod(env, purchaseDate) {
  let p = validDate(purchaseDate) ? periodOf(purchaseDate) : periodOf(nyDate());
  for (let i = 0; i < 60; i++) {
    const r = await env.DB.prepare("SELECT status FROM member_invoices WHERE period = ?").bind(p).first();
    if (!r || r.status === "computed") return p;
    p = addMonths(p, 1);
  }
  return p;
}

export async function decide(env, { memberId, verified, cents, guessed, category, personal }) {
  const reasons = [];
  if (!memberId) reasons.push("unknown sender");
  if (!verified) reasons.push("sender not verified");
  if (!cents) reasons.push("no amount found");
  else if (guessed) reasons.push("amount guessed, please check");
  if (personal) reasons.push("looks personal");
  else if (!["shop_project", "operating"].includes(category)) reasons.push("looks unrelated");
  const cfg = await autoApproveConfig(env);
  if (cents && cents > cfg.max) reasons.push(`over the auto-approve limit (${money(cfg.max)})`);
  if (!cfg.on) reasons.push("auto-approve is off");
  return reasons.length ? { status: "review", reason: reasons.join("; ") } : { status: "approved", reason: null };
}

async function recomputeIfOpen(env, periods) {
  for (const p of new Set(periods.filter(Boolean))) {
    try {
      const r = await env.DB.prepare("SELECT status FROM member_invoices WHERE period = ?").bind(p).first();
      if (r && r.status === "computed") await recomputeInvoices(env, p);
    } catch (e) { console.log("invoice recompute failed", e && e.name ? e.name : "error"); }
  }
}

// Approve (or re-approve with edits): writes the ledger credit.
export async function approveExpense(env, id, { by, memberId, cents, category, period, purchaseDate, vendor, note } = {}) {
  const e = await env.DB.prepare("SELECT * FROM expenses WHERE id = ?").bind(id).first();
  if (!e) throw new Error("no such expense");
  const mid = memberId ?? e.member_id;
  const c = cents ?? e.cents;
  const cat = category ?? e.category;
  const date = validDate(purchaseDate) ? purchaseDate : validDate(e.purchase_date) ? e.purchase_date : nyDate();
  const p = validPeriod(period) ? period : await creditPeriod(env, date);
  if (!mid || !c || c <= 0) throw new Error("member and amount are required");
  const old = await env.DB.prepare("SELECT period FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).first();
  await env.DB.prepare(`UPDATE expenses SET member_id = ?, cents = ?, category = ?, period = ?, purchase_date = ?, vendor = ?, status = 'approved',
      decided_by = ?, decided_at = ?, decision_note = COALESCE(?, decision_note) WHERE id = ?`)
    .bind(mid, c, cat, p, date, vendor ?? e.vendor, by || "auto", nowIso(), note || null, id).run();
  const desc = [CATEGORIES[cat] || cat, e.description].filter(Boolean).join(": ").slice(0, 300);
  await env.DB.prepare(`INSERT INTO ledger (txn_date, period, kind, member_id, counterparty, cents, account, source, source_ref, confidence, expense_id, note)
      VALUES (?, ?, 'expense', ?, ?, ?, 'member_paid', 'receipt', ?, 'confirmed', ?, ?)
      ON CONFLICT(source_ref) DO UPDATE SET txn_date = excluded.txn_date, period = excluded.period, member_id = excluded.member_id,
        counterparty = excluded.counterparty, cents = excluded.cents, note = excluded.note, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
    .bind(date, p, mid, (vendor ?? e.vendor) || null, c, `expense:${id}`, id, desc).run();
  await recomputeIfOpen(env, [p, old?.period]);
  return p;
}
export async function rejectExpense(env, id, { by, note } = {}) {
  const old = await env.DB.prepare("SELECT period FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).first();
  await env.DB.prepare("DELETE FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).run();
  await env.DB.prepare("UPDATE expenses SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").bind(by || null, nowIso(), note || null, id).run();
  await recomputeIfOpen(env, [old?.period]);
}
async function reopenExpense(env, id) {
  const old = await env.DB.prepare("SELECT period FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).first();
  await env.DB.prepare("DELETE FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).run();
  await env.DB.prepare("UPDATE expenses SET status = 'review', review_reason = COALESCE(review_reason, 'reopened'), decided_by = NULL, decided_at = NULL WHERE id = ?").bind(id).run();
  await recomputeIfOpen(env, [old?.period]);
}

async function storeFile(env, expenseId, { filename, contentType, bytes }) {
  const key = `receipt/${expenseId}/${randomToken().slice(0, 32)}`;
  await env.RECEIPTS.put(key, bytes, { metadata: { expense_id: expenseId, filename: filename || "", content_type: contentType } });
  await env.DB.prepare("INSERT INTO expense_files (expense_id, kv_key, filename, content_type, bytes) VALUES (?, ?, ?, ?, ?)")
    .bind(expenseId, key, filename || null, contentType, bytes.byteLength ?? bytes.length).run();
}

// ---------------------------------------------------------------- inbound mail
async function readRaw(message, cap) {
  if (typeof message.rawSize === "number" && message.rawSize > cap) return null;
  const raw = message.raw;
  if (typeof raw === "string") return raw.length > cap ? null : raw; // tests may pass a string
  if (raw instanceof Uint8Array) return raw.length > cap ? null : bytesToBinary(raw);
  const reader = raw.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { try { await reader.cancel(); } catch {} return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.byteLength; }
  return bytesToBinary(all);
}

export async function handleExpenseEmail(message, env, ctx) {
  let bin = null;
  try {
    bin = await readRaw(message, RAW_CAP);
    if (bin === null) {
      try { message.setReject("Message too large (10 MB max)."); } catch {}
      return;
    }
    const a = analyzeMessage(bin);
    const fromAddr = a.from.address || String(message.from || "").toLowerCase();
    const verified = senderVerified(a.headers, fromAddr);
    const member = await memberByEmail(env, fromAddr);
    const cents = a.amount ? a.amount.cents : null;
    const d = await decide(env, { memberId: member?.id, verified, cents, guessed: a.amount?.guessed, category: a.category, personal: a.personal });
    const { keep, dropped } = storableFiles(a.files);
    let reason = d.reason;
    if (dropped > 0 && keep.length < MAX_FILES && a.files.some((f) => f.bytes > FILE_CAP)) reason = [reason, "a file was over 8 MB and was not kept"].filter(Boolean).join("; ");
    const r = await env.DB.prepare(`INSERT INTO expenses (member_id, submitted_via, from_email, sender_verified, subject, vendor, description, purchase_date, cents, category, status, review_reason, body_text)
        VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, 'review', ?, ?)`)
      .bind(member?.id ?? null, fromAddr || null, verified ? 1 : 0, a.subject || null, a.vendor || null, a.description || null, a.purchaseDate, cents, a.category, reason, a.text.slice(0, BODY_TEXT_CAP)).run();
    const id = r.meta.last_row_id;
    for (const f of keep) {
      try { await storeFile(env, id, { filename: f.filename, contentType: f.contentType, bytes: binaryToBytes(f.data) }); }
      catch (e) { console.log("receipt file store failed", e && e.name ? e.name : "error"); }
    }
    if (d.status === "approved") await approveExpense(env, id, { by: "auto" });
    console.log("expense email stored", d.status, "files", keep.length);
  } catch (e) {
    console.log("expense email failed", e && e.name ? e.name : "error");
    try {
      const txt = bin ? bin.slice(0, BODY_TEXT_CAP).replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "") : "";
      await env.DB.prepare("INSERT INTO expenses (submitted_via, from_email, status, review_reason, body_text) VALUES ('email', ?, 'review', ?, ?)")
        .bind(String(message?.from || "").toLowerCase().slice(0, 200) || null, `internal error (${e && e.name ? e.name : "error"}) while reading this mail`, txt).run();
    } catch { /* nothing more we can do */ }
  }
}

// ---------------------------------------------------------------- balances
// owed = the member's invoice charge for the period if computed, else expected; paid = dues + dues_offset;
// credits = approved expenses (minus reimbursements paid out to them) credited to the period.
export async function memberBalance(env, memberId, uptoPeriod) {
  const db = env.DB;
  const exp = (await db.prepare("SELECT period, cents FROM expected WHERE member_id = ? ORDER BY period").bind(memberId).all()).results;
  const led = (await db.prepare(`SELECT period, kind, SUM(cents) AS c FROM ledger WHERE member_id = ? AND kind IN ('dues','dues_offset','expense','reimbursement') GROUP BY period, kind`).bind(memberId).all()).results;
  const invs = (await db.prepare("SELECT period, lines_json, status FROM member_invoices ORDER BY period").all()).results;
  const invLine = new Map();
  for (const inv of invs) {
    try {
      const l = (JSON.parse(inv.lines_json).members || []).find((x) => x.member_id === memberId);
      if (l) invLine.set(inv.period, { ...l, status: inv.status });
    } catch {}
  }
  const expMap = new Map(exp.map((r) => [r.period, r.cents]));
  const periods = new Set([...expMap.keys(), ...invLine.keys(), ...led.map((r) => r.period)]);
  let start = exp.length ? exp[0].period : [...periods].sort()[0];
  if (!start) return { rows: [], balance: 0 };
  let end = uptoPeriod && validPeriod(uptoPeriod) ? uptoPeriod : [...periods].sort().pop();
  if (end < start) return { rows: [], balance: 0 };
  const sums = new Map();
  for (const r of led) { const k = `${r.period}|${r.kind}`; sums.set(k, (sums.get(k) || 0) + Number(r.c || 0)); }
  const g = (p, k) => sums.get(`${p}|${k}`) || 0;
  const rows = [];
  let bal = 0, p = start;
  for (let i = 0; i < 600 && p <= end; i++, p = addMonths(p, 1)) {
    const inv = invLine.get(p);
    const owed = inv ? Number(inv.charge_cents || 0) : (expMap.get(p) ?? 0);
    const paid = g(p, "dues") + g(p, "dues_offset");
    const credits = g(p, "expense") - g(p, "reimbursement");
    bal += owed - paid - credits;
    rows.push({ period: p, owed, paid, credits, balance: bal, invoiced: !!inv, source: inv ? "invoice" : expMap.has(p) ? "expected" : "none" });
  }
  return { rows, balance: bal };
}

// ---------------------------------------------------------------- pages
const badge = (cls, t) => `<span class="badge ${cls}">${esc(t)}</span>`;
function statusBadge(s) { return s === "approved" ? badge("ok", "approved") : s === "rejected" ? badge("bad", "rejected") : badge("warn", "needs review"); }
const forbidden = (user) => layout("Not allowed", `<h1>Not allowed</h1><p>You can only see your own expenses.</p>`, user, { status: 403 });

async function filesFor(env, ids) {
  const map = new Map();
  if (!ids.length) return map;
  const rows = (await env.DB.prepare(`SELECT id, expense_id, filename, content_type, bytes FROM expense_files WHERE expense_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`).bind(...ids).all()).results;
  for (const r of rows) { if (!map.has(r.expense_id)) map.set(r.expense_id, []); map.get(r.expense_id).push(r); }
  return map;
}
const fileLinks = (fs) => (fs || []).map((f) => `<a href="/files/${f.id}">${esc(f.filename || (f.content_type === "application/pdf" ? "receipt.pdf" : "receipt"))}</a>`).join(", ");

async function membersList(env) {
  return (await env.DB.prepare("SELECT id, name, short, status FROM members ORDER BY sort, name").all()).results;
}
function memberSelect(members, selected, name = "member_id") {
  return `<select name="${name}" required><option value="">— choose —</option>${members.map((m) => `<option value="${m.id}"${m.id === selected ? " selected" : ""}>${esc(m.name)}${m.status === "left" ? " (left)" : ""}</option>`).join("")}</select>`;
}
function catSelect(sel, includeOther = true) {
  return `<select name="category">${Object.entries(CATEGORIES).filter(([k]) => includeOther || k !== "other").map(([k, v]) => `<option value="${k}"${k === sel ? " selected" : ""}>${esc(v)}</option>`).join("")}</select>`;
}

async function mePage(env, user, url) {
  let memberId = user.memberId;
  if (user.role === "admin") {
    memberId = Number(url.searchParams.get("member")) || null;
    if (!memberId) {
      const ms = await membersList(env);
      return layout("Member view", `<h1>Member view</h1><p class="muted">Admins have no balance of their own here. Preview what a member sees:</p>
<form method="get" action="/me">${memberSelect(ms, null, "member")}<button class="btn small" type="submit">Show</button></form>`, user);
    }
  }
  const m = await env.DB.prepare("SELECT id, name, status, pays_by FROM members WHERE id = ?").bind(memberId).first();
  if (!m) return layout("Not found", "<h1>Not found</h1>", user, { status: 404 });
  const bal = await memberBalance(env, m.id);
  const inv = await latestInvoiceLine(env, m.id);
  const rows = bal.rows.slice().reverse().map((r) => `<tr><td>${esc(periodLabel(r.period))}</td><td class="n">${money(r.owed)}${r.invoiced ? "" : ` <small class="muted">expected</small>`}</td><td class="n">${money(r.paid)}</td><td class="n">${r.credits ? money(r.credits) : ""}</td><td class="n">${money(r.balance)}</td></tr>`).join("");
  const balTxt = bal.balance > 0 ? `You owe <b>${money(bal.balance)}</b>` : bal.balance < 0 ? `You have a credit of <b>${money(-bal.balance)}</b>` : "You're all square";
  const invHtml = inv ? `<div class="card"><h3>Your ${esc(periodLabel(inv.period))} invoice: ${money(Math.max(0, inv.due_cents))}</h3>
<div class="meta">${esc(inv.explain || "")}</div></div>` : "";
  const ach = m.pays_by === "direct_ach" ? `<p class="muted">You pay by direct bank transfer; those payments may show up here later than you made them.</p>` : "";
  return layout("My balance", `<h1>${user.role === "admin" ? esc(m.name) : "My balance"}</h1>
<p style="font-size:1.3rem">${balTxt}.</p>${ach}${invHtml}
<p><a class="btn small" href="/me/expenses/new">Submit an expense</a> <span class="muted">or forward the receipt to expenses@bkindustrial.art from your member email.</span></p>
<h2>By month</h2>
<table class="t"><tr><th>Month</th><th class="n">Owed</th><th class="n">Paid</th><th class="n">Expense credits</th><th class="n">Balance</th></tr>${rows || `<tr><td colspan="5" class="muted">Nothing yet.</td></tr>`}</table>
<p class="muted">Balance above zero means you owe; below zero is a credit toward next month.</p>`, user);
}

async function latestInvoiceLine(env, memberId) {
  const invs = (await env.DB.prepare("SELECT period, lines_json FROM member_invoices ORDER BY period DESC LIMIT 6").all()).results;
  for (const inv of invs) {
    try { const l = (JSON.parse(inv.lines_json).members || []).find((x) => x.member_id === memberId); if (l) return { ...l, period: inv.period }; } catch {}
  }
  return null;
}

async function myExpenses(env, user, url) {
  const rows = (await env.DB.prepare("SELECT * FROM expenses WHERE member_id = ? ORDER BY created_at DESC, id DESC LIMIT 200").bind(user.memberId).all()).results;
  const files = await filesFor(env, rows.map((r) => r.id));
  const msg = url.searchParams.get("ok") === "1" ? `<div class="banner">Thanks — your expense was recorded.</div>` : "";
  const list = rows.map((e) => `<tr><td>${esc(e.purchase_date || e.created_at.slice(0, 10))}</td><td>${esc(e.vendor || "")}<br><small class="muted">${esc(e.description || "")}</small></td><td class="n">${e.cents ? money(e.cents) : "?"}</td><td>${statusBadge(e.status)}${e.status === "approved" && e.period ? `<br><small>credits ${esc(periodLabel(e.period))}</small>` : ""}${e.status === "rejected" && e.decision_note ? `<br><small>${esc(e.decision_note)}</small>` : ""}</td><td>${fileLinks(files.get(e.id))}</td></tr>`).join("");
  return layout("My expenses", `${msg}<h1>My expenses</h1>
<p><a class="btn primary" href="/me/expenses/new">Submit an expense</a></p>
<p class="muted">You can also forward a receipt to <b>expenses@bkindustrial.art</b> from your member email. Shop projects and operating expenses are reimbursed as a credit on your next invoice.</p>
<table class="t"><tr><th>Date</th><th>What</th><th class="n">Amount</th><th>Status</th><th>Receipt</th></tr>${list || `<tr><td colspan="5" class="muted">No expenses yet.</td></tr>`}</table>`, user);
}

function uploadForm(user, { action, members = null, err = "", v = {} } = {}) {
  return `${err ? `<div class="banner danger">${esc(err)}</div>` : ""}
<form method="post" action="${action}" enctype="multipart/form-data">
${members ? `<label>Member</label>${memberSelect(members, Number(v.member_id) || null)}` : ""}
<label>Amount ($)</label><input type="text" name="amount" inputmode="decimal" required value="${esc(v.amount || "")}">
<label>Date of purchase</label><input type="text" name="date" placeholder="YYYY-MM-DD" value="${esc(v.date || nyDate())}">
<label>Where (store or vendor)</label><input type="text" name="vendor" required maxlength="120" value="${esc(v.vendor || "")}">
<label>What it was for</label><input type="text" name="description" required maxlength="300" value="${esc(v.description || "")}">
<label>Category</label>${catSelect(v.category || "shop_project", !!members)}
${members ? `<label>Credit month (optional, YYYY-MM)</label><input type="text" name="period" value="${esc(v.period || "")}">` : ""}
<label>Receipt (PDF or photo, 8 MB max)</label><input type="file" name="file" accept="application/pdf,image/*"${members ? "" : " required"}>
<button class="btn primary" type="submit">Submit</button></form>`;
}

async function readUpload(request) {
  const f = await request.formData();
  const o = {};
  let file = null;
  for (const [k, v] of f.entries()) {
    if (typeof v === "string") o[k] = v.trim();
    else if (k === "file" && v && v.size > 0) file = v;
  }
  return { o, file };
}
function validateFile(file) {
  if (!file) return null;
  const t = guessType(file.type || "", file.name || "");
  if (!(t === "application/pdf" || t.startsWith("image/"))) return "The receipt must be a PDF or a photo.";
  if (file.size > FILE_CAP) return "The receipt file is over 8 MB.";
  return null;
}

async function submitUpload(request, env, user, asAdmin) {
  if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
  const { o, file } = await readUpload(request);
  const members = asAdmin ? await membersList(env) : null;
  const cents = toCents(o.amount);
  const date = parseLooseDate(o.date) || null;
  const cat = CATEGORIES[o.category] ? o.category : "shop_project";
  let err = "";
  if (!cents || cents <= 0 || cents > 10_000_000) err = "Enter the amount, like 42.50.";
  else if (o.date && !date) err = "Use a date like 2026-12-07.";
  else if (!o.vendor || !o.description) err = "Say where it's from and what it was for.";
  else if (!asAdmin && !file) err = "Attach the receipt.";
  else err = validateFile(file) || "";
  let memberId = user.memberId;
  if (asAdmin) {
    memberId = Number(o.member_id) || null;
    if (!err && !members.find((m) => m.id === memberId)) err = "Choose a member.";
    if (!err && o.period && !validPeriod(o.period)) err = "Credit month must look like 2026-12.";
  }
  if (err) return layout(asAdmin ? "Record an expense" : "Submit an expense", `<h1>${asAdmin ? "Record an expense" : "Submit an expense"}</h1>${uploadForm(user, { action: asAdmin ? "/expenses/new" : "/me/expenses", members, err, v: o })}`, user, { status: 400 });
  const guess = guessCategory(`${o.vendor}\n${o.description}`);
  const category = asAdmin ? cat : (cat === "other" ? "other" : cat);
  const r = await env.DB.prepare(`INSERT INTO expenses (member_id, submitted_via, from_email, sender_verified, subject, vendor, description, purchase_date, cents, category, status)
      VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, 'review')`)
    .bind(memberId, asAdmin ? "admin" : "upload", user.email, o.vendor.slice(0, 120), o.description.slice(0, 300), date || nyDate(), cents, category).run();
  const id = r.meta.last_row_id;
  if (file) {
    try { await storeFile(env, id, { filename: String(file.name || "").replace(/[\\/\x00-\x1f]/g, "_").slice(0, 200), contentType: guessType(file.type || "", file.name || ""), bytes: new Uint8Array(await file.arrayBuffer()) }); }
    catch (e) { console.log("receipt upload store failed", e && e.name ? e.name : "error"); }
  }
  if (asAdmin) {
    await approveExpense(env, id, { by: user.email, period: o.period || undefined });
    return redirect(`/expenses/${id}`);
  }
  const d = await decide(env, { memberId, verified: true, cents, guessed: false, category, personal: guess.personal });
  await env.DB.prepare("UPDATE expenses SET review_reason = ? WHERE id = ?").bind(d.reason, id).run();
  if (d.status === "approved") await approveExpense(env, id, { by: "auto" });
  return redirect("/me/expenses?ok=1");
}

async function serveFile(env, user, id) {
  const f = await env.DB.prepare("SELECT f.*, e.member_id FROM expense_files f JOIN expenses e ON e.id = f.expense_id WHERE f.id = ?").bind(id).first();
  if (!f) return layout("Not found", "<h1>Not found</h1>", user, { status: 404 });
  if (!(user.role === "admin" || (user.memberId && f.member_id === user.memberId))) return forbidden(user);
  const v = await env.RECEIPTS.get(f.kv_key, "arrayBuffer");
  if (!v) return layout("Not found", "<h1>File not found</h1>", user, { status: 404 });
  const safe = f.content_type === "application/pdf" || /^image\/(jpeg|png|gif|webp|heic|heif)$/.test(f.content_type || "");
  const name = String(f.filename || "receipt").replace(/[^\w.\- ]+/g, "_").slice(0, 100);
  return new Response(v, {
    headers: {
      "content-type": safe ? f.content_type : "application/octet-stream",
      "content-disposition": `${safe ? "inline" : "attachment"}; filename="${name}"`,
      "cache-control": "private, no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
      // browsers refuse to render PDFs in a sandboxed document, so only images get the sandbox
      ...(f.content_type === "application/pdf" ? {} : { "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" }),
    },
  });
}

function decisionForms(e, members, suggestedPeriod) {
  const approve = `<form method="post" action="/expenses/${e.id}/approve">
<div class="row2"><div><label>Member</label>${memberSelect(members, e.member_id)}</div><div><label>Amount ($)</label><input type="text" name="amount" value="${e.cents ? (e.cents / 100).toFixed(2) : ""}" required></div></div>
<div class="row2"><div><label>Category</label>${catSelect(e.category || "shop_project")}</div><div><label>Credit month</label><input type="text" name="period" value="${esc(e.period || suggestedPeriod)}"></div></div>
<div class="row2"><div><label>Purchase date</label><input type="text" name="date" value="${esc(e.purchase_date || "")}"></div><div><label>Vendor</label><input type="text" name="vendor" value="${esc(e.vendor || "")}"></div></div>
<button class="btn small primary" type="submit">${e.status === "approved" ? "Save changes" : "Approve"}</button></form>`;
  const reject = e.status === "rejected" ? "" : `<form method="post" action="/expenses/${e.id}/reject" onsubmit="return confirm('Reject this expense?')"><label>Reason (shown to the member)</label><input type="text" name="note" maxlength="300"><button class="btn small danger" type="submit">Reject</button></form>`;
  const reopen = e.status !== "review" ? `<form method="post" action="/expenses/${e.id}/reopen"><button class="btn small" type="submit">Back to review</button></form>` : "";
  return approve + reject + reopen;
}

function expenseCard(e, files, members, memberName, suggested) {
  return `<div class="card${e.status === "review" ? "" : ""}" id="e${e.id}"><h3><a href="/expenses/${e.id}">#${e.id}</a> ${esc(e.vendor || e.subject || "Expense")} — ${e.cents ? money(e.cents) : "no amount"} ${statusBadge(e.status)}</h3>
<div class="meta">${esc(memberName || "unknown sender")}${e.from_email ? ` · ${esc(e.from_email)}` : ""} · ${esc(e.submitted_via)}${e.sender_verified ? " · verified" : " · <b>not verified</b>"} · ${esc(e.purchase_date || "")} · ${esc(CATEGORIES[e.category] || e.category || "")}</div>
${e.review_reason && e.status === "review" ? `<p>${badge("warn", e.review_reason)}</p>` : ""}
${e.description ? `<p>${esc(e.description)}</p>` : ""}${files ? `<p>Receipt: ${fileLinks(files)}</p>` : ""}
${e.body_text ? `<details><summary>Mail text</summary><pre>${esc(e.body_text.slice(0, 6000))}</pre></details>` : ""}
${decisionForms(e, members, suggested)}</div>`;
}

async function adminExpenses(env, user, url) {
  const members = await membersList(env);
  const names = new Map(members.map((m) => [m.id, m.name]));
  const queue = (await env.DB.prepare("SELECT * FROM expenses WHERE status = 'review' ORDER BY created_at, id").all()).results;
  const done = (await env.DB.prepare("SELECT * FROM expenses WHERE status != 'review' ORDER BY COALESCE(period, substr(created_at,1,7)) DESC, id DESC LIMIT 500").all()).results;
  const files = await filesFor(env, queue.map((e) => e.id));
  const cards = [];
  for (const e of queue) cards.push(expenseCard(e, files.get(e.id), members, names.get(e.member_id), await creditPeriod(env, e.purchase_date)));
  const byMonth = new Map();
  for (const e of done) { const k = e.period || (e.created_at || "").slice(0, 7); if (!byMonth.has(k)) byMonth.set(k, []); byMonth.get(k).push(e); }
  const hist = [...byMonth.entries()].map(([p, list]) => `<h3>${esc(validPeriod(p) ? periodLabel(p) : p)}</h3><table class="t"><tr><th>#</th><th>Member</th><th>Vendor</th><th class="n">Amount</th><th>Status</th></tr>${list.map((e) => `<tr><td><a href="/expenses/${e.id}">${e.id}</a></td><td>${esc(names.get(e.member_id) || "?")}</td><td>${esc(e.vendor || "")}</td><td class="n">${e.cents ? money(e.cents) : ""}</td><td>${statusBadge(e.status)}</td></tr>`).join("")}</table>`).join("");
  const totals = (await env.DB.prepare("SELECT member_id, SUM(cents) AS c, COUNT(*) AS n FROM ledger WHERE kind = 'expense' AND member_id IS NOT NULL GROUP BY member_id ORDER BY c DESC").all()).results;
  const totTbl = totals.length ? `<table class="t"><tr><th>Member</th><th class="n">Expenses credited</th><th class="n">#</th></tr>${totals.map((t) => `<tr><td>${esc(names.get(t.member_id) || "?")}</td><td class="n">${money(t.c)}</td><td class="n">${t.n}</td></tr>`).join("")}</table>` : `<p class="muted">None yet.</p>`;
  const cfg = await autoApproveConfig(env);
  return layout("Expenses", `<h1>Expenses</h1>
<p class="muted">Members forward receipts to expenses@bkindustrial.art or upload them. Auto-approve is <b>${cfg.on ? "on" : "off"}</b> up to ${money(cfg.max)} for verified members' shop project and operating expenses.</p>
<h2>Waiting for review (${queue.length})</h2>${cards.join("") || `<p class="muted">Nothing waiting.</p>`}
<h2>Credits by member</h2>${totTbl}
<h2>Record an expense</h2><details><summary>Enter one for any member (e.g. your own purchases)</summary>${uploadForm(user, { action: "/expenses/new", members })}</details>
<h2>History</h2>${hist || `<p class="muted">No decided expenses yet.</p>`}`, user);
}

async function adminExpenseDetail(env, user, id) {
  const e = await env.DB.prepare("SELECT * FROM expenses WHERE id = ?").bind(id).first();
  if (!e) return layout("Not found", "<h1>Not found</h1>", user, { status: 404 });
  const members = await membersList(env);
  const names = new Map(members.map((m) => [m.id, m.name]));
  const files = await filesFor(env, [id]);
  const led = await env.DB.prepare("SELECT id, period, cents FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).first();
  return layout(`Expense #${id}`, `<p><a href="/expenses">← Expenses</a></p>${expenseCard(e, files.get(id), members, names.get(e.member_id), await creditPeriod(env, e.purchase_date))}
${led ? `<p class="muted">Ledger entry #${led.id}: ${money(led.cents)} credited to ${esc(periodLabel(led.period))}.</p>` : ""}
${e.decided_by ? `<p class="muted">Decided by ${esc(e.decided_by)} at ${esc(e.decided_at || "")}${e.decision_note ? ` — ${esc(e.decision_note)}` : ""}</p>` : ""}`, user);
}

async function adminDecision(request, env, user, id, action) {
  if (!sameOrigin(request)) return new Response("Forbidden", { status: 403 });
  const e = await env.DB.prepare("SELECT id FROM expenses WHERE id = ?").bind(id).first();
  if (!e) return layout("Not found", "<h1>Not found</h1>", user, { status: 404 });
  const o = await form(request);
  if (action === "reject") { await rejectExpense(env, id, { by: user.email, note: (o.note || "").slice(0, 300) }); return redirect(`/expenses#e${id}`); }
  if (action === "reopen") { await reopenExpense(env, id); return redirect(`/expenses/${id}`); }
  const memberId = Number(o.member_id) || null;
  const cents = toCents(o.amount);
  const m = memberId ? await env.DB.prepare("SELECT id FROM members WHERE id = ?").bind(memberId).first() : null;
  const err = !m ? "Choose a member." : !cents || cents <= 0 ? "Enter the amount." : o.period && !validPeriod(o.period) ? "Credit month must look like 2026-12." : o.date && !parseLooseDate(o.date) ? "Use a date like 2026-12-07." : "";
  if (err) return layout("Can't approve", `<div class="banner danger">${esc(err)}</div><p><a href="/expenses/${id}">Back</a></p>`, user, { status: 400 });
  await approveExpense(env, id, {
    by: user.email, memberId, cents, category: CATEGORIES[o.category] ? o.category : undefined,
    period: o.period || undefined, purchaseDate: parseLooseDate(o.date) || undefined, vendor: o.vendor ? o.vendor.slice(0, 120) : undefined,
  });
  return redirect(`/expenses/${id}`);
}

// Routes: /me, /me/expenses, /me/expenses/new, /files/<id>, /expenses, /expenses/new, /expenses/<id>[/approve|reject|reopen]
export async function expensesRoute(request, env, ctx, user, url) {
  if (!user) return null;
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  const isAdmin = user.role === "admin";
  if (path === "/me" && method === "GET") return mePage(env, user, url);
  if (path === "/me/expenses" && method === "GET") return isAdmin ? redirect("/expenses") : myExpenses(env, user, url);
  if (path === "/me/expenses/new" && method === "GET") {
    if (isAdmin) return redirect("/expenses");
    return layout("Submit an expense", `<h1>Submit an expense</h1><p class="muted">Shop projects and operating expenses only. It becomes a credit on your next invoice once approved.</p>${uploadForm(user, { action: "/me/expenses" })}`, user);
  }
  if (path === "/me/expenses" && method === "POST") return isAdmin ? redirect("/expenses") : submitUpload(request, env, user, false);
  let m = /^\/files\/(\d+)$/.exec(path);
  if (m && method === "GET") return serveFile(env, user, Number(m[1]));
  if (!path.startsWith("/expenses")) return null;
  if (!isAdmin) return redirect("/me");
  if (path === "/expenses" && method === "GET") return adminExpenses(env, user, url);
  if (path === "/expenses/new" && method === "POST") return submitUpload(request, env, user, true);
  if (path === "/expenses/new" && method === "GET") return redirect("/expenses");
  m = /^\/expenses\/(\d+)$/.exec(path);
  if (m && method === "GET") return adminExpenseDetail(env, user, Number(m[1]));
  m = /^\/expenses\/(\d+)\/(approve|reject|reopen)$/.exec(path);
  if (m && method === "POST") return adminDecision(request, env, user, Number(m[1]), m[2]);
  return null;
}

// BKIA Finances, expenses: receipts forwarded to expenses@ or uploaded, review queue, member balance pages.
// Gabe's rule: reimbursable = shop projects and operating expenses only. Approved expenses credit what the
// member owes (ledger kind 'expense', account 'member_paid', source_ref 'expense:<id>').
// Privacy: never log names, emails, amounts or mail content. Only counts and error class names.
import {
  esc, money, cash, toCents, nowIso, nyDate, periodOf, addMonths, periodLabel, validPeriod, validDate,
  randomToken, redirect, sameOrigin, form, memberByEmail, layout, table,
} from "./lib.js";
import { audit, changes, autoApproveSettings, autoApproveForm } from "./records.js";
import { t, plain, attr, tGroup, raw } from "./text.js";
import { recomputeInvoices, getRules } from "./invoices.js";

export const RAW_CAP = 10 * 1024 * 1024;
export const FILE_CAP = 8 * 1024 * 1024;
export const MAX_FILES = 5;
const EXPENSES_ADDRESS = "expenses@bkindustrial.art";
const BODY_TEXT_CAP = 20000;
export const CATEGORIES = tGroup("labels.category");
const R = (key, vars) => plain(`expenses.reasons.${key}`, vars);

// ---------------------------------------------------------------- settings
// Expenses up to the limit (default $100, changeable on the Expenses page) are credited without waiting for an admin.
const autoApproveConfig = autoApproveSettings;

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
  if (!memberId) reasons.push(R("unknown_sender"));
  if (!verified) reasons.push(R("not_verified"));
  if (!cents) reasons.push(R("no_amount"));
  else if (guessed) reasons.push(R("guessed"));
  if (personal) reasons.push(R("personal"));
  else if (!["shop_project", "operating"].includes(category)) reasons.push(R("unrelated"));
  const cfg = await autoApproveConfig(env);
  if (cents && cents > cfg.max) reasons.push(R("over_limit", { amount: money(cfg.max) }));
  if (!cfg.on) reasons.push(R("auto_off"));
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
  const after = { member_id: mid, cents: c, category: cat, period: p, purchase_date: date, vendor: (vendor ?? e.vendor) || null };
  const diff = changes(e.status === "approved" ? e : null, after, Object.keys(after));
  await audit(env, by || "auto", e.status === "approved" ? "expense_edit" : "expense_approve", `expense:${id}`, e.status === "approved" ? diff : { ...after, note: note || undefined });
  await recomputeIfOpen(env, [p, old?.period]);
  return p;
}
export async function rejectExpense(env, id, { by, note } = {}) {
  const old = await env.DB.prepare("SELECT period FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).first();
  await env.DB.prepare("DELETE FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).run();
  await env.DB.prepare("UPDATE expenses SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").bind(by || null, nowIso(), note || null, id).run();
  await audit(env, by, "expense_reject", `expense:${id}`, note ? { note } : null);
  await recomputeIfOpen(env, [old?.period]);
}
async function reopenExpense(env, id, by) {
  const old = await env.DB.prepare("SELECT period FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).first();
  await env.DB.prepare("DELETE FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).run();
  await env.DB.prepare("UPDATE expenses SET status = 'review', review_reason = COALESCE(review_reason, ?), decided_by = NULL, decided_at = NULL WHERE id = ?").bind(R("reopened"), id).run();
  await audit(env, by, "expense_reopen", `expense:${id}`, null);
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
      try { message.setReject(plain("expenses.too_large")); } catch {}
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
    if (dropped > 0 && keep.length < MAX_FILES && a.files.some((f) => f.bytes > FILE_CAP)) reason = [reason, R("big_file")].filter(Boolean).join("; ");
    const r = await env.DB.prepare(`INSERT INTO expenses (member_id, submitted_via, from_email, sender_verified, subject, vendor, description, purchase_date, cents, category, status, review_reason, body_text)
        VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, 'review', ?, ?)`)
      .bind(member?.id ?? null, fromAddr || null, verified ? 1 : 0, a.subject || null, a.vendor || null, a.description || null, a.purchaseDate, cents, a.category, reason, a.text.slice(0, BODY_TEXT_CAP)).run();
    const id = r.meta.last_row_id;
    await audit(env, fromAddr || "email", "expense_received", `expense:${id}`, { via: "email", cents, files: keep.length, waits: d.status !== "approved" ? reason : undefined });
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
        .bind(String(message?.from || "").toLowerCase().slice(0, 200) || null, R("internal", { name: e && e.name ? e.name : "error" }), txt).run();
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
const STATUS_CLASS = { approved: "ok", rejected: "bad", review: "warn" };
const EXP_STATUS = tGroup("labels.expense_status");
const VIA = tGroup("labels.via");
const badge = (cls, html) => `<span class="badge ${cls}">${html}</span>`;
function statusBadge(s) { const k = STATUS_CLASS[s] ? s : "review"; return badge(STATUS_CLASS[k], esc(EXP_STATUS[k])); }
const forbidden = (user) => layout(plain("errors.forbidden_title"), `<h1>${t("errors.forbidden_title")}</h1><p>${t("errors.forbidden_body")}</p>`, user, { status: 403 });
const notFound = (user, key = "errors.not_found_title") => layout(plain("errors.not_found_title"), `<h1>${t(key)}</h1>`, user, { status: 404 });
const address = () => raw(`<b>${t("app.expenses_address")}</b>`);

async function filesFor(env, ids) {
  const map = new Map();
  if (!ids.length) return map;
  const rows = (await env.DB.prepare(`SELECT id, expense_id, filename, content_type, bytes FROM expense_files WHERE expense_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`).bind(...ids).all()).results;
  for (const r of rows) { if (!map.has(r.expense_id)) map.set(r.expense_id, []); map.get(r.expense_id).push(r); }
  return map;
}
const fileLinks = (fs) => (fs || []).map((f) => `<a href="/files/${f.id}">${f.filename ? esc(f.filename) : t(f.content_type === "application/pdf" ? "expenses.receipt_pdf" : "expenses.receipt")}</a>`).join(", ");

async function membersList(env) {
  return (await env.DB.prepare("SELECT id, name, short, status FROM members ORDER BY sort, name").all()).results;
}
function memberSelect(members, selected, name = "member_id", id = "") {
  return `<select name="${name}"${id ? ` id="${id}"` : ""} required><option value="">${t("upload.choose_member")}</option>${members.map((m) => `<option value="${m.id}"${m.id === selected ? " selected" : ""}>${m.status === "left" ? t("expenses.left_suffix", { name: m.name }) : esc(m.name)}</option>`).join("")}</select>`;
}
function catSelect(sel, includeOther = true, id = "") {
  return `<select name="category"${id ? ` id="${id}"` : ""}>${Object.entries(CATEGORIES).filter(([k]) => includeOther || k !== "other").map(([k, v]) => `<option value="${k}"${k === sel ? " selected" : ""}>${esc(v)}</option>`).join("")}</select>`;
}

// What a member owes right now. With an invoice line for them on the newest invoice, that line's amount, less
// anything paid or credited to that month since it was worked out. Otherwise their running balance through this month.
async function whatTheyOwe(env, memberId) {
  const inv = await latestInvoiceLine(env, memberId);
  if (inv) {
    const rows = (await env.DB.prepare(`SELECT kind, SUM(cents) AS c FROM ledger WHERE member_id = ? AND period = ? AND kind IN ('dues','dues_offset','expense','reimbursement') GROUP BY kind`).bind(memberId, inv.period).all()).results;
    const g = (k) => Number((rows.find((r) => r.kind === k) || {}).c || 0);
    const n = (v) => Number(v || 0);
    const since = (g("dues") - n(inv.paid_cents)) + (g("expense") - g("reimbursement") - n(inv.credits_cents)) + Math.max(0, g("dues_offset") - n(inv.offsets_cents));
    return { period: inv.period, cents: n(inv.due_cents) - since, explain: inv.explain || "" };
  }
  const period = periodOf(nyDate());
  const bal = await memberBalance(env, memberId, period);
  return { period, cents: bal.balance, explain: "" };
}

async function mePage(env, user, url) {
  const M = (key, vars) => t(`me.${key}`, vars);
  let memberId = user.memberId;
  const isAdmin = user.role === "admin";
  if (isAdmin) {
    memberId = Number(url.searchParams.get("member")) || null;
    if (!memberId) {
      const ms = await membersList(env);
      return layout(plain("me.preview_title"), `<h1>${M("preview_title")}</h1><p class="muted">${M("preview_help")}</p>
<form method="get" action="/me">${memberSelect(ms, null, "member")}<button class="btn small" type="submit">${M("show")}</button></form>`, user);
    }
  }
  const m = await env.DB.prepare("SELECT id, name, status, pays_by FROM members WHERE id = ?").bind(memberId).first();
  if (!m) return notFound(user);
  const owe = await whatTheyOwe(env, m.id);
  const month = periodLabel(owe.period);
  const bold = (c) => raw(`<b>${cash(c)}</b>`);
  const lead = owe.cents > 0 ? M("owe", { amount: bold(owe.cents), month }) : M("paid_up", { month });
  const credit = owe.cents < 0 ? `<p>${M("credit", { amount: bold(-owe.cents) })}</p>` : "";
  const rules = await getRules(env);
  const payTo = rules.pay_to || plain("invoice_email.default_pay_method");
  const how = m.pays_by === "direct_ach" ? M("ach")
    : owe.cents > 0 ? M("pay_by", { pay_to: payTo, month: month.split(" ")[0], day: rules.due_day })
    : M("pay_how", { pay_to: payTo });
  let recent = (await env.DB.prepare("SELECT id, vendor, description, cents, status, period, purchase_date, created_at FROM expenses WHERE member_id = ? ORDER BY created_at DESC, id DESC LIMIT 3").bind(m.id).all()).results;
  // Credits booked before the expense form existed (from the sheet) live only in the ledger; show those too.
  if (recent.length < 3) {
    const older = (await env.DB.prepare("SELECT counterparty AS vendor, note AS description, cents, period, txn_date AS purchase_date, txn_date AS created_at FROM ledger WHERE member_id = ? AND kind = 'expense' AND expense_id IS NULL ORDER BY txn_date DESC, id DESC LIMIT ?").bind(m.id, 3 - recent.length).all()).results;
    recent = recent.concat(older.map((x) => ({ ...x, status: "approved" })));
  }
  const ST = tGroup("me.status");
  const recentHtml = recent.length ? `<ul class="items">${recent.map((e) => {
    const k = STATUS_CLASS[e.status] ? e.status : "review";
    const label = e.status === "approved" && e.period ? M("credited_to", { month: periodLabel(e.period) }) : esc(ST[k]);
    return `<li style="padding:.7rem .2rem"><b>${esc(e.vendor || e.description || plain("expenses.untitled"))}</b> · ${e.cents ? cash(e.cents) : ""} ${badge(STATUS_CLASS[k], label)}</li>`;
  }).join("")}</ul>` : `<p class="muted">${M("no_expenses")}</p>`;
  const bal = await memberBalance(env, m.id);
  const rows = bal.rows.slice().reverse().map((r) => `<tr><td>${esc(periodLabel(r.period))}</td><td class="n">${money(r.owed)}${r.invoiced ? "" : ` <small class="muted">${M("expected_tag")}</small>`}</td><td class="n">${money(r.paid)}</td><td class="n">${r.credits ? money(r.credits) : ""}</td><td class="n">${money(r.balance)}</td></tr>`).join("");
  return layout(plain("me.title"), `${isAdmin ? `<div class="banner">${M("preview_banner", { name: m.name })} <a href="/me">${M("preview_other")}</a></div>` : ""}<h1>${isAdmin ? esc(m.name) : M("title")}</h1>
<p style="font-size:1.3rem;margin:.4rem 0">${lead}</p>${credit}
<p>${how}</p>
<a class="btn primary" href="/expense">${M("submit")}</a>
<h2>${M("recent")}</h2>${recentHtml}
${!isAdmin && recent.length ? `<p><a href="/me/expenses">${M("see_all")}</a></p>` : ""}
<details><summary>${M("by_month")}</summary>
${table(`<tr><th>${M("col_month")}</th><th class="n">${M("col_owed")}</th><th class="n">${M("col_paid")}</th><th class="n">${M("col_credits")}</th><th class="n">${M("col_balance")}</th></tr>${rows || `<tr><td colspan="5" class="muted">${M("empty")}</td></tr>`}`)}
<p class="muted">${M("balance_help")}</p></details>`, user);
}

// The member's line on the newest invoice, if they're on it.
// Only an invoice that went out to members counts: a computed or drafted one may still change after Jesse looks.
async function latestInvoiceLine(env, memberId) {
  const inv = await env.DB.prepare("SELECT period, lines_json FROM member_invoices WHERE status = 'sent' ORDER BY period DESC LIMIT 1").first();
  if (!inv) return null;
  try { const l = (JSON.parse(inv.lines_json).members || []).find((x) => x.member_id === memberId); if (l) return { ...l, period: inv.period }; } catch {}
  return null;
}

async function myExpenses(env, user, url) {
  const rows = (await env.DB.prepare("SELECT * FROM expenses WHERE member_id = ? ORDER BY created_at DESC, id DESC LIMIT 200").bind(user.memberId).all()).results;
  const files = await filesFor(env, rows.map((r) => r.id));
  const msg = url.searchParams.get("ok") === "1" ? `<div class="banner">${t("my_expenses.thanks")}</div>` : "";
  const list = rows.map((e) => `<tr><td>${esc(e.purchase_date || e.created_at.slice(0, 10))}</td><td>${esc(e.vendor || "")}<br><small class="muted">${esc(e.description || "")}</small></td><td class="n">${e.cents ? money(e.cents) : "?"}</td><td>${statusBadge(e.status)}${e.status === "approved" && e.period ? `<br><small>${t("my_expenses.credits", { month: periodLabel(e.period) })}</small>` : ""}${e.status === "rejected" && e.decision_note ? `<br><small>${esc(e.decision_note)}</small>` : ""}</td><td>${fileLinks(files.get(e.id))}</td></tr>`).join("");
  return layout(plain("my_expenses.title"), `${msg}<h1>${t("my_expenses.title")}</h1>
<p><a class="btn primary" href="/me/expenses/new">${t("me.submit")}</a></p>
<p class="muted">${t("my_expenses.help", { address: address() })}</p>
${table(`<tr><th>${t("my_expenses.col_date")}</th><th>${t("my_expenses.col_what")}</th><th class="n">${t("my_expenses.col_amount")}</th><th>${t("my_expenses.col_status")}</th><th>${t("my_expenses.col_receipt")}</th></tr>${list || `<tr><td colspan="5" class="muted">${t("my_expenses.empty")}</td></tr>`}`)}`, user);
}

function uploadForm(user, { action, members = null, err = "", v = {}, back = "" } = {}) {
  const U = (key) => t(`upload.${key}`);
  return `${err ? `<div class="banner danger">${esc(err)}</div>` : ""}
<form method="post" action="${action}" enctype="multipart/form-data">${back ? `<input type="hidden" name="back" value="${esc(back)}">` : ""}
${members ? `<label for="up-member">${U("member")}</label>${memberSelect(members, Number(v.member_id) || null, "member_id", "up-member")}` : ""}
<label for="up-amount">${U("amount")}</label><input type="text" id="up-amount" name="amount" inputmode="decimal" required value="${esc(v.amount || "")}">
<label for="up-date">${U("date")}</label><input type="date" id="up-date" name="date" value="${esc(v.date || nyDate())}">
<label for="up-vendor">${U("vendor")}</label><input type="text" id="up-vendor" name="vendor" required maxlength="120" value="${esc(v.vendor || "")}">
<label for="up-description">${U("description")}</label><input type="text" id="up-description" name="description" required maxlength="300" value="${esc(v.description || "")}">
<label for="up-category">${U("category")}</label>${catSelect(v.category || "shop_project", !!members, "up-category")}
${members ? `<label for="up-period">${U("period")}</label><input type="month" id="up-period" name="period" placeholder="${attr("upload.period_placeholder")}" value="${esc(v.period || "")}">` : ""}
<label for="receipt">${U("file")}</label><input class="vh" type="file" id="receipt" name="file" accept="application/pdf,image/*"><label class="btn pick" for="receipt">${U("pick")}</label><span id="receipt-name" class="muted" aria-live="polite"></span>
<button class="btn primary" type="submit">${U("submit")}</button></form>
<script>(function(){var i=document.getElementById('receipt'),n=document.getElementById('receipt-name');if(i&&n)i.addEventListener('change',function(){n.textContent=i.files&&i.files[0]?i.files[0].name:''})})()</script>`;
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
  const type = guessType(file.type || "", file.name || "");
  if (!(type === "application/pdf" || type.startsWith("image/"))) return plain("upload.errors.file_type");
  if (file.size > FILE_CAP) return plain("upload.errors.file_size");
  return null;
}

async function submitUpload(request, env, user, asAdmin) {
  if (!sameOrigin(request)) return new Response(plain("errors.forbidden"), { status: 403 });
  const { o, file } = await readUpload(request);
  const members = asAdmin ? await membersList(env) : null;
  const cents = toCents(o.amount);
  const date = parseLooseDate(o.date) || null;
  const cat = CATEGORIES[o.category] ? o.category : "shop_project";
  const E = (key) => plain(`upload.errors.${key}`);
  let err = "";
  if (!cents || cents <= 0 || cents > 10_000_000) err = E("amount");
  else if (o.date && !date) err = E("date");
  else if (!o.vendor || !o.description) err = E("vendor");
  else if (!asAdmin && !file) err = E("file");
  else err = validateFile(file) || "";
  let memberId = user.memberId;
  if (asAdmin) {
    memberId = Number(o.member_id) || null;
    if (!err && !members.find((m) => m.id === memberId)) err = E("member");
    if (!err && o.period && !validPeriod(o.period)) err = E("period");
  }
  const titleKey = asAdmin ? "upload.record_title" : "upload.submit_title";
  const back = o.back === "expense" ? "expense" : "";
  if (err) return layout(plain(titleKey), `<h1>${t(titleKey)}</h1>${uploadForm(user, { action: asAdmin ? "/expenses/new" : "/me/expenses", members, err, v: o, back })}`, user, { status: 400 });
  const guess = guessCategory(`${o.vendor}\n${o.description}`);
  const category = asAdmin ? cat : (cat === "other" ? "other" : cat);
  const r = await env.DB.prepare(`INSERT INTO expenses (member_id, submitted_via, from_email, sender_verified, subject, vendor, description, purchase_date, cents, category, status)
      VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, 'review')`)
    .bind(memberId, asAdmin ? "admin" : "upload", user.email, o.vendor.slice(0, 120), o.description.slice(0, 300), date || nyDate(), cents, category).run();
  const id = r.meta.last_row_id;
  await audit(env, user.email, "expense_received", `expense:${id}`, { via: asAdmin ? "admin" : "upload", cents, member_id: memberId });
  if (file) {
    try { await storeFile(env, id, { filename: String(file.name || "").replace(/[\\/\x00-\x1f]/g, "_").slice(0, 200), contentType: guessType(file.type || "", file.name || ""), bytes: new Uint8Array(await file.arrayBuffer()) }); }
    catch (e) { console.log("receipt upload store failed", e && e.name ? e.name : "error"); }
  }
  if (asAdmin) {
    await approveExpense(env, id, { by: user.email, period: o.period || undefined });
    return redirect(back ? `/expense?ok=${id}` : `/expenses/${id}`);
  }
  const d = await decide(env, { memberId, verified: true, cents, guessed: false, category, personal: guess.personal });
  await env.DB.prepare("UPDATE expenses SET review_reason = ? WHERE id = ?").bind(d.reason, id).run();
  if (d.status === "approved") await approveExpense(env, id, { by: "auto" });
  return redirect(back ? `/expense?ok=${id}` : "/me/expenses?ok=1");
}

async function serveFile(env, user, id) {
  const f = await env.DB.prepare("SELECT f.*, e.member_id FROM expense_files f JOIN expenses e ON e.id = f.expense_id WHERE f.id = ?").bind(id).first();
  if (!f) return notFound(user);
  if (!(user.role === "admin" || (user.memberId && f.member_id === user.memberId))) return forbidden(user);
  const v = await env.RECEIPTS.get(f.kv_key, "arrayBuffer");
  if (!v) return notFound(user, "errors.file_not_found");
  const safe = f.content_type === "application/pdf" || /^image\/(jpeg|png|gif|webp|heic|heif)$/.test(f.content_type || "");
  const name = String(f.filename || plain("expenses.receipt")).replace(/[^\w.\- ]+/g, "_").slice(0, 100);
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

// On a phone the card leads with one big Approve when the member and amount are known; the fields to change
// first fold under it. Reject sits below with its reason.
function decisionForms(e, members, suggestedPeriod) {
  const D = (key) => t(`decide.${key}`);
  const period = e.period || suggestedPeriod;
  const fields = `<div class="row2"><div><label>${D("member")}</label>${memberSelect(members, e.member_id)}</div><div><label>${D("amount")}</label><input type="text" name="amount" inputmode="decimal" value="${e.cents ? (e.cents / 100).toFixed(2) : ""}" required></div></div>
<div class="row2"><div><label>${D("category")}</label>${catSelect(e.category || "shop_project")}</div><div><label>${D("period")}</label><input type="month" name="period" placeholder="${attr("upload.period_placeholder")}" value="${esc(period)}"></div></div>
<div class="row2"><div><label>${D("date")}</label><input type="date" name="date" value="${esc(e.purchase_date || "")}"></div><div><label>${D("vendor")}</label><input type="text" name="vendor" value="${esc(e.vendor || "")}"></div></div>`;
  const full = (label) => `<form method="post" action="/expenses/${e.id}/approve">${fields}<button class="btn primary" type="submit">${label}</button></form>`;
  const hidden = (name, v) => `<input type="hidden" name="${name}" value="${esc(v ?? "")}">`;
  const quick = e.status === "review" && e.member_id && e.cents;
  const approve = e.status === "approved" ? full(D("save"))
    : quick ? `<form method="post" action="/expenses/${e.id}/approve">${hidden("member_id", e.member_id)}${hidden("amount", (e.cents / 100).toFixed(2))}${hidden("category", e.category || "shop_project")}${hidden("period", period)}${hidden("date", e.purchase_date)}${hidden("vendor", e.vendor)}<button class="btn primary" type="submit">${D("approve")}</button></form>
<details><summary>${D("change_first")}</summary>${full(D("approve"))}</details>`
    : full(D("approve"));
  const reject = e.status === "rejected" ? "" : `<form method="post" action="/expenses/${e.id}/reject" onsubmit="return confirm(${esc(JSON.stringify(plain("decide.reject_confirm")))})"><label>${D("reason")}</label><input type="text" name="note" maxlength="300"><button class="btn small danger" type="submit">${D("reject")}</button></form>`;
  const reopen = e.status !== "review" ? `<form method="post" action="/expenses/${e.id}/reopen"><button class="btn small" type="submit">${D("reopen")}</button></form>` : "";
  return `<div class="decide">${approve}${reject}${reopen}</div>`;
}

function expenseCard(e, files, members, memberName, suggested) {
  const title = e.vendor || e.subject || "";
  const what = title ? esc(title) : t("expenses.untitled");
  const why = e.review_reason && e.status === "review";
  // While it waits, the review reason already says whether the sender is unknown or unverified.
  const meta = [
    memberName ? esc(memberName) : why ? "" : t("expenses.unknown_sender"), e.from_email ? esc(e.from_email) : "", esc(VIA[e.submitted_via] || e.submitted_via || ""),
    why ? "" : e.sender_verified ? t("expenses.verified") : `<b>${t("expenses.not_verified")}</b>`, esc(e.purchase_date || ""), esc(CATEGORIES[e.category] || e.category || ""),
  ].filter(Boolean).join(" · ");
  return `<div class="card" id="e${e.id}"><h3>${t("expenses.card_title", { link: raw(`<a href="/expenses/${e.id}">#${e.id}</a>`), what: raw(what), amount: e.cents ? money(e.cents) : plain("expenses.no_amount") })} ${statusBadge(e.status)}</h3>
<div class="meta">${meta}</div>
${why ? `<p>${badge("warn", esc(e.review_reason))}</p>` : ""}
${e.description && e.description !== title ? `<p>${esc(e.description)}</p>` : ""}${files ? `<p>${t("expenses.receipt_files", { links: raw(fileLinks(files)) })}</p>` : ""}
${e.body_text ? `<details><summary>${t("expenses.mail_text")}</summary><pre>${esc(e.body_text.slice(0, 6000))}</pre></details>` : ""}
${decisionForms(e, members, suggested)}</div>`;
}

// Leads with what needs a decision. Everything that needs no action folds away.
async function adminExpenses(env, user, url) {
  const X = (key, vars) => t(`expenses.${key}`, vars);
  const members = await membersList(env);
  const names = new Map(members.map((m) => [m.id, m.name]));
  const queue = (await env.DB.prepare("SELECT * FROM expenses WHERE status = 'review' ORDER BY created_at, id").all()).results;
  const done = (await env.DB.prepare("SELECT * FROM expenses WHERE status != 'review' ORDER BY COALESCE(period, substr(created_at,1,7)) DESC, id DESC LIMIT 500").all()).results;
  const files = await filesFor(env, queue.map((e) => e.id));
  const cards = [];
  for (const e of queue) cards.push(expenseCard(e, files.get(e.id), members, names.get(e.member_id), await creditPeriod(env, e.purchase_date)));
  const byMonth = new Map();
  for (const e of done) { const k = e.period || (e.created_at || "").slice(0, 7); if (!byMonth.has(k)) byMonth.set(k, []); byMonth.get(k).push(e); }
  const hist = [...byMonth.entries()].map(([p, list]) => `<h3>${esc(validPeriod(p) ? periodLabel(p) : p)}</h3>${table(`<tr><th>#</th><th>${X("col_member")}</th><th>${X("col_vendor")}</th><th class="n">${X("col_amount")}</th><th>${X("col_status")}</th></tr>${list.map((e) => `<tr><td><a href="/expenses/${e.id}">${e.id}</a></td><td>${esc(names.get(e.member_id) || "?")}</td><td>${esc(e.vendor || "")}</td><td class="n">${e.cents ? money(e.cents) : ""}</td><td>${statusBadge(e.status)}</td></tr>`).join("")}`)}`).join("");
  const totals = (await env.DB.prepare("SELECT member_id, SUM(cents) AS c, COUNT(*) AS n FROM ledger WHERE kind = 'expense' AND member_id IS NOT NULL GROUP BY member_id ORDER BY c DESC").all()).results;
  const totTbl = totals.length ? table(`<tr><th>${X("col_member")}</th><th class="n">${X("col_credited")}</th><th class="n">#</th></tr>${totals.map((x) => `<tr><td>${esc(names.get(x.member_id) || "?")}</td><td class="n">${money(x.c)}</td><td class="n">${x.n}</td></tr>`).join("")}`) : `<p class="muted">${X("credits_empty")}</p>`;
  const cfg = await autoApproveConfig(env);
  const autoMsg = url.searchParams.get("auto");
  return layout(plain("expenses.title"), `<h1>${X("title")}</h1>
<p style="font-size:1.3rem;margin:.4rem 0">${queue.length ? X("waiting", { count: queue.length }) : X("caught_up")}</p>
${cards.join("")}
<h2>${X("more")}</h2>
<details><summary>${X("credits_heading")}</summary>${totTbl}</details>
<details><summary>${t("upload.record_title")}</summary><p class="muted">${X("record_summary")}</p>${uploadForm(user, { action: "/expenses/new", members })}</details>
<details><summary>${X("history")}</summary>${hist || `<p class="muted">${X("history_empty")}</p>`}</details>
<details${autoMsg ? " open" : ""}><summary>${X("auto_heading")}</summary><p class="muted">${X(cfg.on ? "auto_on" : "auto_off", { amount: money(cfg.max) })}</p>
${autoApproveForm(cfg, autoMsg)}</details>`, user);
}

async function adminExpenseDetail(env, user, id) {
  const e = await env.DB.prepare("SELECT * FROM expenses WHERE id = ?").bind(id).first();
  if (!e) return notFound(user);
  const members = await membersList(env);
  const names = new Map(members.map((m) => [m.id, m.name]));
  const files = await filesFor(env, [id]);
  const led = await env.DB.prepare("SELECT id, period, cents FROM ledger WHERE source_ref = ?").bind(`expense:${id}`).first();
  const when = e.decided_at || "";
  const decided = !e.decided_by ? "" : e.decided_by === "auto" ? t("expenses.decided_auto", { when }) : e.decision_note ? t("expenses.decided_note", { who: e.decided_by, when, note: e.decision_note }) : t("expenses.decided", { who: e.decided_by, when });
  return layout(plain("expenses.detail_title", { id }), `<p class="back"><a href="/expenses">${t("common.back_to", { page: plain("expenses.title") })}</a></p>${expenseCard(e, files.get(id), members, names.get(e.member_id), await creditPeriod(env, e.purchase_date))}
${led ? `<p class="muted">${t("expenses.ledger_line", { id: led.id, amount: money(led.cents), month: periodLabel(led.period) })}</p>` : ""}
${decided ? `<p class="muted">${decided}</p>` : ""}
<p><a href="/admin/history?target=expense:${id}">${t("records.history_link_item")}</a></p>`, user);
}

async function adminDecision(request, env, user, id, action) {
  if (!sameOrigin(request)) return new Response(plain("errors.forbidden"), { status: 403 });
  const e = await env.DB.prepare("SELECT id FROM expenses WHERE id = ?").bind(id).first();
  if (!e) return notFound(user);
  const o = await form(request);
  if (action === "reject") { await rejectExpense(env, id, { by: user.email, note: (o.note || "").slice(0, 300) }); return redirect(`/expenses#e${id}`); }
  if (action === "reopen") { await reopenExpense(env, id, user.email); return redirect(`/expenses/${id}`); }
  const memberId = Number(o.member_id) || null;
  const cents = toCents(o.amount);
  const m = memberId ? await env.DB.prepare("SELECT id FROM members WHERE id = ?").bind(memberId).first() : null;
  const E = (key) => plain(`upload.errors.${key}`);
  const err = !m ? E("member") : !cents || cents <= 0 ? E("amount_short") : o.period && !validPeriod(o.period) ? E("period") : o.date && !parseLooseDate(o.date) ? E("date") : "";
  if (err) return layout(plain("decide.cant_approve"), `<div class="banner danger">${esc(err)}</div><p class="back"><a href="/expenses/${id}">${t("common.back")}</a></p>`, user, { status: 400 });
  await approveExpense(env, id, {
    by: user.email, memberId, cents, category: CATEGORIES[o.category] ? o.category : undefined,
    period: o.period || undefined, purchaseDate: parseLooseDate(o.date) || undefined, vendor: o.vendor ? o.vendor.slice(0, 120) : undefined,
  });
  return redirect(`/expenses/${id}`);
}

// /expense: the one page for submitting an expense, linked from the shop home. Signed out, it asks for an email and
// sends a sign-in link that comes back here. Members upload their own; admins record one for any member.
export async function expensePage(env, user, url) {
  const P = (key, vars) => t(`expense_page.${key}`, vars);
  const cfg = await autoApproveSettings(env);
  const rule = cfg.on ? P("rule_auto", { amount: money(cfg.max) }) : P("rule_all");
  const email = raw(`<a href="mailto:${EXPENSES_ADDRESS}">${EXPENSES_ADDRESS}</a>`);
  if (!user) {
    return layout(plain("expense_page.title"), `<h1>${P("heading")}</h1>
<p>${P("intro")}</p>
<form method="post" action="/login"><input type="hidden" name="next" value="expense"><label for="email">${t("signin.email_label")}</label><input type="email" id="email" name="email" required autocomplete="email"><button class="btn primary" type="submit">${t("signin.submit")}</button></form>
<p class="muted">${P("or_email", { address: email })}</p>
<p class="muted">${rule}</p>
<p class="back"><a href="https://shop.bkindustrial.art/">${P("back_to_shop")}</a></p>`, null);
  }
  const okId = Number(url.searchParams.get("ok")) || null;
  let done = "";
  if (okId) {
    const e = await env.DB.prepare("SELECT id, status, member_id FROM expenses WHERE id = ?").bind(okId).first();
    if (e && (user.role === "admin" || e.member_id === user.memberId)) {
      done = `<div class="banner ok">${P(e.status === "approved" ? "thanks_credited" : "thanks_waiting")}</div>`;
    }
  }
  const isAdmin = user.role === "admin";
  const members = isAdmin ? await membersList(env) : null;
  const form = uploadForm(user, { action: isAdmin ? "/expenses/new" : "/me/expenses", members, back: "expense" });
  return layout(plain("expense_page.title"), `${done}<h1>${P(done ? "another" : "heading")}</h1>
<p class="muted">${isAdmin ? P("admin_help") : rule}</p>
${form}
<p class="muted">${P(isAdmin ? "or_email_admin" : "or_email", { address: email })}</p>
<p><a href="${isAdmin ? "/expenses" : "/me/expenses"}">${P(isAdmin ? "see_all" : "see_mine")}</a></p>`, user);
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
    return layout(plain("upload.submit_title"), `<h1>${t("upload.submit_title")}</h1><p class="muted">${t("upload.submit_help")}</p>${uploadForm(user, { action: "/me/expenses" })}`, user);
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

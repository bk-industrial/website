// The words people read live in src/text.json (Josef's request, Dec 2026). These tests keep it that way:
// every key the code uses exists, every key in the file is used, no English is hard-coded in src/*.js,
// rendered pages have no unfilled {placeholders} or raw key names, and nothing has an emdash.
// The member invoice must come out byte for byte the same as before the move (test/golden/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { makeEnv } from "./d1shim.mjs";
import { invoiceEnv, CASES, VARIANT, P } from "./invoice-fixture.mjs";
import worker from "../src/index.js";
import { applyImport } from "../src/import.js";
import { computeInvoice, storeInvoice } from "../src/invoices.js";
import { handleExpenseEmail } from "../src/expenses.js";
import { t, plain, raw, TEXT } from "../src/text.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const GOLDEN = fileURLToPath(new URL("./golden/", import.meta.url));
const FILES = readdirSync(SRC).filter((f) => f.endsWith(".js")).sort();
const source = (f) => readFileSync(SRC + f, "utf8");
const ALLOW = JSON.parse(readFileSync(new URL("./text-allowlist.json", import.meta.url), "utf8"));
const EMDASH = "\u2014";

// ---------------------------------------------------------------- a tiny JS scanner
// Finds string and template literals (template text with each ${...} replaced by \u0000), skipping comments
// and regex literals, and notes the function each literal is an argument of.
export function literals(code) {
  const out = [];
  const parens = []; // callee name per open "(", or "${" for a template expression
  let i = 0, last = ""; // last significant code character, to tell a regex from a division
  const kwBefore = () => /(?:^|[^\w$])(return|typeof|case|in|of|new|delete|void|throw|else|do)\s*$/.test(code.slice(Math.max(0, i - 12), i));
  const calleeAt = (pos) => { const m = /([A-Za-z_$][\w$.]*)\s*$/.exec(code.slice(Math.max(0, pos - 80), pos)); return m ? m[1] : ""; };
  const callee = () => { const top = parens[parens.length - 1]; return top && top !== "${" ? top : ""; };
  const tplStack = [];
  function readString(q) {
    const start = i; let s = ""; i++;
    while (i < code.length && code[i] !== q) { if (code[i] === "\\") { s += code[i + 1] === "n" ? "\n" : code[i + 1]; i += 2; } else s += code[i++]; }
    i++;
    out.push({ text: s, start, callee: callee() });
  }
  function readTemplate() {
    // returns when the template ends; nested ${ } code is handled by the main loop through tplStack
    const start = i; let s = ""; i++;
    for (;;) {
      if (i >= code.length) break;
      const c = code[i];
      if (c === "\\") { s += code[i + 1]; i += 2; continue; }
      if (c === "`") { i++; break; }
      if (c === "$" && code[i + 1] === "{") { s += "\u0000"; i += 2; tplStack.push({ s, start, callee: callee() }); parens.push("${"); return false; }
      s += c; i++;
    }
    out.push({ text: s, start, callee: callee() });
    return true;
  }
  function resumeTemplate() {
    const st = tplStack.pop(); let s = st.s;
    for (;;) {
      if (i >= code.length) break;
      const c = code[i];
      if (c === "\\") { s += code[i + 1]; i += 2; continue; }
      if (c === "`") { i++; break; }
      if (c === "$" && code[i + 1] === "{") { s += "\u0000"; i += 2; tplStack.push({ s, start: st.start, callee: st.callee }); parens.push("${"); return; }
      s += c; i++;
    }
    out.push({ text: s, start: st.start, callee: st.callee });
  }
  let braces = []; // brace depth markers inside template expressions
  while (i < code.length) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") { while (i < code.length && code[i] !== "\n") i++; continue; }
    if (c === "/" && code[i + 1] === "*") { i = code.indexOf("*/", i + 2) + 2; continue; }
    if (c === "/" && (!last || "(,=:[!&|?{};+-*%<>~^".includes(last) || kwBefore())) {
      i++; let cls = false;
      while (i < code.length && (code[i] !== "/" || cls)) { if (code[i] === "\\") i++; else if (code[i] === "[") cls = true; else if (code[i] === "]") cls = false; i++; }
      i++; while (/[a-z]/i.test(code[i] || "")) i++;
      last = "x"; continue;
    }
    if (c === '"' || c === "'") { readString(c); last = "x"; continue; }
    if (c === "`") { readTemplate(); last = "x"; continue; }
    if (c === "(") { parens.push(calleeAt(i)); i++; last = c; continue; }
    if (c === ")") { parens.pop(); i++; last = c; continue; }
    if (c === "{") { braces.push(parens.length); i++; last = c; continue; }
    if (c === "}") {
      if (parens[parens.length - 1] === "${" && (braces.length === 0 || braces[braces.length - 1] < parens.length)) { parens.pop(); i++; resumeTemplate(); last = "x"; continue; }
      braces.pop(); i++; last = c; continue;
    }
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return out;
}

const WORDS = (s) => /\b[A-Z][a-z]+\b/.test(s) || /\b[a-z]{2,}\s+[a-z]{2,}\b/.test(s);
// -> list of { file, text } that look like English written in code.
export function hardCoded(file, code) {
  const blocks = ALLOW.blocks.filter((b) => b.file === file).map((b) => { const a = code.indexOf(b.from); return a < 0 ? null : [a, code.indexOf(b.to, a + b.from.length)]; }).filter(Boolean);
  const found = [];
  for (const lit of literals(code)) {
    if (blocks.some(([a, b]) => lit.start >= a && lit.start <= b)) continue;
    const name = lit.callee.split(".").pop();
    if (ALLOW.calls.some((c) => c.name === lit.callee || c.name === name)) continue;
    if (ALLOW.patterns.some((p) => new RegExp(p.pattern).test(lit.text))) continue;
    let s = lit.text;
    // attributes people read (title, placeholder, aria-label, alt) and confirm() text inside on* handlers
    for (const m of s.matchAll(/\b(title|placeholder|aria-label|alt)="([^"\u0000]*)"/g)) if (WORDS(m[2])) found.push({ file, text: m[0] });
    for (const m of s.matchAll(/\bon\w+="([^"]*)"/g)) for (const q of m[1].matchAll(/'([^']*)'/g)) if (WORDS(q[1])) found.push({ file, text: q[0] });
    s = s.replace(/<[!/]?[a-zA-Z][^>]*>/g, " ").replace(/&[#a-z0-9]+;/gi, " ").replace(/\u0000/g, " ");
    if (WORDS(s)) found.push({ file, text: lit.text.replace(/\u0000/g, "${}").slice(0, 120) });
  }
  return found;
}

test("the guard catches English planted in code, and leaves SQL, CSS and logs alone", () => {
  const planted = [
    'const a = "Approve";',
    'const b = `<p class="muted">Nothing waiting for ${who} today</p>`;',
    'const c = x ? "" : `<td>${y}</td><td>no receipt yet</td>`;',
    'const d = `<input placeholder="Type a note">`;',
    'const e = `<form onsubmit="return confirm(\'Delete this?\')">`;',
  ];
  for (const code of planted) assert.equal(hardCoded("x.js", code).length, 1, code);
  // and inside a real page
  const views = source("views.js").replace('<h2>${H("needs_you")}</h2>', "<h2>Month by month</h2>");
  const hits = hardCoded("views.js", views);
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /<h2>Month by month<\/h2>/);
  const fine = [
    'env.DB.prepare("SELECT id, name FROM members WHERE status = ?")',
    'console.log("expense email failed", e.name)',
    'throw new Error("no such expense")',
    'const s = `<a class="btn small" href="/x?m=${m}">${t("nav.dues")}</a>`;',
    'const r = /Forwarded message from someone/i;',
    'const z = n / 2; const q = "ok";',
    'const h = { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" };',
    'const st = "overflow:hidden;padding:2px 3px;border:1px solid rgb(204,204,204)";',
  ];
  for (const code of fine) assert.deepEqual(hardCoded("x.js", code), [], code);
});

test("no user-facing English is hard-coded in src/*.js", () => {
  const found = FILES.flatMap((f) => hardCoded(f, source(f)));
  assert.deepEqual(found, [], "move these into src/text.json");
});

// ---------------------------------------------------------------- keys
function leaves(node, path = [], out = []) {
  const isPlural = node && typeof node === "object" && !Array.isArray(node) && "other" in node && Object.keys(node).every((k) => ["zero", "one", "other"].includes(k));
  if (typeof node === "string" || Array.isArray(node) || isPlural) out.push(path.join("."));
  else for (const [k, v] of Object.entries(node)) leaves(v, [...path, k], out);
  return out;
}
function resolve(key) {
  let v = TEXT;
  for (const p of key.split(".")) { if (!v || typeof v !== "object" || !(p in v)) return undefined; v = v[p]; }
  return v;
}
// First argument of every call to `name`: the string literals in it (a ternary can hold two).
function firstArgs(code, name) {
  const keys = [];
  const re = new RegExp(`(?<![\\w$.])${name.replace(/[$]/g, "\\$")}\\(`, "g");
  for (const m of code.matchAll(re)) {
    let i = m.index + m[0].length, depth = 0, q = null, arg = "";
    for (; i < code.length; i++) {
      const c = code[i];
      if (q) { if (c === "\\") { arg += c + code[++i]; continue; } if (c === q) q = null; arg += c; continue; }
      if (c === '"' || c === "'" || c === "`") { q = c; arg += c; continue; }
      if (c === "(" || c === "[" || c === "{") depth++;
      if (c === ")" || c === "]" || c === "}") { if (depth === 0) break; depth--; }
      if (c === "," && depth === 0) break;
      arg += c;
    }
    // a literal compared with === or !== is a value from the database, not a key
    keys.push({ arg, literals: [...arg.matchAll(/(===|!==)?\s*"([^"]+)"/g)].filter((x) => !x[1]).map((x) => x[2]) });
  }
  return keys;
}
// Helpers like `const R = (key, vars) => plain(\`expenses.reasons.${key}\`, vars)` -> { R: "expenses.reasons." }
function helpers(code) {
  const h = {};
  const defs = [...code.matchAll(/const (\w+) = \(key[^)]*\) =>\s*(?:esc\()?(\w+)\(`([a-z_.]*)\$\{key\}`/g)];
  for (let round = 0; round < 3; round++) {
    for (const [, name, callee, prefix] of defs) {
      if (["t", "plain", "attr"].includes(callee)) h[name] = prefix;
      else if (h[callee] !== undefined) h[name] = h[callee] + prefix;
    }
  }
  for (const [, name] of defs) assert.ok(h[name] !== undefined, `helper ${name} resolves to a text.json prefix`);
  const names = defs.map((d) => d[1]);
  for (const [, name, , prefix] of defs) assert.ok(defs.filter((d) => d[1] === name).every((d) => d[3] === prefix), `helper ${name} means one prefix per file`);
  return names.length ? h : {};
}
function keysUsed() {
  const used = new Set(), groups = new Set(), problems = [];
  const sections = Object.keys(TEXT);
  for (const f of FILES.filter((x) => x !== "text.js")) {
    const code = source(f);
    for (const name of ["t", "plain", "attr", "tGroup"]) {
      for (const { arg, literals: lits } of firstArgs(code, name)) {
        // a key built from a template works only inside a helper the test can follow (see helpers())
        if (/^\s*`/.test(arg) && !/^`[a-z_.]*\$\{key\}`$/.test(arg.trim())) problems.push(`${f}: ${name}(${arg.slice(0, 40)}) needs a plain "key"`);
        for (const k of lits) (resolve(k) === undefined ? problems.push(`${f}: ${name}("${k}") is not in text.json`) : (name === "tGroup" ? groups : used).add(k));
      }
    }
    for (const [h, prefix] of Object.entries(helpers(code))) {
      for (const { literals: lits } of firstArgs(code, h)) for (const k of lits) (resolve(prefix + k) === undefined ? problems.push(`${f}: ${h}("${k}") -> ${prefix}${k} is not in text.json`) : used.add(prefix + k));
    }
    // keys passed around as values (nav lists, column lists, ternaries into t(key))
    for (const lit of literals(code)) {
      if (!/^[a-z_]+(\.[a-z0-9_]+)+$/.test(lit.text) || !sections.includes(lit.text.split(".")[0])) continue;
      const v = resolve(lit.text);
      if (v === undefined) problems.push(`${f}: "${lit.text}" looks like a key but is not in text.json`);
      else if (v && typeof v === "object" && !Array.isArray(v) && !("other" in v)) groups.add(lit.text);
      else used.add(lit.text);
    }
  }
  return { used, groups, problems };
}

test("every text key the code uses is in text.json, and every key in text.json is used", () => {
  const { used, groups, problems } = keysUsed();
  assert.deepEqual(problems, []);
  const unused = leaves(TEXT).filter((k) => !used.has(k) && ![...groups].some((g) => k.startsWith(g + ".")));
  assert.deepEqual(unused, [], "remove these from text.json or use them");
});

test("text.json is plain text: no HTML, placeholders well formed, plurals complete, no emdashes", () => {
  const raw = readFileSync(SRC + "text.json", "utf8");
  assert.ok(!raw.includes(EMDASH), "no emdashes in text.json");
  for (const k of leaves(TEXT)) {
    const v = resolve(k);
    const texts = typeof v === "string" ? [v] : Array.isArray(v) ? v : Object.values(v);
    if (!Array.isArray(v) && typeof v === "object") assert.ok("other" in v, `${k} has an "other" form`);
    for (const s of texts) {
      assert.equal(typeof s, "string", k);
      assert.doesNotMatch(s, /<\/?[a-z][^>]*>/i, `${k} has no HTML`);
      if (!k.startsWith("invoices.rules_help")) {
        const stray = s.replace(/\{[a-z_]+\}/g, "");
        assert.doesNotMatch(stray, /[{}]/, `${k}: placeholders look like {name}`);
      }
    }
  }
  for (const f of FILES) assert.ok(!source(f).includes(EMDASH), `no emdashes in src/${f}`);
  const md = readFileSync(new URL("../TEXT.md", import.meta.url), "utf8");
  assert.ok(!md.includes(EMDASH), "no emdashes in TEXT.md");
});

test("t() escapes values, raw() passes HTML through, plain() leaves text alone, plurals pick a form", () => {
  assert.equal(t("signin.check_title"), "Check your email");
  assert.equal(t("dues.heading", { month: "<b>x</b>" }), "&lt;b&gt;x&lt;/b&gt; dues");
  assert.equal(t("dues.credited", { link: raw("<a>y</a>") }), "<a>y</a> credited");
  assert.equal(plain("me.owe", { amount: "O'Brien & Co", month: "May" }), "You owe O'Brien & Co for May.");
  assert.equal(t("me.owe", { amount: "O'Brien", month: "May" }), "You owe O&#39;Brien for May.");
  assert.equal(t("home.lead_dues", { count: 0, paid: 0 }), "No dues expected this month.");
  assert.equal(t("home.lead_dues", { count: 1, paid: 0 }), "0 of 1 member has paid.");
  assert.equal(t("home.lead_dues", { count: 4, paid: 3 }), "3 of 4 members have paid.");
  assert.match(plain("signin.mail_body", { link: "L" }), /20 minutes\.\n\nL\n\n/);
  assert.throws(() => t("nope.not_here"), /text\.json has no/);
  assert.throws(() => t("dues.heading"), /needs \{month\}/);
});

// ---------------------------------------------------------------- the member invoice keeps its words and figures
test("member invoice email is byte for byte what it was before the text moved (text, HTML, subject, explain lines)", async () => {
  const g = (name) => readFileSync(GOLDEN + name, "utf8");
  for (const [k, rules] of Object.entries(CASES)) {
    const inv = await computeInvoice(await invoiceEnv(rules), P);
    assert.equal(inv.body, g(`invoice-${k}.txt`), `${k} text`);
    assert.equal(inv.html, g(`invoice-${k}.html`), `${k} html`);
    assert.equal(inv.subject, g(`invoice-${k}.subject.txt`), `${k} subject`);
    assert.equal(inv.lines.members.map((m) => `${m.name}: ${m.explain} | ${m.offset_label}`).join("\n") + "\n", g(`invoice-${k}.explain.txt`), `${k} explain`);
  }
  const v = await computeInvoice(await invoiceEnv({}, VARIANT), P);
  assert.equal(v.body, g("invoice-variant.txt"));
  assert.equal(v.html, g("invoice-variant.html"));
  const env = await invoiceEnv({});
  await env.DB.prepare("DELETE FROM ledger WHERE period = ?").bind(P).run();
  const e = await computeInvoice(env, P);
  assert.equal(e.body, g("invoice-empty.txt"));
  assert.equal(e.html, g("invoice-empty.html"));
  for (const f of readdirSync(GOLDEN)) assert.ok(!readFileSync(GOLDEN + f, "utf8").includes(EMDASH), f);
});

test("a stored invoice row is left exactly as it was", async () => {
  const env = await invoiceEnv({});
  await env.DB.prepare("UPDATE member_invoices SET status = 'drafted', subject = 'kept', body = 'kept body', html_body = '<p>kept</p>', lines_json = '{\"members\":[]}' WHERE period = ?").bind(P).run();
  const before = await env.DB.prepare("SELECT * FROM member_invoices WHERE period = ?").bind(P).first();
  await storeInvoice(env, P);
  await worker.scheduled({}, env, { waitUntil() {} });
  assert.deepEqual(await env.DB.prepare("SELECT * FROM member_invoices WHERE period = ?").bind(P).first(), before);
});

// ---------------------------------------------------------------- rendered pages
const BASE = "https://shop.bkindustrial.art/finances";
async function call(env, path, { method = "GET", form, cookie } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (method === "POST") headers.origin = BASE;
  let body;
  if (form) { body = new URLSearchParams(form).toString(); headers["content-type"] = "application/x-www-form-urlencoded"; }
  const p = [];
  const res = await worker.fetch(new Request(BASE + path, { method, headers, body, redirect: "manual" }), env, { waitUntil: (x) => p.push(x) });
  await Promise.all(p);
  return res;
}
async function signIn(env, email) {
  await call(env, "/login", { method: "POST", form: { email } });
  const tok = env.__sent[env.__sent.length - 1].text.match(/verify\?t=([a-f0-9]{64})/)[1];
  return (await call(env, "/verify", { method: "POST", form: { t: tok } })).headers.get("set-cookie").split(";")[0];
}
function checkPage(path, html) {
  const sections = Object.keys(TEXT).join("|");
  const text = html.replace(/<(style|script)[\s\S]*?<\/\1>/g, "");
  const holes = (text.match(/\{[a-z_]+\}/gi) || []).filter((x) => !(path.startsWith("/invoices/rules") && x === "{month}"));
  assert.deepEqual(holes, [], `${path}: unfilled placeholders`);
  const keys = (text.replace(/https?:\/\/[^\s"<]+/g, "").match(new RegExp(`\\b(?:${sections})\\.[a-z_]+(?:\\.[a-z_]+)*\\b`, "g")) || []).filter((k) => resolve(k) !== undefined);
  assert.deepEqual(keys, [], `${path}: raw key names`);
  assert.ok(!html.includes(EMDASH), `${path}: no emdash`);
}

test("rendered pages: no unfilled placeholders, no raw key names, no emdashes", async () => {
  const env = makeEnv(fileURLToPath(new URL("../schema.sql", import.meta.url)));
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  await applyImport(env, {
    members: [
      { name: "Test Member A", short: "Member A", email: "a@example.com", type: "full", dues: 750, pays_by: "amex_zelle", status: "active", deposit: 700 },
      { name: "Test Member B", email: "b@example.com", type: "flex", dues: 300, pays_by: "direct_ach", status: "leaving", deposit: 300 },
    ],
    expected: [{ member: "Test Member A", period: "2026-12", amount: 750 }, { member: "Test Member B", period: "2026-12", amount: 300 }],
    ledger: [
      { date: "2026-11-25", period: "2026-12", kind: "landlord_invoice", amount: 2000, line: "rent", suite: "332", invoice_no: "1", ref: "r" },
      { date: "2026-11-25", period: "2026-12", kind: "landlord_invoice", amount: 100, line: "electricity", suite: "332", invoice_no: "1", ref: "e" },
      { date: "2026-12-12", period: "2026-12", kind: "landlord_payment", amount: 2100, account: "sofi_personal", personal: 1, ref: "p" },
      { date: "2026-12-01", period: "2026-12", kind: "dues", member: "Test Member B", amount: 250, account: "amex_business", confidence: "inferred", ref: "d" },
      { date: "2026-05-01", kind: "deposit_in", member: "Test Member A", amount: 750, ref: "dep" },
      { date: "2026-12-02", period: "2026-12", kind: "dues", counterparty: "Someone", amount: 5, ref: "u" },
    ],
    sheet: { replace_from: "2026-01-01", synced_at: "2026-12-20T10:00:00Z", rows: [{ date: "12/1/26", description: "December26 Rent", from: "Member A", to: "Gabe", amount: 700 }] },
  }, "test");
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('fund_opening', ?)").bind(JSON.stringify({ cents: 10000, as_of: "2026-05-31", note: "from the sheet" })).run();
  await env.DB.prepare("INSERT INTO mail_failures (at, to_addr, subject, code) VALUES ('2026-12-20T10:00:00Z', 'x@example.com', 's', 'E_X')").run();
  await env.DB.prepare("INSERT INTO staged_imports (payload) VALUES ('{}')").run();
  await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, from_email, sender_verified, vendor, description, purchase_date, cents, category, status, review_reason) VALUES (1, 'email', 'a@example.com', 0, 'Store', 'Glue', '2026-12-03', 1234, 'shop_project', 'review', 'sender not verified')").run();
  await env.DB.prepare("INSERT INTO expenses (member_id, submitted_via, vendor, cents, category, status, decision_note, decided_by, decided_at) VALUES (1, 'upload', 'Shop', 500, 'operating', 'rejected', 'personal', 'admin@example.com', '2026-12-04')").run();
  await storeInvoice(env, "2026-12");
  const admin = await signIn(env, "admin@example.com");
  const pages = ["/", "/?m=2026-11", "/dues?m=2026-12", "/landlord", "/deposits", "/fund", "/compare", "/compare/fund", "/compare?m=2026-12", "/compare?m=2027-03", "/ledger", "/ledger?saved=1", "/ledger/new", "/ledger/1", "/members", "/members?e=name", "/members/1", "/members/1?ok=1", "/members/1?e=1", "/import", "/admin", "/admin?m=added", "/expenses", "/expenses/1", "/expenses/2", "/invoices", "/invoices?err=1", "/invoices/2026-12", "/invoices/2027-06", "/invoices/rules", "/me", "/me?member=1", "/nope"];
  for (const p of pages) {
    const res = await call(env, p, { cookie: admin });
    assert.ok([200, 404].includes(res.status), `${p} ${res.status}`);
    checkPage(p, await res.text());
  }
  const member = await signIn(env, "a@example.com");
  for (const p of ["/me", "/me/expenses", "/me/expenses?ok=1", "/me/expenses/new"]) checkPage(p, await (await call(env, p, { cookie: member })).text());
  const bad = await call(env, "/me/expenses", { method: "POST", cookie: member, form: { amount: "x" } });
  checkPage("/me/expenses (error)", await bad.text());
  for (const p of ["/login", "/login?e=1", "/verify?t=abc"]) checkPage(p, await (await call(env, p)).text());
  checkPage("/login (sent)", await (await call(env, "/login", { method: "POST", form: { email: "nobody@example.com" } })).text());
  const mail = env.__sent[env.__sent.length - 1];
  checkPage("sign-in mail", `${mail.subject}\n${mail.text}`);
  const imp = await call(env, "/import", { method: "POST", cookie: admin, form: { payload: JSON.stringify({ ledger: [{ date: "bad" }] }) } });
  checkPage("/import (result)", await imp.text());
  const ledgerErr = await call(env, "/ledger/new", { method: "POST", cookie: admin, form: { date: "x", kind: "dues", amount: "y" } });
  checkPage("/ledger/new (error)", await ledgerErr.text());
});

test("phone: every table on the main pages scrolls inside its own box", async () => {
  const env = await invoiceEnv({});
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  await storeInvoice(env, P);
  await handleExpenseEmail({ from: "x@example.net", raw: "From: x@example.net\r\nSubject: Receipt\r\n\r\nTotal $12.00", setReject() {} }, env, {});
  const admin = await signIn(env, "admin@example.com");
  for (const p of ["/", "/expenses", "/expenses/1", `/invoices`, `/invoices/${P}`, "/dues", "/fund", "/me?member=1"]) {
    const html = await (await call(env, p, { cookie: admin })).text();
    const app = html.replace(/<div id="invhtml"[\s\S]*?<pre class="inv"/, "<pre"); // the email preview keeps Jesse's table and has its own scroll box
    const tables = app.match(/<table\b/g) || [];
    const wrapped = app.match(/<div class="scroll"><table\b/g) || [];
    assert.equal(wrapped.length, tables.length, `${p}: every table is in a .scroll box`);
  }
  const css = readFileSync(SRC + "lib.js", "utf8");
  assert.match(css, /@media \(max-width:600px\)\{.*\.row2\{grid-template-columns:1fr\}/, "two-column forms stack on a phone");
  assert.match(css, /\.btn\.small\{min-height:44px/, "small buttons are 44px tall");
  assert.match(css, /nav\.sub a,\.monthnav a,p\.back a\{display:inline-flex;align-items:center;min-height:44px\}/, "nav and back links are 44px tall");
  assert.match(css, /table\.t a\{display:inline-flex;align-items:center;min-height:44px\}/, "links in tables are 44px tall on a phone");
  assert.match(css, /\.decide \.btn\.small\{width:100%/, "approve and reject buttons are full width on a phone");
});

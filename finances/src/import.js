// Import: applies a JSON payload (pasted on /import or staged in D1 by a monthly routine) to D1.
// Validates strictly, collects per-row errors (row index + field only, never member data), never aborts the
// whole import for one bad row, and records a summary in `imports`.
import { toCents, validPeriod, addMonths, periodOf, nowIso } from "./lib.js";
import { recomputeInvoices } from "./invoices.js";
import { plain } from "./text.js";
import { audit } from "./records.js";

// Problems are reported as "section[row].field: what"; the "what" comes from text.json.
const W = (key, vars) => plain(`import.errors.${key}`, vars);

export const MAX_STAGED_BYTES = 1024 * 1024;

const MEMBER_TYPES = ["full", "flex", "flex_laser", "other"];
const PAYS_BY = ["amex_zelle", "sofi_zelle", "novo_chase", "direct_ach", "other", "none"];
const STATUSES = ["active", "paused", "leaving", "left", "joining"];
export const KINDS = ["dues", "dues_offset", "deposit_in", "deposit_refund", "landlord_invoice", "landlord_payment", "expense", "reimbursement", "other_in", "other_out"];
export const ACCOUNTS = ["amex_business", "sofi_personal", "chase_bkia", "direct_ach", "member_paid", "other"];
export const SOURCES = ["zelle_alert", "sofi_alert", "novo_alert", "invoice", "member_reply", "gabe", "receipt", "sheet", "inferred", "manual"];
export const CONFIDENCE = ["confirmed", "inferred", "unverified"];
export const LINES = ["rent", "electricity", "other"];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "2026-11-29" | "11/29/26" | "11/29/2026" -> "2026-11-29"; null when unreadable.
export function normDate(v) {
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return okDate(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (m) return okDate(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  return null;
}
function okDate(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
// Signed amount from a sheet cell: "-$1,234.56", "($12.00)", 750 -> cents.
export function signedCents(v) {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 100) : null;
  let s = String(v ?? "").trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  const c = toCents(s);
  return c === null ? null : neg ? -Math.abs(c) : c;
}

// In-memory member matcher (same keys as lib.findMember) so big imports don't re-query per row.
export async function memberMatcher(env) {
  const rows = (await env.DB.prepare("SELECT id, name, short, email, emails_extra, aliases FROM members").all()).results;
  const map = new Map();
  for (const r of rows) {
    for (const k of [r.name, r.short, r.email, ...(r.emails_extra || "").split("\n"), ...(r.aliases || "").split("\n")]) {
      const key = String(k || "").trim().toLowerCase();
      if (key && !map.has(key)) map.set(key, r.id);
    }
  }
  return (name) => {
    const k = String(name ?? "").trim().toLowerCase();
    return k ? map.get(k) ?? null : null;
  };
}

const isGabe = (s) => /^\s*gabe\b|ochoa/i.test(String(s || ""));
const isLandlord = (s) => /stone\s*hill/i.test(String(s || ""));

// Classify one Cost Log row from the shared sheet. `match` resolves a name to a member id.
export function classifySheetRow(row, match) {
  const desc = String(row.description || "");
  const from = String(row.from || "");
  const to = String(row.to || "");
  const cat = String(row.category || "");
  const date = normDate(row.date);
  const datePeriod = date ? periodOf(date) : null;
  let m;
  // Landlord invoice lines: "Invoice 1234 Rent" / "Invoice #1234 Electricity" / "Invoice 1234 Heat" (dated the 25th, bill next month)
  if ((m = desc.match(/invoice\s*#?\s*([A-Za-z0-9-]+)\s+(rent|electric\w*|heat\w*)/i)) && (isLandlord(from) || !from)) {
    return { kind: "landlord_invoice", period: datePeriod ? addMonths(datePeriod, 1) : null, member_id: null, invoice_no: m[1], line: /^rent$/i.test(m[2]) ? "rent" : /^heat/i.test(m[2]) ? "other" : "electricity" };
  }
  // "<Month>26 Rent", "Nov26 Rent", "nov 26 rent"
  if ((m = desc.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?(\d{2})\s*rent\b/i))) {
    const period = `20${m[2]}-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, "0")}`;
    if (isLandlord(to)) return { kind: "landlord_payment", period, member_id: null };
    const mem = match(from);
    if (mem && !isGabe(from)) return { kind: "dues", period, member_id: mem };
    if (isGabe(to)) return { kind: "dues", period, member_id: null }; // dues from someone we can't name
    return { kind: "other", period, member_id: null };
  }
  if (/bookkeeping|bkia fund coverage|electricity\s*(&|and)\s*internet/i.test(desc + " " + cat)) {
    return { kind: "internal", period: datePeriod, member_id: null };
  }
  if (/deposit/i.test(desc + " " + cat)) {
    if (isGabe(from) && !isGabe(to)) return { kind: "deposit_refund", period: datePeriod, member_id: match(to) };
    const fromDesc = desc.replace(/deposit|refund|security|[-\u2013\u2014:()#]/gi, " ").replace(/\s+/g, " ").trim();
    return { kind: "deposit_in", period: datePeriod, member_id: match(fromDesc) ?? match(from) };
  }
  if (/verizon/i.test(desc) || /^vendor$/i.test(from.trim()) || /^vendor$/i.test(to.trim())) {
    return { kind: "expense", period: datePeriod, member_id: null };
  }
  return { kind: "other", period: datePeriod, member_id: null };
}

function str(v, max = 500) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
function list(v) {
  if (v === null || v === undefined) return null;
  const arr = Array.isArray(v) ? v : String(v).split(/\n|,/);
  const out = arr.map((x) => String(x ?? "").trim()).filter(Boolean);
  return out.length ? out.join("\n") : null;
}
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

// Apply an import payload. Returns a summary; never throws for bad rows.
export async function applyImport(env, payload, source = "paste") {
  const summary = {
    members: { inserted: 0, updated: 0 },
    expected: { upserted: 0 },
    ledger: { inserted: 0, updated: 0, skipped: 0, deleted: 0 },
    sheet: { deleted: 0, inserted: 0, kinds: {} },
    recomputed: [],
    errors: [],
  };
  const err = (section, i, field, what) => { if (summary.errors.length < 200) summary.errors.push(`${section}${i === null ? "" : `[${i}]`}${field ? `.${field}` : ""}: ${what}`); };
  if (!isObj(payload)) {
    err("payload", null, null, W("must_be_object"));
    return summary;
  }
  const src = `${String(source).slice(0, 60)}${payload.source ? ` · ${String(payload.source).slice(0, 60)}` : ""}`;
  const imp = await env.DB.prepare("INSERT INTO imports (source, summary) VALUES (?, ?) RETURNING id").bind(src, "{}").first();
  const importId = imp.id;
  summary.import_id = importId;
  const touched = new Set(); // periods whose expected amounts changed
  const billTouched = new Set(); // periods whose landlord bill lines changed

  // ---- members (upsert by name)
  if (payload.members !== undefined) {
    if (!Array.isArray(payload.members)) err("members", null, null, W("must_be_list"));
    else for (const [i, r] of payload.members.entries()) {
      try {
        if (!isObj(r)) { err("members", i, null, W("row_object")); continue; }
        const name = str(r.name, 120);
        if (!name) { err("members", i, "name", W("required")); continue; }
        const set = {};
        let bad = false;
        const check = (field, ok, what) => { if (!ok) { err("members", i, field, what); bad = true; } return ok; };
        if (r.short !== undefined) set.short = str(r.short, 80);
        if (r.email !== undefined) { const e = str(r.email, 200); if (check("email", !e || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e), W("not_email"))) set.email = e ? e.toLowerCase() : null; }
        if (r.emails_extra !== undefined) { const l = list(r.emails_extra); set.emails_extra = l ? l.toLowerCase() : null; }
        if (r.aliases !== undefined) set.aliases = list(r.aliases);
        if (r.type !== undefined && check("type", MEMBER_TYPES.includes(r.type), W("unknown_type"))) set.type = r.type;
        if (r.pays_by !== undefined && check("pays_by", PAYS_BY.includes(r.pays_by), W("unknown_value"))) set.pays_by = r.pays_by;
        if (r.status !== undefined && check("status", STATUSES.includes(r.status), W("unknown_status"))) set.status = r.status;
        if (r.dues !== undefined) { const c = toCents(r.dues); if (check("dues", c !== null && c >= 0, W("not_amount"))) set.dues_cents = c; }
        if (r.deposit !== undefined) { const c = r.deposit === null || r.deposit === "" ? null : toCents(r.deposit); if (check("deposit", r.deposit === null || r.deposit === "" || (c !== null && c >= 0), W("not_amount"))) set.deposit_cents = c; }
        if (r.split_weight !== undefined) { const w = r.split_weight === null || r.split_weight === "" ? null : Number(r.split_weight); if (check("split_weight", w === null || (Number.isFinite(w) && w >= 0), W("not_number"))) set.split_weight = w; }
        if (r.notes !== undefined) set.notes = str(r.notes, 2000);
        if (r.sort !== undefined) { const n = Number(r.sort); if (check("sort", Number.isInteger(n), W("not_whole"))) set.sort = n; }
        if (bad) continue;
        const existing = await env.DB.prepare("SELECT id FROM members WHERE lower(name) = lower(?)").bind(name).first();
        const cols = Object.keys(set);
        if (existing) {
          if (cols.length) await env.DB.prepare(`UPDATE members SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).bind(...cols.map((c) => set[c]), nowIso(), existing.id).run();
          summary.members.updated++;
        } else {
          await env.DB.prepare(`INSERT INTO members (name${cols.map((c) => `, ${c}`).join("")}) VALUES (?${cols.map(() => ", ?").join("")})`).bind(name, ...cols.map((c) => set[c])).run();
          summary.members.inserted++;
        }
      } catch (e) {
        err("members", i, null, W("could_not_save", { name: e && e.name ? e.name : "error" }));
      }
    }
  }

  const match = await memberMatcher(env);

  // ---- expected
  if (payload.expected !== undefined) {
    if (!Array.isArray(payload.expected)) err("expected", null, null, W("must_be_list"));
    else for (const [i, r] of payload.expected.entries()) {
      if (!isObj(r)) { err("expected", i, null, W("row_object")); continue; }
      const mid = match(r.member);
      if (!mid) { err("expected", i, "member", W("no_member")); continue; }
      if (!validPeriod(r.period)) { err("expected", i, "period", W("period")); continue; }
      const c = toCents(r.amount);
      if (c === null || c < 0) { err("expected", i, "amount", W("not_amount")); continue; }
      await env.DB.prepare("INSERT INTO expected (member_id, period, cents, note) VALUES (?,?,?,?) ON CONFLICT(member_id, period) DO UPDATE SET cents = excluded.cents, note = excluded.note")
        .bind(mid, r.period, c, str(r.note, 300)).run();
      summary.expected.upserted++;
      touched.add(r.period);
    }
  }

  // ---- ledger
  if (payload.ledger !== undefined) {
    // one query for existing refs (D1 counts every query against a per-invocation limit)
    const byRef = new Map();
    if (Array.isArray(payload.ledger) && payload.ledger.length) {
      for (const x of (await env.DB.prepare("SELECT * FROM ledger WHERE source_ref IS NOT NULL").all()).results) byRef.set(x.source_ref, x);
    }
    if (!Array.isArray(payload.ledger)) err("ledger", null, null, W("must_be_list"));
    else for (const [i, r] of payload.ledger.entries()) {
      try {
        if (!isObj(r)) { err("ledger", i, null, W("row_object")); continue; }
        const row = validateLedgerRow(r, match, (field, what) => err("ledger", i, field, what));
        if (!row) continue;
        const ref = row.source_ref;
        const existing = ref ? byRef.get(ref) || null : null;
        if (existing) {
          if (existing.expense_id) { err("ledger", i, "ref", W("ref_expense")); summary.ledger.skipped++; continue; }
          const same = LEDGER_COLS.every((c) => (existing[c] ?? null) === (row[c] ?? null));
          if (same) { summary.ledger.skipped++; continue; }
          await env.DB.prepare(`UPDATE ledger SET ${LEDGER_COLS.map((c) => `${c} = ?`).join(", ")}, import_id = ?, updated_at = ? WHERE id = ?`)
            .bind(...LEDGER_COLS.map((c) => row[c]), importId, nowIso(), existing.id).run();
          byRef.set(ref, { ...existing, ...row });
          summary.ledger.updated++;
          if (existing.kind === "landlord_invoice") billTouched.add(existing.period);
        } else {
          const ins = await env.DB.prepare(`INSERT INTO ledger (${LEDGER_COLS.join(", ")}, source_ref, import_id) VALUES (${LEDGER_COLS.map(() => "?").join(", ")}, ?, ?) RETURNING id`)
            .bind(...LEDGER_COLS.map((c) => row[c]), ref, importId).first();
          if (ref) byRef.set(ref, { ...row, id: ins.id, expense_id: null });
          summary.ledger.inserted++;
        }
        if (row.kind === "landlord_invoice") billTouched.add(row.period);
      } catch (e) {
        err("ledger", i, null, W("could_not_save", { name: e && e.name ? e.name : "error" }));
      }
    }
  }

  // ---- delete_refs
  if (payload.delete_refs !== undefined) {
    if (!Array.isArray(payload.delete_refs)) err("delete_refs", null, null, W("must_be_list"));
    else for (const [i, ref] of payload.delete_refs.entries()) {
      const r = str(ref, 300);
      if (!r) { err("delete_refs", i, null, W("empty_ref")); continue; }
      const row = await env.DB.prepare("SELECT id, kind, period, expense_id FROM ledger WHERE source_ref = ?").bind(r).first();
      if (!row) { err("delete_refs", i, null, W("no_ref")); continue; }
      if (row.expense_id) { err("delete_refs", i, null, W("delete_expense")); continue; }
      await env.DB.prepare("DELETE FROM ledger WHERE id = ?").bind(row.id).run();
      summary.ledger.deleted++;
      if (row.kind === "landlord_invoice") billTouched.add(row.period);
    }
  }

  // ---- sheet snapshot
  if (payload.sheet !== undefined) {
    const s = payload.sheet;
    const from = isObj(s) ? normDate(s.replace_from) : null;
    if (!isObj(s)) err("sheet", null, null, W("row_object"));
    else if (!from) err("sheet", null, "replace_from", W("replace_from"));
    else if (!Array.isArray(s.rows)) err("sheet", null, "rows", W("must_be_list"));
    else {
      const stmts = [];
      const inserts = [];
      const values = [];
      for (const [i, r] of s.rows.entries()) {
        if (!isObj(r)) { err("sheet.rows", i, null, W("row_object")); continue; }
        const date = normDate(r.date);
        if (!date) { err("sheet.rows", i, "date", W("bad_date")); continue; }
        if (date < from) { err("sheet.rows", i, "date", W("before_from")); continue; }
        const cents = signedCents(r.amount);
        if (cents === null) { err("sheet.rows", i, "amount", W("not_amount")); continue; }
        const c = classifySheetRow(r, match);
        summary.sheet.kinds[c.kind] = (summary.sheet.kinds[c.kind] || 0) + 1;
        values.push([importId, date, str(r.description, 300), str(r.from, 120), str(r.to, 120), str(r.method, 120), cents, str(r.category, 120), str(r.notes, 1000), c.period, c.kind, c.member_id]);
      }
      // D1 allows 100 bound parameters per query: 8 rows × 12 columns per INSERT.
      for (let k = 0; k < values.length; k += 8) {
        const chunk = values.slice(k, k + 8);
        inserts.push(env.DB.prepare(`INSERT INTO sheet_rows (import_id, row_date, description, from_party, to_party, method, cents, category, notes, period, kind, member_id) VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?)").join(", ")}`).bind(...chunk.flat()));
      }
      const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM sheet_rows WHERE row_date >= ?").bind(from).first();
      stmts.push(env.DB.prepare("DELETE FROM sheet_rows WHERE row_date >= ?").bind(from), ...inserts);
      const synced = str(s.synced_at, 40) || nowIso();
      stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('sheet_synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(synced));
      await env.DB.batch(stmts);
      summary.sheet.deleted = before.n;
      summary.sheet.inserted = values.length;
    }
  }

  // ---- member invoices that may need recomputing (drafted/sent ones are left alone by recomputeInvoices)
  summary.recomputed = await recomputeFor(env, billTouched, touched);

  await env.DB.prepare("UPDATE imports SET summary = ? WHERE id = ?").bind(JSON.stringify(summary), importId).run();
  return summary;
}

// Recompute member invoices: always for periods whose landlord bill changed; for periods whose expected amounts
// changed only when that period has a landlord bill. recomputeInvoices leaves drafted/sent invoices alone.
export async function recomputeFor(env, billPeriods = [], expectedPeriods = []) {
  const want = new Set([...billPeriods].filter(validPeriod));
  for (const p of [...expectedPeriods].filter(validPeriod)) {
    if (want.has(p)) continue;
    const has = await env.DB.prepare("SELECT 1 AS x FROM ledger WHERE period = ? AND kind = 'landlord_invoice' LIMIT 1").bind(p).first();
    if (has) want.add(p);
  }
  const done = [];
  for (const p of [...want].sort()) {
    try {
      await recomputeInvoices(env, p);
      done.push(p);
    } catch (e) {
      console.log("recomputeInvoices failed", e && e.name ? e.name : "error");
    }
  }
  return done;
}

export const LEDGER_COLS = ["txn_date", "period", "kind", "member_id", "counterparty", "cents", "account", "source", "confidence", "personal", "suite", "invoice_no", "line", "note"];

// Validate one ledger row (import JSON or the edit form). Returns a row with LEDGER_COLS + source_ref, or null.
export function validateLedgerRow(r, match, err) {
  let ok = true;
  const fail = (f, w) => { err(f, w); ok = false; };
  const txn_date = normDate(r.date);
  if (!txn_date) fail("date", W("date"));
  const period = r.period === undefined || r.period === null || r.period === "" ? (txn_date ? periodOf(txn_date) : null) : r.period;
  if (!validPeriod(period)) fail("period", W("period"));
  if (!KINDS.includes(r.kind)) fail("kind", W("unknown_kind"));
  let member_id = null;
  if (r.member !== undefined && r.member !== null && String(r.member).trim() !== "") {
    member_id = match(r.member);
    if (!member_id) fail("member", W("no_member"));
  }
  const cents = toCents(r.amount);
  if (cents === null) fail("amount", W("not_amount"));
  else if (cents < 0) fail("amount", W("positive"));
  const account = r.account === undefined || r.account === null || r.account === "" ? "other" : r.account;
  if (!ACCOUNTS.includes(account)) fail("account", W("unknown_account"));
  const source = r.source === undefined || r.source === null || r.source === "" ? "manual" : r.source;
  if (!SOURCES.includes(source)) fail("source", W("unknown_source"));
  const confidence = r.confidence === undefined || r.confidence === null || r.confidence === "" ? "confirmed" : r.confidence;
  if (!CONFIDENCE.includes(confidence)) fail("confidence", W("unknown_value"));
  const line = str(r.line, 20);
  if (line && !LINES.includes(line)) fail("line", W("line"));
  const p = r.personal;
  const personal = p === true || p === 1 || p === "1" || p === "true" || p === "on" || p === "yes" ? 1 : 0;
  if (!ok) return null;
  return {
    txn_date, period, kind: r.kind, member_id, counterparty: str(r.counterparty, 200), cents, account, source, confidence, personal,
    suite: str(r.suite, 20), invoice_no: str(r.invoice_no, 60), line, note: str(r.note, 1000), source_ref: str(r.ref, 300),
  };
}

// Staged imports: a routine inserts JSON into staged_imports through the D1 API; this applies them.
export async function processStaged(env, limit = 5) {
  const rows = (await env.DB.prepare("SELECT id, payload FROM staged_imports WHERE processed_at IS NULL ORDER BY id LIMIT ?").bind(limit).all()).results;
  let done = 0;
  for (const r of rows) {
    let result;
    try {
      if (new TextEncoder().encode(r.payload).length > MAX_STAGED_BYTES) result = { errors: [W("too_big")] };
      else {
        let payload;
        try { payload = JSON.parse(r.payload); } catch { payload = undefined; }
        result = payload === undefined ? { errors: [W("not_json")] } : await applyImport(env, payload, `staged #${r.id}`);
      }
    } catch (e) {
      result = { errors: [W("failed", { name: e && e.name ? e.name : "error" })] };
    }
    await env.DB.prepare("UPDATE staged_imports SET processed_at = ?, result = ? WHERE id = ?").bind(nowIso(), JSON.stringify(result), r.id).run();
    await audit(env, "system", "import_staged", `staged:${r.id}`, { errors: (result.errors || []).length });
    done++;
  }
  return done;
}

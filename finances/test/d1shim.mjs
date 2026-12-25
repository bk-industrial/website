// Minimal D1 stand-in for local tests, on Node's built-in node:sqlite (no npm installs).
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args.map((a) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a))); }
  async first(col) {
    const row = this.db.prepare(this.sql).get(...this.args);
    if (!row) return null;
    const o = { ...row };
    return col ? o[col] : o;
  }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args).map((r) => ({ ...r })), success: true }; }
  async run() {
    const s = this.db.prepare(this.sql);
    if (/\breturning\b/i.test(this.sql)) return { results: s.all(...this.args).map((r) => ({ ...r })), success: true, meta: {} };
    const r = s.run(...this.args);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async raw() { return this.db.prepare(this.sql).all(...this.args).map((r) => Object.values(r)); }
}

export function makeD1(schemaPath) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  if (schemaPath) db.exec(readFileSync(schemaPath, "utf8"));
  return {
    _db: db,
    prepare: (sql) => new Stmt(db, sql),
    async batch(stmts) { const out = []; db.exec("BEGIN"); try { for (const s of stmts) out.push(await s.run()); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } return out; },
    async exec(sql) { db.exec(sql); return { count: 1 }; },
  };
}

// In-memory KV
export function makeKV() {
  const m = new Map();
  return {
    _m: m,
    async put(k, v, opts) { m.set(k, { v: v instanceof ArrayBuffer ? new Uint8Array(v) : v, meta: opts?.metadata ?? null }); },
    async get(k, type) { const e = m.get(k); if (!e) return null; if (type === "arrayBuffer") return e.v instanceof Uint8Array ? e.v.buffer : new TextEncoder().encode(e.v).buffer; return typeof e.v === "string" ? e.v : new TextDecoder().decode(e.v); },
    async getWithMetadata(k, type) { const e = m.get(k); return { value: e ? await this.get(k, type) : null, metadata: e?.meta ?? null }; },
    async delete(k) { m.delete(k); },
    async list({ prefix = "", cursor } = {}) { const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })); return { keys, list_complete: true, cursor: undefined }; },
  };
}

// Captures mail instead of sending it.
export function makeMailer() {
  const sent = [];
  class FakeEmailMessage { constructor(from, to, raw) { this.from = from; this.to = to; this.raw = raw; } }
  const binding = { failWith: null, async send(msg) { if (binding.failWith) { const e = new Error("refused"); e.code = binding.failWith; throw e; } sent.push(msg); } };
  return { sent, EmailMessage: FakeEmailMessage, binding };
}

export function decodeMime(raw) {
  const parts = raw.split("\r\n\r\n");
  const body = parts.slice(1).join("\r\n\r\n").replace(/\r\n/g, "");
  try { return Buffer.from(body, "base64").toString("utf8"); } catch { return body; }
}

// Build an env with all bindings for tests.
export function makeEnv(schemaPath) {
  const mail = makeMailer();
  return { DB: makeD1(schemaPath), RECEIPTS: makeKV(), BACKUPS: makeKV(), MAILER: mail.binding, __sent: mail.sent };
}

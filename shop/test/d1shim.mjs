// Minimal D1 stand-in for local tests, on Node's built-in node:sqlite (no npm installs).
// Adapted from finances/test/d1shim.mjs.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args.map((a) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a))); }
  async first(col) {
    const s = this.db.prepare(this.sql);
    // INSERT/DELETE ... RETURNING must run even when only the first row is read.
    const row = /\breturning\b/i.test(this.sql) ? s.all(...this.args)[0] : s.get(...this.args);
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
}

export function makeD1(schemaPath) {
  const db = new DatabaseSync(":memory:");
  if (schemaPath) db.exec(readFileSync(schemaPath, "utf8"));
  return { _db: db, prepare: (sql) => new Stmt(db, sql), async exec(sql) { db.exec(sql); return { count: 1 }; } };
}

// In-memory KV
export function makeKV() {
  const m = new Map();
  return {
    _m: m,
    async put(k, v, opts) { m.set(k, { v: v instanceof ArrayBuffer ? new Uint8Array(v) : v, meta: opts?.metadata ?? null }); },
    async get(k) { const e = m.get(k); return e ? (e.v instanceof Uint8Array ? e.v.buffer : new TextEncoder().encode(e.v).buffer) : null; },
    async getWithMetadata(k) { const e = m.get(k); return { value: e ? await this.get(k) : null, metadata: e?.meta ?? null }; },
  };
}

// Captures mail instead of sending it.
export function makeMailer() {
  const sent = [];
  return { sent, binding: { async send(msg) { sent.push(msg); } } };
}

export function decodeMime(raw) {
  const [head, ...rest] = raw.split("\r\n\r\n");
  const subject = (head.match(/^Subject: =\?UTF-8\?B\?(.*)\?=$/m) || [])[1];
  return {
    head,
    subject: subject ? Buffer.from(subject, "base64").toString("utf8") : null,
    text: Buffer.from(rest.join("\r\n\r\n").replace(/\r\n/g, ""), "base64").toString("utf8"),
  };
}

export function makeEnv(schemaPath) {
  const mail = makeMailer();
  return { DB: makeD1(schemaPath), PHOTOS: makeKV(), MAILER: mail.binding, __sent: mail.sent };
}

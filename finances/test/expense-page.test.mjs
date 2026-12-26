// The /expense page: one place to submit an expense, linked from the shop home. Invented data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { makeEnv } from "./d1shim.mjs";
import worker from "../src/index.js";

const SCHEMA = fileURLToPath(new URL("../schema.sql", import.meta.url));
const BASE = "https://shop.bkindustrial.art/finances";
function mkCtx() { const p = []; return { waitUntil(x) { p.push(x); }, passThroughOnException() {}, async flush() { await Promise.all(p); } }; }
async function call(env, path, { method = "GET", form, body, cookie, origin = BASE } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (method === "POST" && origin) headers.origin = origin;
  if (form) { body = new URLSearchParams(form).toString(); headers["content-type"] = "application/x-www-form-urlencoded"; }
  const ctx = mkCtx();
  const res = await worker.fetch(new Request(BASE + path, { method, headers, body, redirect: "manual" }), env, ctx);
  await ctx.flush();
  return res;
}
async function setup() {
  const env = makeEnv(SCHEMA);
  await env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status) VALUES ('Test Member A', 'Member A', 'a@example.com', 'full', 75000, 'amex_zelle', 'active')").run();
  await env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status) VALUES ('Test Member B', 'Member B', 'b@example.com', 'full', 75000, 'amex_zelle', 'active')").run();
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  return env;
}
// Sign in from the expense page: the link carries n=expense and lands back on /expense.
async function signInFromPage(env, email) {
  const check = await call(env, "/login", { method: "POST", form: { email, next: "expense" } });
  assert.match(await check.text(), /href="\/finances\/expense"/, "the check-your-email page leads back to the expense page");
  const text = env.__sent[env.__sent.length - 1].text;
  const m = text.match(/verify\?t=([a-f0-9]{64})&n=expense/);
  assert.ok(m, "the link comes back to the expense page");
  const form = await (await call(env, `/verify?t=${m[1]}&n=expense`)).text();
  assert.match(form, /name="n" value="expense"/);
  const res = await call(env, "/verify", { method: "POST", form: { t: m[1], n: "expense" } });
  assert.equal(res.headers.get("location"), "/finances/expense");
  return res.headers.get("set-cookie").split(";")[0];
}
const upload = (fields, withFile = true) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (withFile) fd.append("file", new Blob(["%PDF-1.4\n%%EOF\n"], { type: "application/pdf" }), "r.pdf");
  return fd;
};

test("signed out, the page asks for an email and says how it works", async () => {
  const env = await setup();
  const res = await call(env, "/expense");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Bought something for the shop\?/);
  assert.match(html, /name="next" value="expense"/);
  assert.match(html, /action="\/finances\/login"/);
  assert.match(html, /expenses@bkindustrial\.art/);
  assert.match(html, /up to \$100\.00/);
});

test("a member signs in from the page, uploads, and lands back on it with a thank-you", async () => {
  const env = await setup();
  const cookie = await signInFromPage(env, "a@example.com");
  const page = await (await call(env, "/expense", { cookie })).text();
  assert.match(page, /name="back" value="expense"/);
  assert.match(page, /action="\/finances\/me\/expenses"/);
  assert.doesNotMatch(page, /Choose a member/, "members only submit their own");
  const res = await call(env, "/me/expenses", { method: "POST", cookie, body: upload({ amount: "42.00", vendor: "Paint Shop", description: "Primer", category: "shop_project", back: "expense" }) });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/finances/expense?ok=1");
  const done = await (await call(env, "/expense?ok=1", { cookie })).text();
  assert.match(done, /comes off your next invoice/);
  assert.match(done, /Got another one\?/);
  const row = await env.DB.prepare("SELECT member_id, status FROM expenses WHERE id = 1").first();
  assert.deepEqual(row, { member_id: 1, status: "approved" });
  // a mistake keeps them on the page's form
  const bad = await call(env, "/me/expenses", { method: "POST", cookie, body: upload({ amount: "", vendor: "x", description: "y", back: "expense" }) });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /name="back" value="expense"/);
});

test("over the limit it says a board member will look; nobody sees someone else's", async () => {
  const env = await setup();
  const a = await signInFromPage(env, "a@example.com");
  await call(env, "/me/expenses", { method: "POST", cookie: a, body: upload({ amount: "250", vendor: "Lumber Yard", description: "Bench top", category: "shop_project", back: "expense" }) });
  assert.match(await (await call(env, "/expense?ok=1", { cookie: a })).text(), /will take a look/);
  const b = await signInFromPage(env, "b@example.com");
  assert.doesNotMatch(await (await call(env, "/expense?ok=1", { cookie: b })).text(), /Thanks/);
});

test("an admin records one for any member from the same page", async () => {
  const env = await setup();
  const cookie = await signInFromPage(env, "admin@example.com");
  const page = await (await call(env, "/expense", { cookie })).text();
  assert.match(page, /Choose a member/);
  assert.match(page, /action="\/finances\/expenses\/new"/);
  const res = await call(env, "/expenses/new", { method: "POST", cookie, body: upload({ member_id: "2", amount: "300", vendor: "Hardware", description: "Clamps", category: "shop_project", back: "expense" }, false) });
  assert.equal(res.headers.get("location"), "/finances/expense?ok=1");
  assert.match(await (await call(env, "/expense?ok=1", { cookie })).text(), /comes off your next invoice/);
});

test("the sign-in link can only come back to the expense page", async () => {
  const env = await setup();
  await call(env, "/login", { method: "POST", form: { email: "a@example.com", next: "https://evil.example" } });
  const text = env.__sent[env.__sent.length - 1].text;
  assert.doesNotMatch(text, /&n=/);
  const tok = text.match(/verify\?t=([a-f0-9]{64})/)[1];
  const res = await call(env, "/verify", { method: "POST", form: { t: tok, n: "https://evil.example" } });
  assert.equal(res.headers.get("location"), "/finances/me");
  // someone who isn't a member or admin gets the same answer and no mail
  const before = env.__sent.length;
  await call(env, "/login", { method: "POST", form: { email: "stranger@example.com", next: "expense" } });
  assert.equal(env.__sent.length, before);
});

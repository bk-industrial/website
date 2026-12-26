// Page smoke tests: each page renders, uses text.json, and leaves no {placeholder} or key name showing.
// Invented items and example.com addresses only.
import "./hooks.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { makeEnv, decodeMime } from "./d1shim.mjs";
import { TEXT } from "./source.mjs";

const { default: worker } = await import("../src/index.js");
const { t, tPlain } = await import("../src/text.js");

const SCHEMA = fileURLToPath(new URL("../schema.sql", import.meta.url));
const BASE = "https://shop.bkindustrial.art";
const ADMIN = "admin@example.com";
const ALERTS = "alerts@example.com";

function setup() {
  const env = makeEnv(SCHEMA);
  const db = env.DB._db;
  const add = db.prepare("INSERT INTO items (slug, name, kind, area, make, model, manual_url, info_url, notes, buy_url, options, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  add.run("test-saw", "Test Saw", "machine", "Test Area", "Test Make", "TS-1", "https://example.com/manual", "https://example.com/safety", null, null, null, 1);
  add.run("other", "Anything else", "machine", null, null, null, null, null, null, null, null, 99);
  add.run("test-glue", "Test Glue", "supply", "Test Area", null, null, null, null, "Ask before using the big bottle. https://example.com/glue-notes", "https://example.com/glue", null, 2);
  add.run("test-screws", "Test Screws", "supply", null, null, null, null, null, null, null, "Size A\nSize B", 3);
  db.prepare("INSERT INTO alert_recipients (email) VALUES (?)").run(ALERTS);
  db.prepare("INSERT INTO admin_emails (email) VALUES (?)").run(ADMIN);
  return env;
}

function mkCtx() {
  const p = [];
  return { waitUntil(x) { p.push(x); }, passThroughOnException() {}, async flush() { await Promise.all(p); } };
}

async function call(env, path, { method = "GET", form, multipart, cookie, origin = BASE } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (method === "POST" && origin) headers.origin = origin;
  let body;
  if (form) { body = new URLSearchParams(form).toString(); headers["content-type"] = "application/x-www-form-urlencoded"; }
  if (multipart) { body = new FormData(); for (const [k, v] of Object.entries(multipart)) body.append(k, v); }
  const ctx = mkCtx();
  const res = await worker.fetch(new Request(BASE + path, { method, headers, body, redirect: "manual" }), env, ctx);
  await ctx.flush();
  return res;
}

// What a person sees: the page without its <style> and <script>.
const visible = (html) => html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script>[\s\S]*?<\/script>/g, "");
const KEY_NAME = new RegExp(`\\b(${Object.keys(TEXT).filter((k) => !k.startsWith("_")).join("|")})\\.[a-zA-Z]+(\\.[a-zA-Z]+)*\\b`);

function checkText(text, what) {
  assert.doesNotMatch(text, /\{\w+\}/, `${what} shows an unfilled {placeholder}`);
  const key = visible(text).replace(/https?:\/\/\S+/g, "").replace(/\b[\w.-]+@[\w.-]+/g, "").match(KEY_NAME);
  assert.equal(key, null, `${what} shows a text key instead of words: ${key && key[0]}`);
}

async function getPage(env, path, opts = {}, status = 200) {
  const res = await call(env, path, opts);
  assert.equal(res.status, status, `${path} status`);
  const html = await res.text();
  checkText(html, path);
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(js), `${path} has a script that doesn't parse`);
  return html;
}

async function signIn(env) {
  const before = env.__sent.length;
  const res = await call(env, "/admin/login", { method: "POST", form: { email: ADMIN } });
  assert.equal(res.status, 200);
  assert.equal(env.__sent.length, before + 1, "a sign-in mail was sent");
  const mail = decodeMime(env.__sent.at(-1).raw);
  assert.equal(env.__sent.at(-1).to, ADMIN);
  assert.equal(mail.subject, tPlain("email.signIn.subject"));
  checkText(mail.text, "sign-in email");
  const token = mail.text.match(/verify\?t=([a-f0-9]{64})/)[1];
  await getPage(env, `/admin/verify?t=${token}`);
  const v = await call(env, "/admin/verify", { method: "POST", form: { t: token } });
  assert.equal(v.status, 303);
  return v.headers.get("set-cookie").split(";")[0];
}

test("home lists machines and supplies", async () => {
  const env = setup();
  const html = await getPage(env, "/");
  assert.ok(html.includes(t("home.heading")));
  assert.ok(html.includes(t("home.intro")));
  assert.ok(html.includes("Test Saw") && html.includes("Test Glue"));
  assert.ok(html.includes('href="/finances"'), "the finances link is in the footer");
  assert.ok(html.includes('href="/list"'));
  assert.ok(html.includes(`href="/expense">${t("home.expense")}`), "the home page offers the expense page");
  assert.ok(html.includes(`href="/expense">${t("site.nav.expenses")}`), "and so does the nav");
});

test("the short expense addresses lead to the expense page", async () => {
  const env = setup();
  for (const p of ["/expense", "/expenses", "/expense/"]) {
    const res = await call(env, p);
    assert.equal(res.status, 302, p);
    assert.equal(res.headers.get("location"), "/finances/expense");
  }
});

test("a machine's scan page, then its problem and unsafe forms", async () => {
  const env = setup();
  const html = await getPage(env, "/s/test-saw");
  assert.ok(html.includes(t("scan.problem")) && html.includes(t("scan.unsafe")) && html.includes(t("scan.manual")));
  assert.ok(html.includes('href="/s/test-saw?k=problem"'));
  const form = await getPage(env, "/s/test-saw?k=problem");
  assert.ok(form.includes(t("scan.whatsWrong")) && form.includes(t("scan.send")));
  assert.equal((form.match(/type="submit"/g) || []).length, 1, "one Send button");
  await getPage(env, "/s/test-saw?k=unsafe");
  await getPage(env, "/s/other");
});

test("a supply's scan page sends with one tap", async () => {
  const env = setup();
  const html = await getPage(env, "/s/test-glue");
  assert.ok(html.includes('name="kind" value="low"') && html.includes('name="kind" value="out"'));
  assert.ok(html.includes('href="https://example.com/glue-notes"'), "links in notes still work");
  const opts = await getPage(env, "/s/test-screws?v=Size%20B");
  assert.ok(opts.includes(t("scan.which")) && opts.includes("<option selected>Size B</option>"));
  await getPage(env, "/s/test-glue?k=low"); // older links with ?k= still work
});

test("submitting a report emails the alert list and thanks the member", async () => {
  const env = setup();
  const res = await call(env, "/s/test-saw", { method: "POST", multipart: { kind: "problem", note: "Belt slipping", name: "Test Member A" } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/s/test-saw/thanks");
  assert.equal(env.__sent.length, 1);
  assert.equal(env.__sent[0].to, ALERTS);
  const mail = decodeMime(env.__sent[0].raw);
  assert.equal(mail.subject, tPlain("email.alert.subject", { item: "Test Saw", status: tPlain("email.alert.status.problem") }));
  assert.match(mail.text, /Test Member A: Belt slipping/);
  assert.match(mail.text, /\/dashboard/);
  assert.doesNotMatch(mail.text, /Shopping list:/, "a machine alert has no shopping list line");
  checkText(mail.text, "alert email");
  checkText(mail.subject, "alert subject");
  const thanks = await getPage(env, "/s/test-saw/thanks");
  assert.ok(thanks.includes(t("thanks.sent")));

  const again = await call(env, "/s/test-saw", { method: "POST", multipart: { kind: "problem" } });
  assert.equal(again.headers.get("location"), "/s/test-saw/thanks?b=1");
  assert.equal(env.__sent.length, 1, "a +1 sends no new email");
  const bumped = await getPage(env, "/s/test-saw/thanks?b=1");
  assert.ok(bumped.includes(t("thanks.bumped")));
  const scan = await getPage(env, "/s/test-saw");
  assert.ok(scan.includes("2 people"), "the scan page shows the +1");
});

test("a supply with options, and the thanks page after it", async () => {
  const env = setup();
  const res = await call(env, "/s/test-screws", { method: "POST", multipart: { kind: "out", variant: "Size A" } });
  assert.equal(res.headers.get("location"), "/s/test-screws/thanks?v=Size+A");
  const mail = decodeMime(env.__sent[0].raw);
  assert.match(mail.subject, /Test Screws \(Size A\)/);
  assert.match(mail.text, /\/list/);
  checkText(mail.text, "supply alert email");
  const thanks = await getPage(env, "/s/test-screws/thanks?v=Size+A");
  assert.ok(thanks.includes(t("thanks.another", { item: "test screws" })));
  const page = await getPage(env, "/s/test-screws");
  assert.ok(page.includes("<b>Size A</b>"), "the page shows what's already reported");
});

test("dashboard, shopping list and QR labels for everyone", async () => {
  const env = setup();
  await call(env, "/s/test-saw", { method: "POST", multipart: { kind: "unsafe", note: "Guard is cracked" } });
  await call(env, "/s/test-glue", { method: "POST", multipart: { kind: "low" } });
  const dash = await getPage(env, "/dashboard");
  assert.ok(dash.includes(t("dashboard.unsafe")) && dash.includes("Guard is cracked"));
  assert.ok(dash.includes(t("dashboard.toBuy", { count: 1 })));
  assert.ok(!dash.includes(t("dashboard.handle")), "no buttons when signed out");
  const list = await getPage(env, "/list");
  assert.ok(list.includes("Test Glue") && list.includes(t("list.count", { count: 1 })));
  assert.ok(list.includes(t("list.signInLink")) && !list.includes('type="checkbox"'));
  const qr = await getPage(env, "/qr");
  assert.equal((qr.match(/class="label"/g) || []).length, 4);
  assert.ok(qr.includes(t("qr.print", { count: 4 })));
  const one = await getPage(env, "/qr?slug=test-saw");
  assert.ok(one.includes(t("qr.print", { count: 1 })));
  assert.ok(one.includes('data-qr="https://shop.bkindustrial.art/s/test-saw"'), "QR addresses stay /s/<slug>");
  await getPage(env, "/qr?f=supply");
});

test("admin sign-in, then resolving reports and checking off the list", async () => {
  const env = setup();
  const signin = await getPage(env, "/admin");
  assert.ok(signin.includes(t("admin.signIn.heading")) && signin.includes(t("admin.signIn.submit")));
  const expired = await getPage(env, "/admin?e=1");
  assert.ok(expired.includes(t("admin.signIn.expired")));
  const check = await call(env, "/admin/login", { method: "POST", form: { email: "nobody@example.com" } });
  checkText(await check.text(), "check your email page");
  assert.equal(env.__sent.length, 0, "no mail to an address that isn't an admin");

  await call(env, "/s/test-saw", { method: "POST", multipart: { kind: "problem", name: "Test Member B" } });
  await call(env, "/s/test-glue", { method: "POST", multipart: { kind: "low" } });
  await call(env, "/s/test-screws", { method: "POST", multipart: { kind: "out", variant: "Size B" } });
  const cookie = await signIn(env);

  const admin = await getPage(env, "/admin", { cookie });
  assert.ok(admin.includes(t("admin.signedIn", { email: ADMIN })));
  assert.ok(admin.includes("Test Screws") && admin.includes(ALERTS));
  await getPage(env, "/admin?ok=1", { cookie });

  const dash = await getPage(env, "/dashboard", { cookie });
  assert.ok(dash.includes(t("dashboard.handle")));
  const id = dash.match(/name="id" value="(\d+)"/)[1];
  const handled = await call(env, "/admin/handle", { method: "POST", cookie, form: { id, handled_note: "New belt" } });
  assert.equal(handled.headers.get("location"), "/dashboard?ok=1");
  const after = await getPage(env, "/dashboard?ok=1", { cookie });
  assert.ok(after.includes(t("dashboard.handledBanner")) && after.includes("New belt"));
  assert.ok(after.includes(t("dashboard.by", { name: ADMIN })), "admins see who handled it");
  const pub = await getPage(env, "/dashboard");
  assert.ok(!pub.includes(ADMIN), "the public dashboard doesn't show admin addresses");

  const list = await getPage(env, "/list", { cookie });
  assert.equal((list.match(/type="checkbox"/g) || []).length, 2);
  assert.ok(list.indexOf("Test Screws") < list.indexOf("Test Glue"), "out of stock comes first");
  assert.ok(list.includes(t("list.submitNone")));
  const ids = [...list.matchAll(/name="id" value="(\d+)"/g)].map((m) => m[1]);
  const body = new URLSearchParams(ids.map((x) => ["id", x]));
  const res = await worker.fetch(new Request(BASE + "/admin/bought", { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: body.toString(), redirect: "manual" }), env, mkCtx());
  assert.equal(res.headers.get("location"), "/list?done=2");
  const done = await getPage(env, "/list?done=2", { cookie });
  assert.ok(done.includes(t("list.done", { count: 2 })) && done.includes(t("list.empty")));

  const out = await call(env, "/admin/logout", { method: "POST", cookie });
  assert.equal(out.status, 303);
});

test("error pages", async () => {
  const env = setup();
  const nf = await getPage(env, "/nope", {}, 404);
  assert.ok(nf.includes(t("errors.notFound.heading")));
  const label = await getPage(env, "/s/no-such-item", {}, 404);
  assert.ok(label.includes(t("errors.noItem.heading")));
  await getPage(env, "/s/no-such-item", { method: "POST", multipart: { kind: "low" } }, 404);
  const forbidden = await call(env, "/s/test-glue", { method: "POST", origin: null, multipart: { kind: "low" } });
  assert.equal(forbidden.status, 403);
  assert.equal(await forbidden.text(), tPlain("errors.forbidden"));
  const photo = await call(env, "/photo/missing");
  assert.equal(photo.status, 404);

  const bad = await getPage(env, "/s/test-saw", { method: "POST", multipart: { kind: "problem", photo: new File(["not a picture"], "a.txt", { type: "text/plain" }) } }, 400);
  assert.ok(bad.includes(t("report.photo.body")));

  const now = new Date().toISOString();
  for (let i = 0; i < 30; i++) env.DB._db.prepare("INSERT INTO reports (item_id, variant, kind, status, created_at, updated_at) VALUES (3, ?, 'low', 'handled', ?, ?)").run(`v${i}`, now, now);
  const busy = await getPage(env, "/s/test-glue", { method: "POST", multipart: { kind: "low" } }, 429);
  assert.ok(busy.includes(t("report.busy.body")));

  const broken = { ...env, DB: { prepare() { throw new Error("db down"); } } };
  const log = console.log;
  console.log = () => {};
  const err = await call(broken, "/");
  console.log = log;
  assert.equal(err.status, 500);
  const html = await err.text();
  checkText(html, "500 page");
  assert.ok(html.includes(t("errors.broken.heading")));
});

test("photos sent with a report show on the dashboard", async () => {
  const env = setup();
  const png = new File([new Uint8Array([137, 80, 78, 71])], "p.png", { type: "image/png" });
  await call(env, "/s/test-saw", { method: "POST", multipart: { kind: "problem", photo: png } });
  const dash = await getPage(env, "/dashboard");
  const key = dash.match(/\/photo\/([a-f0-9-]+)/)[1];
  assert.ok(dash.includes(`alt="${t("dashboard.photoAlt")}"`));
  const res = await call(env, `/photo/${key}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  const mail = decodeMime(env.__sent[0].raw);
  assert.match(mail.text, new RegExp(`Photo: ${BASE}/photo/${key}`));
});

test("the dashboard updates in place instead of reloading", async () => {
  const env = setup();
  const dash = await getPage(env, "/dashboard");
  assert.doesNotMatch(dash, /http-equiv="refresh"/i, "no full page reload");
  assert.ok(dash.includes('<div id="live">'), "the data sits in one box the script swaps");
  const js = dash.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.ok(js.includes("getElementById('live')") && js.includes("visibilitychange"), "the script swaps #live and pauses while hidden");
  assert.ok(dash.includes('<details id="history">'), "the history keeps an id so its open state survives");
  assert.ok(dash.includes(`<h2>${t("dashboard.reportsHeading")}</h2>`) && dash.includes(`<h2>${t("dashboard.toBuyHeading")}</h2>`));
  assert.ok(dash.includes(t("dashboard.none")) && dash.includes(t("list.empty")));
  const cookie = await signIn(env);
  const adminDash = await getPage(env, "/dashboard", { cookie });
  assert.doesNotMatch(adminDash, /<script>/, "admins typing a note don't get swapped out");
});

test("a member can report a supply without knowing its type", async () => {
  const env = setup();
  const html = await getPage(env, "/s/test-screws");
  assert.ok(html.includes(`<option value="unspecified">${t("scan.notSure")}</option>`));
  const res = await call(env, "/s/test-screws", { method: "POST", multipart: { kind: "low", variant: "unspecified" } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/s/test-screws/thanks");
  const row = env.DB._db.prepare("SELECT variant, kind FROM reports WHERE item_id = 4").get();
  assert.deepEqual({ ...row }, { variant: null, kind: "low" });
  assert.equal(env.__sent.length, 1, "the alert goes out");
  const again = await getPage(env, "/s/test-screws");
  assert.ok(again.includes(`<b>${t("scan.unspecified")}</b>`), "the page shows an unspecified report");
  const bad = await call(env, "/s/test-screws", { method: "POST", multipart: { kind: "low", variant: "Size Z" } });
  assert.equal(bad.headers.get("location"), "/s/test-screws", "an unknown type still goes back to the form");
});

test("the nav marks the current page", async () => {
  const env = setup();
  for (const [path, href] of [["/", "/"], ["/list", "/list"], ["/dashboard", "/dashboard"]]) {
    const html = await getPage(env, path);
    const current = [...html.matchAll(/<a href="([^"]*)" aria-current="page">/g)].map((m) => m[1]);
    assert.deepEqual(current, [href], `${path} marks only its own link`);
  }
  const scan = await getPage(env, "/s/test-saw");
  assert.doesNotMatch(visible(scan), /aria-current/);
});

test("phone touch targets and jump links", async () => {
  const env = setup();
  const home = await getPage(env, "/");
  assert.ok(home.includes('href="#machines"') && home.includes('id="machines"') && home.includes('href="#supplies"') && home.includes('id="supplies"'));
  const form = await getPage(env, "/s/test-saw?k=problem");
  assert.ok(form.includes(`<a class="btn small" href="/s/test-saw">${t("scan.change")}</a>`));
  assert.ok(form.includes('<input class="vh" type="file" id="photo"') && form.includes(`<label class="btn pick" for="photo">${t("scan.photo")}</label>`));
  assert.ok(form.includes('id="photo-name"'));
  const saw = await getPage(env, "/s/test-saw");
  assert.ok(saw.includes(`<a class="btn dark" href="https://example.com/safety"`), "safety is the filled button");
  const qr = await getPage(env, "/qr");
  assert.match(qr, /\.labels\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
});

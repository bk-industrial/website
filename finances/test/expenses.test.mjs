// Tests for src/expenses.js (MONEY agent). Invented people and example.com addresses only.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./d1shim.mjs";
import {
  analyzeMessage, handleExpenseEmail, expensesRoute, memberBalance, senderVerified, parseHeaders, extractAmount,
  decodeWords, parseLooseDate, guessCategory, creditPeriod, htmlToText,
} from "../src/expenses.js";

const SCHEMA = new URL("../schema.sql", import.meta.url).pathname;
const BASE = "https://finances.bkindustrial.art";
const ctx = { waitUntil() {} };
const b64 = (s) => Buffer.from(s).toString("base64").replace(/.{1,76}/g, "$&\r\n");
const PDF = "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";

async function setup() {
  const env = makeEnv(SCHEMA);
  const ins = (n, email, type = "full", extra = {}) => env.DB.prepare("INSERT INTO members (name, short, email, type, dues_cents, pays_by, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(n, extra.short || n, email, type, 75000, extra.pays_by || "amex_zelle", extra.status || "active").run();
  await ins("Test Member A", "a@example.com");
  await ins("Test Member B", "b@example.org");
  await ins("Test Flex C", "c@example.com", "flex");
  await env.DB.prepare("INSERT INTO admin_emails (email) VALUES ('admin@example.com')").run();
  return env;
}
const A = 1, B = 2;
const admin = { email: "admin@example.com", role: "admin", memberId: null };
const memberA = { email: "a@example.com", role: "member", memberId: A };
const memberB = { email: "b@example.org", role: "member", memberId: B };

function auth(domain, extra = "") {
  return `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${domain} header.s=s1 header.b=abc; spf=pass smtp.mailfrom=${domain}; dmarc=pass header.from=${domain}${extra}`;
}

// Gmail-style forward: multipart/mixed { multipart/alternative { text/plain, text/html (QP) }, application/pdf }
function gmailForward({ from = "Test Member A <a@example.com>", authDomain = "example.com", authLine, subject = "Fwd: Your Home Depot order", total = "$84.27", pdf = true } = {}) {
  const plain = `Lumber for the new bench.\r\n\r\n---------- Forwarded message ---------\r\nFrom: The Home Depot <HomeDepot@order.homedepot.com>\r\nDate: Sat, Dec 5, 2026 at 10:15 AM\r\nSubject: Your Home Depot order\r\nTo: <a@example.com>\r\n\r\nThanks for your order!\r\n2x4x8 stud x6 $23.88\r\nSubtotal $77.88\r\nSales Tax $6.39\r\nOrder Total ${total}\r\n`;
  const html = `<html><body><p>Lumber for the new bench.</p><div>---------- Forwarded message ---------<br>From: The Home Depot</div><table><tr><td>Order Total</td><td>${total}</td></tr></table></body></html>`;
  const qp = html.replace(/=/g, "=3D").replace(/(.{70})/g, "$1=\r\n");
  return [
    authLine ?? auth(authDomain),
    `From: ${from}`, "To: expenses@bkindustrial.art", `Subject: ${subject}`, "Date: Mon, 7 Dec 2026 09:00:00 -0500",
    "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="MIX"', "",
    "--MIX", 'Content-Type: multipart/alternative; boundary="ALT"', "",
    "--ALT", 'Content-Type: text/plain; charset="UTF-8"', "", plain,
    "--ALT", 'Content-Type: text/html; charset="UTF-8"', "Content-Transfer-Encoding: quoted-printable", "", qp,
    "--ALT--",
    ...(pdf ? ["--MIX", 'Content-Type: application/pdf; name="receipt.pdf"', 'Content-Disposition: attachment; filename="receipt.pdf"', "Content-Transfer-Encoding: base64", "", b64(PDF)] : []),
    "--MIX--", "",
  ].join("\r\n");
}

// Apple Mail attaches the original as message/rfc822; the original is an HTML-only quoted-printable receipt.
function appleRfc822() {
  const inner = [
    "From: McMaster-Carr <orders@mcmaster.example.com>", "Date: Thu, 10 Dec 2026 14:02:11 -0500", "Subject: =?UTF-8?Q?Order_receipt_=E2=80=94_screws?=",
    "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "",
    "<html><head><style>td{color:red}</style></head><body><h1>Thank you</h1><table><tr><td>Torx screws, 100 pack</td><td>$31.10</td></tr>=\r\n<tr><td>Merchandise=C2=A0total</td><td>$31.10</td></tr><tr><td>Shipping</td><td>$9.99</td></tr><tr><td><b>Total</b></td>=\r\n</tr><tr><td>&#36;41.09</td></tr></table></body></html>",
  ].join("\r\n");
  return [
    auth("example.org"), "From: =?UTF-8?B?VGVzdCBNZW1iZXIgQg==?= <b@example.org>", "To: expenses@bkindustrial.art",
    "Subject: Fwd: Order receipt", "Date: Fri, 11 Dec 2026 08:00:00 -0500", "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=Apple-Mail-1", "",
    "--Apple-Mail-1", "Content-Type: text/plain; charset=us-ascii", "", "screws for the jig", "",
    "--Apple-Mail-1", "Content-Type: message/rfc822", 'Content-Disposition: attachment; filename="Order receipt.eml"', "", inner,
    "--Apple-Mail-1--", "",
  ].join("\r\n");
}

const msg = (raw, extra = {}) => {
  const rejected = [];
  return { from: extra.envelope || "bounce@example.com", to: "expenses@bkindustrial.art", raw: new Blob([raw]).stream(), rawSize: extra.rawSize ?? raw.length, headers: new Headers(), setReject(r) { rejected.push(r); }, rejected };
};
const post = (path, fields, headers = {}) => new Request(BASE + path, { method: "POST", headers: { origin: BASE, ...headers }, body: new URLSearchParams(fields) });
const get = (path) => new Request(BASE + path);
const route = (env, req, user) => expensesRoute(req, env, ctx, user, new URL(req.url));

test("parses a Gmail forward: vendor, date, largest total, pdf attachment", () => {
  const a = analyzeMessage(gmailForward());
  assert.equal(a.from.address, "a@example.com");
  assert.equal(a.vendor, "The Home Depot");
  assert.equal(a.purchaseDate, "2026-12-05");
  assert.equal(a.amount.cents, 8427);
  assert.equal(a.amount.guessed, false);
  assert.equal(a.category, "shop_project");
  assert.equal(a.description, "Your Home Depot order");
  const pdf = a.files.filter((f) => f.contentType === "application/pdf");
  assert.equal(pdf.length, 1);
  assert.equal(pdf[0].filename, "receipt.pdf");
  assert.ok(pdf[0].data.startsWith("%PDF-1.4"));
});

test("parses an Apple Mail message/rfc822 forward with an HTML-only QP receipt", () => {
  const a = analyzeMessage(appleRfc822());
  assert.equal(a.from.name, "Test Member B");
  assert.equal(a.vendor, "McMaster-Carr");
  assert.equal(a.purchaseDate, "2026-12-10");
  assert.equal(a.amount.cents, 4109);
  assert.match(a.text, /Torx screws, 100 pack/);
  assert.doesNotMatch(a.text, /color:red/);
  assert.equal(a.category, "shop_project");
});

test("Apple Mail inline 'Begin forwarded message' and Outlook-style headers", () => {
  const raw = [auth("example.com"), "From: a@example.com", "Subject: Fw: receipt", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "",
    "Trash bags for the shop", "", "Begin forwarded message:", "", "From: Uline <customer.service@uline.example.com>", "Subject: Your order", "Date: December 3, 2026 at 4:01:22 PM EST", "",
    "Item: contractor bags", "Amount charged: =2422.50", ""].join("\r\n");
  const a = analyzeMessage(raw);
  assert.equal(a.vendor, "Uline");
  assert.equal(a.purchaseDate, "2026-12-03");
  assert.equal(a.amount.cents, 2250);
  assert.ok(["operating", "shop_project"].includes(a.category));
});

test("RFC 2047 / 2231 headers and filenames", () => {
  assert.equal(decodeWords("=?UTF-8?B?w6l0w6k=?= =?UTF-8?Q?_caf=C3=A9?="), "été café");
  const raw = [auth("example.com"), "From: a@example.com", "Subject: =?iso-8859-1?Q?Re=E7u?=", 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", "", "Total: $5.00",
    "--b", "Content-Type: application/octet-stream", "Content-Disposition: attachment; filename*=UTF-8''re%C3%A7u%20d%C3%A9c.pdf", "Content-Transfer-Encoding: base64", "", b64(PDF), "--b--"].join("\r\n");
  const a = analyzeMessage(raw);
  assert.equal(a.subject, "Reçu");
  assert.equal(a.files[0].filename, "reçu déc.pdf");
  assert.equal(a.files[0].contentType, "application/pdf");
});

test("amount extraction: largest total, skips subtotal/tax, next-line totals, single-amount guess", () => {
  assert.equal(extractAmount("Subtotal $90.00\nTax $8.00\nGrand Total: $98.00").cents, 9800);
  assert.equal(extractAmount("Order total\n$1,234.56\nYou saved $40.00").cents, 123456);
  assert.equal(extractAmount("Item total $10\nTotal $12.50").cents, 1250);
  assert.deepEqual(extractAmount("Paid with card. $45.12 for clamps"), { cents: 4512, guessed: true });
  assert.equal(extractAmount("$3.00 and $4.00, no totals here"), null);
  assert.match(htmlToText("<p>A&nbsp;&amp;&#36;B</p><br>C<style>x{}</style>"), /^A &\$B\n+C$/);
});

test("dates and categories", () => {
  assert.equal(parseLooseDate("Sat, Dec 5, 2026 at 10:15 AM"), "2026-12-05");
  assert.equal(parseLooseDate("12/7/26"), "2026-12-07");
  assert.equal(parseLooseDate("nonsense"), null);
  assert.equal(parseLooseDate("Mon, 7 Dec 2026 01:30:00 +0000"), "2026-12-06");
  assert.equal(parseLooseDate("December 3, 2026 at 11:01:22 PM EST"), "2026-12-03");
  assert.equal(guessCategory("Verizon Fios bill").category, "operating");
  assert.equal(guessCategory("DoorDash order", "glue").personal, true);
  assert.equal(guessCategory("Hello").category, "other");
});

test("sender verification trusts only the topmost Authentication-Results", () => {
  const h = (s) => parseHeaders(s);
  assert.equal(senderVerified(h(auth("example.com")), "a@example.com"), true);
  assert.equal(senderVerified(h("Authentication-Results: mx; dkim=pass header.d=example.com"), "a@mail.example.com"), true);
  assert.equal(senderVerified(h("Authentication-Results: mx; dkim=pass header.d=other.net; dmarc=fail"), "a@example.com"), false);
  assert.equal(senderVerified(h("Authentication-Results: mx; dkim=fail; dmarc=fail\r\nAuthentication-Results: forged; dmarc=pass header.from=example.com"), "a@example.com"), false);
  assert.equal(senderVerified(h("X: y"), "a@example.com"), false);
});

test("email from a verified member auto-approves and credits the ledger", async () => {
  const env = await setup();
  await handleExpenseEmail(msg(gmailForward()), env, ctx);
  const e = await env.DB.prepare("SELECT * FROM expenses").first();
  assert.equal(e.status, "approved");
  assert.equal(e.member_id, A);
  assert.equal(e.sender_verified, 1);
  assert.equal(e.cents, 8427);
  assert.equal(e.period, "2026-12");
  const l = await env.DB.prepare("SELECT * FROM ledger WHERE source_ref = ?").bind(`expense:${e.id}`).first();
  assert.equal(l.kind, "expense");
  assert.equal(l.account, "member_paid");
  assert.equal(l.source, "receipt");
  assert.equal(l.cents, 8427);
  assert.equal(l.expense_id, e.id);
  const f = await env.DB.prepare("SELECT * FROM expense_files WHERE expense_id = ?").bind(e.id).first();
  assert.equal(f.content_type, "application/pdf");
  assert.ok(env.RECEIPTS._m.has(f.kv_key));
  assert.equal(env.__sent.length, 0, "never replies to the sender");
});

test("review paths: unknown sender, not verified, no amount, over limit, personal, auto-approve off", async () => {
  const cases = [
    [gmailForward({ from: "Stranger <x@example.net>", authDomain: "example.net" }), /unknown sender/],
    [gmailForward({ authLine: "Authentication-Results: mx.cloudflare.net; dkim=none; spf=softfail; dmarc=fail" }), /not verified/],
    [gmailForward({ total: "", pdf: false }).replace(/\$\d+\.\d\d/g, "") , /no amount/],
    [gmailForward({ total: "$612.00" }), /over the auto-approve limit/],
    [gmailForward({ subject: "Fwd: Your DoorDash order" }), /looks personal/],
  ];
  for (const [raw, re] of cases) {
    const env = await setup();
    await handleExpenseEmail(msg(raw), env, ctx);
    const e = await env.DB.prepare("SELECT * FROM expenses").first();
    assert.equal(e.status, "review", String(re));
    assert.match(e.review_reason, re);
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM ledger").first()).n, 0);
  }
  const env = await setup();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('auto_approve', '0')").run();
  await handleExpenseEmail(msg(gmailForward()), env, ctx);
  assert.match((await env.DB.prepare("SELECT review_reason FROM expenses").first()).review_reason, /auto-approve is off/);
});

test("oversized mail is rejected; handler never throws", async () => {
  const env = await setup();
  const m = msg(gmailForward(), { rawSize: 11 * 1024 * 1024 });
  await handleExpenseEmail(m, env, ctx);
  assert.equal(m.rejected.length, 1);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM expenses").first()).n, 0);
  const broken = { from: "a@example.com", rawSize: 10, get raw() { throw new TypeError("boom"); }, setReject() {} };
  await handleExpenseEmail(broken, env, ctx);
  const e = await env.DB.prepare("SELECT * FROM expenses").first();
  assert.equal(e.status, "review");
  assert.match(e.review_reason, /internal error \(TypeError\)/);
});

test("credit period skips months whose invoice is drafted or sent", async () => {
  const env = await setup();
  assert.equal(await creditPeriod(env, "2026-12-05"), "2026-12");
  await env.DB.prepare("INSERT INTO member_invoices (period, subject, body, lines_json, computed_at, status) VALUES ('2026-12','s','b','{}','x','drafted'), ('2027-01','s','b','{}','x','sent'), ('2027-02','s','b','{}','x','computed')").run();
  assert.equal(await creditPeriod(env, "2026-12-05"), "2027-02");
  await handleExpenseEmail(msg(gmailForward()), env, ctx);
  assert.equal((await env.DB.prepare("SELECT period FROM ledger WHERE kind='expense'").first()).period, "2027-02");
});

test("memberBalance: owed (expected or invoice charge) - paid - credits, running", async () => {
  const env = await setup();
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (?, '2026-10', 75000), (?, '2026-11', 75000), (?, '2026-12', 75000)").bind(A, A, A).run();
  const L = (d, p, kind, c) => env.DB.prepare("INSERT INTO ledger (txn_date, period, kind, member_id, cents) VALUES (?, ?, ?, ?, ?)").bind(d, p, kind, A, c).run();
  await L("2026-10-01", "2026-10", "dues", 75000);
  await L("2026-11-01", "2026-11", "dues", 50000);
  await L("2026-11-03", "2026-11", "dues_offset", 5000);
  await L("2026-11-20", "2026-11", "expense", 10000);
  await env.DB.prepare("INSERT INTO member_invoices (period, subject, body, lines_json, computed_at) VALUES ('2026-12','s','b',?, 'x')").bind(JSON.stringify({ members: [{ member_id: A, charge_cents: 70000 }] })).run();
  const b = await memberBalance(env, A, "2026-12");
  assert.deepEqual(b.rows.map((r) => [r.period, r.owed, r.paid, r.credits, r.balance]), [
    ["2026-10", 75000, 75000, 0, 0], ["2026-11", 75000, 55000, 10000, 10000], ["2026-12", 70000, 0, 0, 80000],
  ]);
  assert.equal(b.balance, 80000);
  assert.equal((await memberBalance(env, A, "2026-11")).balance, 10000);
  assert.deepEqual(await memberBalance(env, B), { rows: [], balance: 0 });
});

test("pages: members see only their own data; admins review, approve, reject", async () => {
  const env = await setup();
  await env.DB.prepare("INSERT INTO expected (member_id, period, cents) VALUES (?, '2026-12', 75000), (?, '2026-12', 75000)").bind(A, B).run();
  await handleExpenseEmail(msg(gmailForward()), env, ctx); // A, approved
  await handleExpenseEmail(msg(gmailForward({ from: "Stranger <x@example.net>", authDomain: "example.net", total: "$19.99" })), env, ctx); // review
  const fileId = (await env.DB.prepare("SELECT id FROM expense_files WHERE expense_id = 1").first()).id;

  let r = await route(env, get("/me"), memberA);
  let html = await r.text();
  assert.equal(r.status, 200);
  assert.match(html, /You owe <b>\$665\.73<\/b> for [A-Z][a-z]+ \d{4}\./);
  assert.doesNotMatch(html, /Test Member B/);
  r = await route(env, get("/me/expenses"), memberA);
  html = await r.text();
  assert.match(html, /The Home Depot/);
  assert.doesNotMatch(html, /19\.99/);
  r = await route(env, get("/me/expenses"), memberB);
  assert.doesNotMatch(await r.text(), /Home Depot/);
  assert.equal((await route(env, get(`/files/${fileId}`), memberB)).status, 403);
  r = await route(env, get(`/files/${fileId}`), memberA);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/pdf");
  assert.match(Buffer.from(await r.arrayBuffer()).toString(), /^%PDF/);
  assert.equal((await route(env, get("/expenses"), memberA)).headers.get("location"), "/me");
  assert.equal((await route(env, post("/expenses/2/approve", { member_id: String(B), amount: "19.99" }), memberA)).headers.get("location"), "/me");

  r = await route(env, get("/expenses"), admin);
  html = await r.text();
  assert.match(html, /1 waiting for you\./);
  assert.match(html, /unknown sender/);
  // cross-site POST refused
  assert.equal((await route(env, post("/expenses/2/approve", { member_id: String(B), amount: "19.99" }, { origin: "https://evil.example" }), admin)).status, 403);
  r = await route(env, post("/expenses/2/approve", { member_id: String(B), amount: "19.99", category: "operating", period: "2026-12" }), admin);
  assert.equal(r.status, 303);
  let e = await env.DB.prepare("SELECT * FROM expenses WHERE id = 2").first();
  assert.equal(e.status, "approved");
  assert.equal(e.member_id, B);
  assert.equal(e.decided_by, "admin@example.com");
  assert.equal((await env.DB.prepare("SELECT cents FROM ledger WHERE source_ref = 'expense:2'").first()).cents, 1999);
  r = await route(env, post("/expenses/2/reject", { note: "personal" }), admin);
  e = await env.DB.prepare("SELECT * FROM expenses WHERE id = 2").first();
  assert.equal(e.status, "rejected");
  assert.equal(await env.DB.prepare("SELECT id FROM ledger WHERE source_ref = 'expense:2'").first(), null);
  await route(env, post("/expenses/2/reopen", {}), admin);
  assert.equal((await env.DB.prepare("SELECT status FROM expenses WHERE id = 2").first()).status, "review");
});

test("member upload auto-approves; admin records an expense for anyone", async () => {
  const env = await setup();
  const fd = new FormData();
  fd.set("amount", "42.50"); fd.set("date", "2026-12-08"); fd.set("vendor", "Hardware store"); fd.set("description", "Wood glue and clamps"); fd.set("category", "shop_project");
  fd.set("file", new File([PDF], "glue.pdf", { type: "application/pdf" }));
  let r = await route(env, new Request(BASE + "/me/expenses", { method: "POST", headers: { origin: BASE }, body: fd }), memberA);
  assert.equal(r.status, 303);
  let e = await env.DB.prepare("SELECT * FROM expenses").first();
  assert.equal(e.status, "approved");
  assert.equal(e.submitted_via, "upload");
  assert.equal(e.member_id, A);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM expense_files").first()).n, 1);
  // missing file -> form again, nothing stored
  const fd2 = new FormData();
  fd2.set("amount", "5"); fd2.set("vendor", "x"); fd2.set("description", "y");
  r = await route(env, new Request(BASE + "/me/expenses", { method: "POST", headers: { origin: BASE }, body: fd2 }), memberA);
  assert.equal(r.status, 400);
  const fd3 = new FormData();
  fd3.set("member_id", String(B)); fd3.set("amount", "100.00"); fd3.set("date", "2026-12-09"); fd3.set("vendor", "Supply co"); fd3.set("description", "Door lock"); fd3.set("category", "operating");
  r = await route(env, new Request(BASE + "/expenses/new", { method: "POST", headers: { origin: BASE }, body: fd3 }), admin);
  assert.equal(r.status, 303);
  e = await env.DB.prepare("SELECT * FROM expenses WHERE member_id = ?").bind(B).first();
  assert.equal(e.status, "approved");
  assert.equal(e.submitted_via, "admin");
  assert.equal((await env.DB.prepare("SELECT cents FROM ledger WHERE expense_id = ?").bind(e.id).first()).cents, 10000);
  // member can't use the admin form
  assert.equal((await route(env, new Request(BASE + "/expenses/new", { method: "POST", headers: { origin: BASE }, body: fd3 }), memberA)).headers.get("location"), "/me");
});

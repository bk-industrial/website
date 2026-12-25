// The words people see live in src/text.json. These tests keep it that way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { jsStrings, textCalls, textKeys, placeholders, srcFiles, readSrc, looksLikeEnglish } from "./source.mjs";

const keys = textKeys();
const codeFiles = srcFiles().filter((f) => f !== "text.js"); // text.js defines t(); it doesn't call it
const calls = codeFiles.flatMap((f) => textCalls(readSrc(f)).map((c) => ({ ...c, file: f })));
const where = (c) => `src/${c.file}:${c.line}`;

test("every text call names its key as a plain string", () => {
  const bad = calls.filter((c) => !c.key).map(where);
  assert.deepEqual(bad, [], "write the key out in full, like t(\"home.heading\"), so the tests can check it");
});

test("every key the code uses is in text.json", () => {
  const missing = calls.filter((c) => c.key && !keys.has(c.key)).map((c) => `${c.key} (${where(c)})`);
  assert.deepEqual(missing, []);
});

test("every key in text.json is used", () => {
  const used = new Set(calls.map((c) => c.key));
  const unused = [...keys.keys()].filter((k) => !used.has(k));
  assert.deepEqual(unused, [], "remove these from text.json, or use them");
});

test("every {placeholder} in text.json gets a value from the code", () => {
  const problems = [];
  for (const c of calls.filter((x) => keys.has(x.key))) {
    const value = keys.get(c.key);
    const need = placeholders(value);
    const plural = value && typeof value === "object" && !Array.isArray(value);
    for (const p of need) if (!c.vars.includes(p)) problems.push(`${c.key} needs {${p}} (${where(c)})`);
    if (plural && !c.vars.includes("count")) problems.push(`${c.key} has one/other forms but gets no count (${where(c)})`);
  }
  assert.deepEqual(problems, []);
});

test("one/other entries have both forms, and lists are lists of lines", () => {
  const bad = [];
  for (const [k, v] of keys) {
    if (Array.isArray(v) && !v.every((x) => typeof x === "string")) bad.push(k);
    if (v && typeof v === "object" && !Array.isArray(v) && (typeof v.one !== "string" || typeof v.other !== "string" || Object.keys(v).length !== 2)) bad.push(k);
  }
  assert.deepEqual(bad, []);
});

test("no emdashes in text.json", () => {
  const bad = [...keys].filter(([, v]) => JSON.stringify(v).includes("\u2014")).map(([k]) => k);
  assert.deepEqual(bad, []);
});

test("no English is written straight into the code", () => {
  const allow = JSON.parse(readFileSync(new URL("./not-text.json", import.meta.url), "utf8")).allow.map((a) => new RegExp(a.match));
  const found = [];
  for (const f of srcFiles()) {
    for (const s of jsStrings(readSrc(f))) {
      if (allow.some((re) => re.test(s.text))) continue;
      if (looksLikeEnglish(s.text)) found.push(`src/${f}:${s.line} ${JSON.stringify(s.text.slice(0, 80))}`);
    }
  }
  assert.deepEqual(found, [], "move these words into src/text.json (or, if no person reads them, add them to test/not-text.json with a reason)");
});

test("the guard catches hard-coded words and lets code through", () => {
  const caught = ["<h1>Not found</h1>", "Bought", '<img alt="A photo" src="\u0000">', "try again later", "<b>\u0000</b> · change"];
  const passed = ["home.heading", "content-type", "<li><a href=\"/s/\u0000\">\u0000</a></li>", " · ", "low", "\u0000 (\u0000)"];
  assert.deepEqual(caught.filter((x) => !looksLikeEnglish(x)), []);
  assert.deepEqual(passed.filter((x) => looksLikeEnglish(x)), []);
  const found = jsStrings('const a = `<p>${t("x")}</p><b>${n}</b> hi`; const r = /["\']/g; const b = "Bought"; // "Comment text"');
  assert.deepEqual(found.map((s) => s.text), ["x", "<p>\u0000</p><b>\u0000</b> hi", "Bought"]);
});

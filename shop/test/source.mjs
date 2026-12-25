// Small readers for the tests: the strings in a JS file, the text calls in it, and text.json's keys.
import { readFileSync, readdirSync } from "node:fs";

export const SRC = new URL("../src/", import.meta.url);
export const srcFiles = () => readdirSync(SRC).filter((f) => f.endsWith(".js")).sort();
export const readSrc = (f) => readFileSync(new URL(f, SRC), "utf8");
export const TEXT = JSON.parse(readFileSync(new URL("text.json", SRC), "utf8"));

const lineAt = (src, i) => src.slice(0, i).split("\n").length;
const REGEX_AFTER = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "return", "typeof", "case", "in", "of", "new", "delete", "void", "throw", "else", "do", "=>"]);

// Every string literal and template literal in a JS source. In a template, each ${...} becomes \u0000;
// templates nested inside ${...} are listed on their own.
export function jsStrings(src) {
  const out = [];
  const n = src.length;
  let prev = "";

  function quoted(i) {
    const q = src[i];
    let j = i + 1;
    let text = "";
    while (j < n && src[j] !== q) {
      if (src[j] === "\\") { const e = src[j + 1]; text += e === "n" ? "\n" : e === "t" ? "\t" : e; j += 2; } else text += src[j++];
    }
    out.push({ text, line: lineAt(src, i) });
    return j + 1;
  }
  function template(i) {
    let j = i + 1;
    let text = "";
    while (j < n && src[j] !== "`") {
      if (src[j] === "\\") { const e = src[j + 1]; text += e === "n" ? "\n" : e; j += 2; }
      else if (src[j] === "$" && src[j + 1] === "{") { text += "\u0000"; j = code(j + 2, true); }
      else text += src[j++];
    }
    out.push({ text, line: lineAt(src, i) });
    return j + 1;
  }
  function regex(i) {
    let j = i + 1;
    let cls = false;
    while (j < n) {
      const c = src[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "[") cls = true;
      else if (c === "]") cls = false;
      else if (c === "/" && !cls) break;
      j++;
    }
    j++;
    while (j < n && /[a-z]/.test(src[j])) j++;
    return j;
  }
  function code(i, untilBrace) {
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (c === "/" && src[i + 1] === "/") { const e = src.indexOf("\n", i); i = e < 0 ? n : e; continue; }
      if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 2; continue; }
      if (c === '"' || c === "'") { i = quoted(i); prev = "str"; continue; }
      if (c === "`") { i = template(i); prev = "str"; continue; }
      if (c === "/" && REGEX_AFTER.has(prev)) { i = regex(i); prev = "re"; continue; }
      if (/[A-Za-z_$0-9]/.test(c)) { let j = i; while (j < n && /[A-Za-z_$0-9]/.test(src[j])) j++; prev = src.slice(i, j); i = j; continue; }
      if (c === "=" && src[i + 1] === ">") { prev = "=>"; i += 2; continue; }
      if (c === "{") depth++;
      if (c === "}") { if (untilBrace && depth === 0) { prev = "}"; return i + 1; } depth--; }
      if (!/\s/.test(c)) prev = c;
      i++;
    }
    return i;
  }
  code(0, false);
  return out;
}

// The names in an object literal's top level, from src at the "{" at index i: { a: 1, b, c: f(x) } -> a, b, c
function objectKeys(src, i) {
  const keys = [];
  let depth = 0;
  let expectKey = false;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '"' || c === "'") { const q = c; j++; while (src[j] !== q) j += src[j] === "\\" ? 2 : 1; continue; }
    if (c === "`") {
      // skip a template, including nested ${ } blocks
      let d = 0;
      for (j++; j < src.length; j++) {
        if (src[j] === "\\") { j++; continue; }
        if (d === 0 && src[j] === "`") break;
        if (src[j] === "$" && src[j + 1] === "{") { d++; j++; continue; }
        if (d > 0 && src[j] === "}") d--;
      }
      continue;
    }
    if ("{([".includes(c)) { depth++; if (depth === 1) expectKey = true; continue; }
    if ("})]".includes(c)) { depth--; if (depth === 0) return keys; continue; }
    if (depth === 1 && c === ",") { expectKey = true; continue; }
    if (depth === 1 && expectKey && /[A-Za-z_$]/.test(c)) {
      let k = j;
      while (/[A-Za-z_$0-9]/.test(src[k])) k++;
      keys.push(src.slice(j, k));
      j = k - 1;
      expectKey = false;
      continue;
    }
    if (depth === 1 && !/\s/.test(c)) expectKey = false;
  }
  return keys;
}

// Every t(), tHtml(), tPlain() and tLines() call: its key, and the names given for {placeholders}.
export function textCalls(src) {
  const calls = [];
  const re = /\b(t|tHtml|tPlain|tLines)\(\s*/g;
  let m;
  while ((m = re.exec(src))) {
    const at = m.index + m[0].length;
    const lit = src.slice(at).match(/^"([^"\\]*)"/);
    const call = { fn: m[1], key: lit ? lit[1] : null, line: lineAt(src, m.index), vars: [] };
    if (lit) {
      const rest = src.slice(at + lit[0].length).match(/^\s*,\s*\{/);
      if (rest) call.vars = objectKeys(src, at + lit[0].length + rest[0].length - 1);
    }
    calls.push(call);
  }
  return calls;
}

// text.json's keys. A leaf is a string, a list of lines, or a { "one", "other" } pair. Keys that start with _ are notes.
export function textKeys(obj = TEXT, prefix = "") {
  const out = new Map();
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("_")) continue;
    const key = prefix + k;
    if (typeof v === "string" || Array.isArray(v) || (v && typeof v === "object" && "other" in v)) out.set(key, v);
    else for (const [kk, val] of textKeys(v, key + ".")) out.set(kk, val);
  }
  return out;
}

export function placeholders(value) {
  const all = typeof value === "string" ? [value] : Array.isArray(value) ? value : Object.values(value);
  return [...new Set(all.flatMap((s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((x) => x[1])))];
}

// Does a string from the code hold words a person would read?
export function looksLikeEnglish(text) {
  const parts = text.replace(/\u0000/g, " ");
  // Words people read inside tags: alt text, tooltips, placeholders, screen reader labels.
  const attrs = [...parts.matchAll(/\b(alt|title|placeholder|aria-label|label)="([^"]*)"/g)].map((m) => m[2]).filter((a) => /[A-Za-z]{2,}/.test(a));
  if (attrs.length) return true;
  const isMarkup = /<\/?[a-zA-Z][^>]*>/.test(parts);
  const words = parts.replace(/<\/?[a-zA-Z!][^>]*>/g, " ").replace(/&#?\w+;/g, " ");
  return isMarkup ? /[A-Za-z]{2,}/.test(words) : /\b[A-Z][a-z]+\b/.test(words) || /[A-Za-z]{2,} [A-Za-z]{2,}/.test(words);
}

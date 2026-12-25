// Reads the words people see from text.json (see ../TEXT.md).
// t()      safe HTML: the text and every {placeholder} value are HTML-escaped.
// tHtml()  the text is escaped, but placeholder values go in as given (for links and bold built in code).
// tPlain() no escaping at all (page titles, which page() escapes, and plain-text email).
// tLines() an email body: one line per array entry; a line whose {placeholder} has no value is left out.
// An entry with "one" and "other" picks by vars.count.
import TEXT from "./text.json" with { type: "json" };

export { TEXT };

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function lookup(key, vars) {
  let v = TEXT;
  for (const part of key.split(".")) v = v == null ? undefined : v[part];
  if (v && typeof v === "object" && !Array.isArray(v) && "other" in v) v = Number(vars && vars.count) === 1 ? v.one : v.other;
  // A missing key shows the key itself, so a page still works; the tests catch it before deploy.
  return v === undefined ? key : v;
}

function fill(str, vars, enc) {
  return String(str).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? enc(String(vars[k])) : m));
}

const same = (s) => s;

export function t(key, vars) {
  return fill(esc(lookup(key, vars)), vars, esc);
}

export function tHtml(key, vars) {
  return fill(esc(lookup(key, vars)), vars, same);
}

export function tPlain(key, vars) {
  return fill(lookup(key, vars), vars, same);
}

export function tLines(key, vars = {}) {
  const lines = lookup(key, vars);
  return (Array.isArray(lines) ? lines : [String(lines)])
    .filter((line) => [...String(line).matchAll(/\{(\w+)\}/g)].every(([, k]) => vars[k] != null && vars[k] !== ""))
    .map((line) => fill(line, vars, same))
    .join("\n");
}

// A string for an inline <script>, safe from "</script>".
export function jsText(s) {
  return JSON.stringify(String(s)).replace(/</g, "\\u003c");
}

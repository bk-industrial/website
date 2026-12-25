// Every word people read comes from src/text.json, so the board can edit it by hand (see TEXT.md).
//   t("dues.title")                        -> HTML-safe text
//   t("overview.members", { count: 3 })    -> plural: picks "one" or "other" by count
//   t("x.y", { amount: raw("<b>$5</b>") }) -> raw() marks a value that is already HTML
//   plain("signin.mail_body", { link })     -> no escaping, for email text and subjects
//   attr("nav.label")                      -> fully escaped, for an HTML attribute
//   tGroup("labels.kind")                  -> the whole object, for labels looked up by a stored value
// Placeholders are {name}. A list of lines is joined with newlines. A missing key throws, so tests catch it.
import TEXT from "./text.json" with { type: "json" };

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
// The text itself goes between tags, so quotes can stay as typed; values from the database are fully escaped.
const escapeText = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ESC[c]);

class Raw { constructor(html) { this.html = String(html ?? ""); } toString() { return this.html; } }
export const raw = (html) => new Raw(html);

function lookup(key) {
  let v = TEXT;
  for (const part of String(key).split(".")) {
    if (v === null || typeof v !== "object" || !(part in v)) throw new Error(`text.json has no "${key}"`);
    v = v[part];
  }
  return v;
}
const isPlural = (v) => v && typeof v === "object" && !Array.isArray(v) && "other" in v && Object.keys(v).every((k) => ["zero", "one", "other"].includes(k));

function pick(key, vars) {
  let v = lookup(key);
  if (isPlural(v)) {
    const n = Number(vars && vars.count);
    v = n === 0 && "zero" in v ? v.zero : n === 1 && "one" in v ? v.one : v.other;
  }
  if (Array.isArray(v)) v = v.join("\n");
  if (typeof v !== "string") throw new Error(`text.json "${key}" is not text`);
  return v;
}

function fill(s, vars, enc) {
  return s.replace(/\{([a-z_][a-z0-9_]*)\}/gi, (m, name) => {
    if (!vars || !(name in vars)) throw new Error(`text "${s}" needs {${name}}`);
    const val = vars[name];
    return val instanceof Raw ? val.html : enc(val);
  });
}

// HTML between tags: the text and every value are escaped, except values wrapped in raw().
export function t(key, vars) {
  return fill(escapeText(pick(key, vars)), vars, escape);
}
// HTML attribute value (title, placeholder, aria-label): everything escaped.
export function attr(key, vars) {
  return escape(plain(key, vars));
}
// Plain text (email bodies, subjects, stored reasons): nothing is escaped.
export function plain(key, vars) {
  return fill(pick(key, vars), vars, (x) => String(x ?? ""));
}
// A group of labels (kind, account, status...) looked up by a value from the database.
export function tGroup(key) {
  const v = lookup(key);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`text.json "${key}" is not a group`);
  return v;
}

export { TEXT };

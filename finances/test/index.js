// Lets `node --test test/` work on Node 22 (which doesn't take a directory): Node resolves the folder to this
// file, and this loads every test/*.test.mjs. `node --test test/*.test.mjs` does the same thing directly.
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
for (const f of readdirSync(dir).filter((x) => x.endsWith(".test.mjs")).sort()) await import(new URL(f, import.meta.url));

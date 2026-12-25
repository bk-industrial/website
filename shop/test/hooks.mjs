// The worker imports two things Node doesn't have: Cloudflare's "cloudflare:email" and the
// qrcode-generator package (installed by `npm ci`, which the tests don't need). Point both at small stubs.
// Import this file before importing ../src/index.js.
import { registerHooks } from "node:module";

const stub = (name) => new URL(`./stubs/${name}`, import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:email") return { url: stub("cloudflare-email.mjs"), shortCircuit: true };
    if (specifier === "qrcode-generator") {
      try { return next(specifier, context); } catch { return { url: stub("qrcode-generator.mjs"), shortCircuit: true }; }
    }
    return next(specifier, context);
  },
});

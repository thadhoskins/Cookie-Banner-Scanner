// Bundles the hub's Lambda functions into dist/lambda (deployed by infra/hub-stack.ts):
//   api.mjs      → handler          (web API, scheduled sweeps, reachability check)
//   lambdas.mjs  → ingest, deadLetters
// with kb/ next to them. playwright is replaced by a stub: no browser runs in Lambda.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";

const out = path.resolve("dist/lambda");
fs.rmSync(out, { recursive: true, force: true });
await build({
  entryPoints: { api: "scanner/cloud/lambda-api.ts", lambdas: "scanner/cloud/lambdas.ts" },
  outdir: out, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", target: "node22", format: "esm",
  sourcemap: true, minify: false, legalComments: "none",
  alias: { playwright: "./scanner/cloud/no-browser.ts", "playwright-core": "./scanner/cloud/no-browser.ts" },
  // vite is only loaded by the local dev server.
  external: ["vite", "fsevents", "lightningcss"],
  // Bundled CommonJS packages call require(): give ESM one.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "warning",
});
fs.cpSync("kb", path.join(out, "kb"), { recursive: true });
const size = (f) => (fs.statSync(path.join(out, f)).size / 1e6).toFixed(1);
console.log(`Built dist/lambda: api.mjs ${size("api.mjs")} MB, lambdas.mjs ${size("lambdas.mjs")} MB, kb/`);

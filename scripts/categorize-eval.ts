// How well the categorizer agrees with OneTrust on cookies already categorized there
// (docs/COOKIE-CATEGORIZER.md §7). Each categorized cookie is categorized again without
// OneTrust's own answer, and the result is compared with it.
//
//   npm run categorize:eval                      fetch categorized cookies from OneTrust (read only)
//   npm run categorize:eval -- --file cookies.json   use a saved list instead
//                                                 ([{name, host, websiteDomain?, description?, categoryId}])
//   --max-pages N                                pages of 100 cookies to fetch (default 30)
//
// Writes the report to data/onetrust/categorize-eval.json and prints a summary. High
// confidence should agree at least 95% of the time and never file a cookie as Strictly
// Necessary wrongly; if it does not, adjust the weights in onetrust/categorize.ts.
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "../scanner/config";
import { evaluate, formatEval, type EvalCookie } from "../onetrust/categorize";
import { listCookiesByFilter } from "../onetrust/client";
import { isUnknownCookie } from "../onetrust/cookies";
import { oneTrustConfig } from "../onetrust/settings";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };

async function cookies(): Promise<EvalCookie[]> {
  const file = opt("file");
  if (file) return JSON.parse(fs.readFileSync(file, "utf8")) as EvalCookie[];
  const cfg = await oneTrustConfig();
  if ("missing" in cfg) { console.error(cfg.error); process.exit(1); }
  console.log("Fetching categorized cookies from OneTrust (read only)...");
  const rows = await listCookiesByFilter(cfg.value, { status: ["REVIEWED"], maxPages: Number(opt("max-pages")) || 30 });
  return rows.filter((c) => !isUnknownCookie(c) && (c.categoryId || c.categoryName)).map((c) => ({
    name: c.cookieName, host: c.host, websiteDomain: c.domains[0], description: c.description, categoryId: (c.categoryId || c.categoryName)!,
  }));
}

const list = await cookies();
const report = evaluate(list);
const out = path.join(SETTINGS.dataDir, "onetrust", "categorize-eval.json");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), ...report }, null, 2) + "\n");
console.log(formatEval(report));
console.log(`\nReport: ${out}`);

// Refresh kb/ocd-cookies.json from the Open Cookie Database (Apache-2.0).
//   npm run kb:update
import fs from "node:fs";
import path from "node:path";
import { parse } from "csv-parse/sync";

const SRC = "https://raw.githubusercontent.com/jkwakman/Open-Cookie-Database/master/open-cookie-database.csv";
const MAP: Record<string, string> = { necessary: "necessary", security: "necessary", functional: "functional", analytics: "analytics", marketing: "marketing", personalization: "personalization" };

const clean = (v?: string) => (v || "").replace(/\s+/g, " ").trim() || undefined;

const res = await fetch(SRC);
if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
const rows: Record<string, string>[] = parse(await res.text(), { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true });
const entries = rows.map((r) => ({
  n: (r["Cookie / Data Key name"] || "").trim(),
  w: r["Wildcard match"] === "1",
  c: MAP[(r.Category || "").trim().toLowerCase()] || "unknown",
  p: (r.Platform || "").trim(),
  d: (r.Domain || "").trim(),
  // Shown on the Cookies page: what it does, how long it lasts, who controls the data, their privacy page.
  ds: clean(r.Description),
  r: clean(r["Retention period"]),
  o: clean(r["Data Controller"]),
  u: /^https?:\/\//.test((r["User Privacy & GDPR Rights Portals"] || "").trim()) ? r["User Privacy & GDPR Rights Portals"].trim() : undefined,
})).filter((e) => e.n && e.c !== "unknown");
const out = path.resolve("kb", "ocd-cookies.json");
fs.writeFileSync(out, JSON.stringify({ source: "Open Cookie Database (https://github.com/jkwakman/Open-Cookie-Database), Apache-2.0", entries }));
console.log(`Wrote ${entries.length} entries to ${out}`);

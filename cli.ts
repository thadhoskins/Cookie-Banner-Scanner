// Command-line entry point:
//   npm run import -- data/sites/trial.csv [--dry-run]
//   npm run egress -- [--pass california]
//   npm run scan -- --pass texas [--sites data/sites/trial.csv] [--only id1,id2] [--max-pages 5] [--headful] [--resume RUN_ID] [--fresh-crawl]
//   npx tsx cli.ts report [--jurisdiction EU]
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const VALUE_FLAGS = ["--pass", "--sites", "--only", "--max-pages", "--resume", "--jurisdiction"];
const positional = argv.slice(1).filter((a, i, arr) => !a.startsWith("--") && !VALUE_FLAGS.includes(arr[i - 1]));

if (flag("headful")) process.env.HEADFUL = "true";

const { SETTINGS, PASSES, jurisdiction, pass: passDef } = await import("./scanner/config");
const sitesMod = await import("./scanner/sites");

function importFile(file: string, save: boolean) {
  if (!fs.existsSync(file)) { console.error(`File not found: ${file}`); process.exit(1); }
  const { sites, report } = sitesMod.parseSitesCsv(fs.readFileSync(file, "utf8"), sitesMod.readRemovedList());
  console.log(sitesMod.formatReport(report));
  if (save) { sitesMod.saveSites(sites); console.log(`\nSaved ${sites.length} site(s) to ${path.join(SETTINGS.dataDir, "sites", "sites.json")}`); }
  return sites;
}

function defaultSitesFile(): string | undefined {
  const f = path.join(SETTINGS.dataDir, "sites", "trial.csv");
  return fs.existsSync(f) ? f : undefined;
}

async function main() {
  switch (cmd) {
    case "import": {
      const file = positional[0] ?? defaultSitesFile();
      if (!file) { console.error("Usage: npm run import -- <file.csv> [--dry-run]"); process.exit(1); }
      importFile(file, !flag("dry-run"));
      return;
    }
    case "egress": {
      const { checkEgress, verifyEgress } = await import("./scanner/egress");
      const e = await checkEgress();
      for (const s of e.sources) console.log(`${s.name.padEnd(10)} ${s.ok ? `${s.country}${s.region ? "-" + s.region : ""}` : `error: ${s.error ?? "no country"}`}`);
      const passes = opt("pass") ? [passDef(opt("pass")!)] : PASSES;
      for (const p of passes) {
        const v = verifyEgress(e, jurisdiction(p.jurisdiction));
        console.log(`${v.ok ? "OK  " : "NO  "} ${p.id.padEnd(11)} ${v.reason}`);
      }
      return;
    }
    case "scan": {
      const passId = opt("pass");
      if (!passId) { console.error(`Usage: npm run scan -- --pass <${PASSES.map((p) => p.id).join("|")}> [--sites file.csv]`); process.exit(1); }
      const file = opt("sites");
      let sites = file ? importFile(file, true) : sitesMod.loadSites();
      if (!sites.length) {
        const d = defaultSitesFile();
        if (d) sites = importFile(d, true);
      }
      if (!sites.length) { console.error("No sites. Run: npm run import -- data/sites/trial.csv"); process.exit(1); }
      const only = opt("only")?.split(",").map((s) => s.trim()).filter(Boolean);
      if (only?.length) sites = sites.filter((s) => only.includes(s.id) || only.includes(s.host));
      const { startPass } = await import("./scanner/pass");
      const p = passDef(passId);
      console.log(`\n${p.label}: ${sites.length} site(s). Network needed: ${p.network}\n`);
      const h = startPass({
        passId, sites, resumeRunId: opt("resume"), freshCrawl: flag("fresh-crawl"),
        maxPages: opt("max-pages") ? Number(opt("max-pages")) : undefined,
        onLog: (l) => console.log(l),
      });
      process.on("SIGINT", () => { console.log("\nStopping after the sites in progress… (Ctrl-C again to quit now)"); h.cancel(); process.once("SIGINT", () => process.exit(130)); });
      const run = await h.done;
      console.log(`\nRun ${run.id}: ${run.state}`);
      if (run.state === "paused") console.log(`Resume with: npm run scan -- --pass ${passId} --resume ${run.id}`);
      if (run.state === "done") console.log("See results: run npm run dev and open the address it prints (default http://localhost:4300).");
      process.exit(run.state === "done" ? 0 : 2);
    }
    case "report": {
      const { loadLatest } = await import("./scanner/store");
      const j = opt("jurisdiction");
      const rows = loadLatest().filter((s) => !j || s.jurisdiction === j).sort((a, b) => a.siteUrl.localeCompare(b.siteUrl) || a.jurisdiction.localeCompare(b.jurisdiction));
      for (const s of rows) {
        const n = s.findings.filter((f) => f.severity !== "info").length;
        console.log(`${s.jurisdiction.padEnd(6)} ${s.status.padEnd(14)} ${String(n).padStart(3)} finding(s)  ${s.cmpVendor.padEnd(12)} ${s.siteUrl}`);
      }
      return;
    }
    default:
      console.log("Commands: import <file.csv> [--dry-run] | egress [--pass id] | scan --pass <texas|california|eu> [--sites file.csv] [--only ids] [--max-pages N] [--headful] [--resume RUN_ID] [--fresh-crawl] | report [--jurisdiction EU]");
  }
}

await main();

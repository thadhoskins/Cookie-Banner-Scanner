// Command-line entry point:
//   npm run import -- data/sites/trial.csv [--merge] [--dry-run]   (replaces the list; --merge adds and updates)
//   npm run inventory -- domains.csv dns.csv [--not-owned rogue.csv] [--probe] [--out data/sites/inventory.csv]
//   npm run egress -- [--pass california]
//   npm run scan -- --pass us [--sites data/sites/trial.csv] [--only id1,id2] [--new] [--max-pages 5] [--headful] [--resume RUN_ID] [--fresh-crawl]
//                  (--new: only sites with no scan in that pass's location yet)
//   npm run check [-- --site <id|host|url>[,...]] [--sites file] [--offline|--dead|--online|--all|--new-sites] [--no-browser] [--no-record]
//                 [--mark-dead <id|host> [--note "..."]] [--restore <id|host>] [--list]
//   npx tsx cli.ts report [--jurisdiction EU]
//   npm run rescore            (re-apply the current rules to stored scans; no rescanning)
//   npm run logs -- [--run ID] [--site <id|host>] [--pass eu] [--level warn] [--event location] [--q text] [--hours 24] [--limit 200] [--json]
//   npm run diagnostics -- [--run ID] [--out file.json]   (the latest run if no --run)
//   npm run onetrust -- refresh | advance | suggest | promote   (refresh: reload OneTrust data and add unmatched websites to the
//                 site list; advance: move onboarding sites along; suggest: ask the model about low-confidence cookies;
//                 promote: add decided vendor cookies to kb/overrides.json, for a developer to review and commit)
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const VALUE_FLAGS = ["--run", "--level", "--event", "--q", "--hours", "--limit", "--not-owned", "--out", "--pass", "--sites", "--only", "--max-pages", "--resume", "--jurisdiction", "--site", "--mark-dead", "--restore", "--note"];
const positional = argv.slice(1).filter((a, i, arr) => !a.startsWith("--") && !VALUE_FLAGS.includes(arr[i - 1]));

if (flag("headful")) process.env.HEADFUL = "true";

const { SETTINGS, PASSES, jurisdiction, pass: passDef } = await import("./scanner/config");
(await import("./scanner/migrate")).migrateData();
const sitesMod = await import("./scanner/sites");
const { importSites } = await import("./scanner/importer");

function importFile(file: string, save: boolean) {
  if (!fs.existsSync(file)) { console.error(`File not found: ${file}`); process.exit(1); }
  const r = importSites(fs.readFileSync(file, "utf8"), { mode: "replace", dryRun: !save });
  if (r.converted) console.log(`Converted a ${r.converted.kind} inventory export: ${r.converted.included} of ${r.converted.candidates} host(s) kept.`);
  console.log(sitesMod.formatReport(r.report));
  if (save) console.log(`\nSaved ${r.plan.sites.length} site(s) to ${path.join(SETTINGS.dataDir, "sites", "sites.json")}`);
  return r.plan.sites;
}

function defaultSitesFile(): string | undefined {
  const f = path.join(SETTINGS.dataDir, "sites", "trial.csv");
  return fs.existsSync(f) ? f : undefined;
}

async function main() {
  switch (cmd) {
    case "import": {
      const file = positional[0] ?? defaultSitesFile();
      if (!file) { console.error("Usage: npm run import -- <file.csv> [--merge] [--dry-run]"); process.exit(1); }
      if (!flag("merge")) { importFile(file, !flag("dry-run")); return; }
      if (!fs.existsSync(file)) { console.error(`File not found: ${file}`); process.exit(1); }
      const r = importSites(fs.readFileSync(file, "utf8"), { mode: "merge", dryRun: flag("dry-run") });
      if (r.converted) console.log(`Converted a ${r.converted.kind} inventory export: ${r.converted.included} of ${r.converted.candidates} host(s) kept.`);
      console.log(sitesMod.formatReport(r.report));
      console.log(`\nAdd/update: ${r.plan.added.length} new, ${r.plan.updated.length} updated, ${r.plan.unchanged} unchanged; ${r.plan.sites.length} site(s) in the list${r.saved ? "" : " (dry run, nothing saved)"}.`);
      for (const u of r.plan.updated) console.log(`  updated ${u.url}: ${u.fields.join(", ")}`);
      return;
    }
    case "inventory": {
      const inv = await import("./scanner/inventory");
      const notOwned = opt("not-owned");
      if (!positional.length && !notOwned) {
        console.error("Usage: npm run inventory -- <registrar.csv> [dns.csv ...] [--not-owned other.csv] [--probe] [--out file.csv]");
        process.exit(1);
      }
      const read = (f: string) => { if (!fs.existsSync(f)) { console.error(`File not found: ${f}`); process.exit(1); } return fs.readFileSync(f, "utf8"); };
      const registrar: import("./scanner/inventory").Candidate[] = [];
      const dnsTexts: string[] = [];
      const skipped: import("./scanner/inventory").SkippedRecord[] = [];
      for (const f of positional) {
        const text = read(f);
        const kind = inv.detectInventoryKind(text);
        console.log(`${f}: ${kind ?? "not recognized (needs a Domain Name column, or RecordName and Type columns)"}`);
        if (kind === "registrar") { const r = inv.fromRegistrar(text); registrar.push(...r.candidates); skipped.push(...r.skipped); }
        else if (kind === "dns") dnsTexts.push(text);
        else process.exit(1);
      }
      // DNS records take their organization from the registered domain they belong to.
      const { getDomain } = await import("tldts");
      const orgByDomain = new Map(registrar.filter((c) => c.organization).map((c) => [getDomain(c.host) || c.host, c.organization]));
      const dns = dnsTexts.flatMap((t) => { const r = inv.fromDns(t, orgByDomain); skipped.push(...r.skipped); return r.candidates; });
      const held = notOwned ? inv.fromRegistrar(read(notOwned), { notOwned: true }).candidates : [];
      let cands = inv.mergeCandidates(registrar, dns, held);
      if (flag("probe")) {
        console.log(`Checking ${cands.filter((c) => c.include).length} hosts from this machine (one request each)...`);
        let last = 0;
        cands = await inv.probeCandidates(cands, { onProgress: (d, t) => { if (d - last >= 50 || d === t) { last = d; console.log(`  ${d}/${t}`); } } });
      }
      const out = opt("out") ?? path.join(SETTINGS.dataDir, "sites", "inventory.csv");
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, inv.toSiteListCsv(cands));
      const skippedOut = out.replace(/\.csv$/i, "") + "-skipped.csv";
      fs.writeFileSync(skippedOut, inv.toSkippedCsv(skipped));
      console.log("\n" + inv.summarize(cands, skipped));
      console.log(`\nSite list: ${out}\nSkipped records: ${skippedOut}`);
      console.log(`Review it (change include to yes or no), then: npm run import -- "${out}"`);
      return;
    }
    case "rescore": {
      const { rescoreAll } = await import("./scanner/rescore");
      const r = rescoreAll();
      console.log(`Re-scored ${r.files} stored scan file(s); ${r.latest} are the latest per site and jurisdiction.`);
      const moved = r.changed.filter((c) => c.from !== c.to);
      console.log(`Status changed (all findings): ${moved.length}`);
      for (const c of moved) console.log(`  ${c.jurisdiction.padEnd(6)} ${c.siteUrl}  ${c.from} → ${c.to}`);
      const differ = r.changed.filter((c) => c.toConfirmed && c.toConfirmed !== c.to);
      console.log(`Different when counting confirmed findings only: ${differ.length}`);
      for (const c of differ) console.log(`  ${c.jurisdiction.padEnd(6)} ${c.siteUrl}  ${c.to} → ${c.toConfirmed}`);
      return;
    }
    case "logs": {
      const { readLogs, formatEvent } = await import("./scanner/log");
      const site = opt("site");
      const found = site ? sitesMod.loadSites().find((x) => x.id === site || x.host === site) : undefined;
      const level = opt("level") as any;
      const events = readLogs({
        runId: opt("run"), siteId: found?.id ?? site, passId: opt("pass"), level, event: opt("event"), text: opt("q"),
        since: new Date(Date.now() - Number(opt("hours") || 24) * 3600_000), limit: Number(opt("limit") || 200),
      });
      if (!events.length) console.log(`No log events match (logs are in ${path.join(SETTINGS.dataDir, "logs")}). Try --hours 168, or a lower --level.`);
      for (const e of events) console.log(flag("json") ? JSON.stringify(e) : formatEvent(e));
      return;
    }
    case "diagnostics": {
      const { listRuns, loadRun } = await import("./scanner/store");
      const { buildDiagnostics } = await import("./scanner/diagnostics");
      const id = opt("run");
      const run = id ? loadRun(id) : listRuns()[0];
      if (!run) { console.error(id ? `Run ${id} not found` : "No runs yet"); process.exit(1); }
      const out = opt("out") ?? path.join(SETTINGS.dataDir, `diagnostics-${run.id}.json`);
      const d = buildDiagnostics(run);
      fs.writeFileSync(out, JSON.stringify(d, null, 2));
      console.log(`Run ${run.id} (${run.passId}, ${run.state}): ${d.summary.completed} done, ${d.summary.failed} failed, ${d.summary.warnings} warning(s), ${d.summary.errors} error(s).`);
      for (const f of d.summary.failuresByCause) console.log(`  ${String(f.count).padStart(4)} × ${f.cause}`);
      for (const c of d.locationChecks.filter((x: any) => !x.ok) as any[]) console.log(`  location check failed at ${c.t}: ${c.reason}`);
      console.log(`Wrote ${out}. It has no secrets and masks IP addresses, so it can be shared for troubleshooting.`);
      return;
    }
    case "egress": {
      const { checkEgress, verifyEgress } = await import("./scanner/egress");
      const e = await checkEgress();
      console.log(`public IP  ${e.echoIp ?? e.ip ?? "unknown"}`);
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
      if (flag("new") && !opt("resume")) {
        const { loadLatest } = await import("./scanner/store");
        const j = passDef(passId).jurisdiction;
        const done = new Set(loadLatest().filter((s) => s.jurisdiction === j).map((s) => s.siteId));
        sites = sites.filter((s) => !done.has(s.id));
        if (!sites.length) { console.log(`No new sites: every site has been scanned in ${j}.`); return; }
        console.log(`New sites only: ${sites.length} with no scan in ${j} yet.`);
      }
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
    case "check": {
      const health = await import("./scanner/health");
      const { closeBrowser } = await import("./scanner/browser");
      const all = sitesMod.loadSites();
      const find = (k: string) => {
        const s = all.find((x) => x.id === k || x.host === k || x.url === k);
        if (!s) { console.error(`Not in the site list: ${k}`); process.exit(1); }
        return s;
      };
      const rules = health.healthRules();
      if (opt("mark-dead") || opt("restore")) {
        const s = find((opt("mark-dead") ?? opt("restore"))!);
        const h = health.setManual(s.id, opt("mark-dead") ? "mark-dead" : "restore", opt("note"));
        console.log(`${s.url}: ${h.state}${h.deadReason ? ` (${h.deadReason})` : ""}`);
        return;
      }
      const map = health.loadHealth();
      if (flag("list")) {
        const rows = all.map((s) => ({ s, h: map[s.id] })).filter((x) => x.h && x.h.state !== "active");
        if (!rows.length) console.log("No sites are failing or dead.");
        for (const { s, h } of rows) console.log(`${h!.state.padEnd(8)} ${String(h!.failures).padStart(2)}/${rules.failures}  ${s.url}${h!.deadReason ? `  ${h!.deadReason}` : ""}`);
        return;
      }
      // Which sites: --site a,b (ids, hosts or addresses), --sites file (one per line, or a CSV), more as
      // arguments, and/or a preset: --offline, --dead, --online, --all. Nothing named: --all.
      const rc = await import("./scanner/reachcheck");
      const fsMod = await import("node:fs");
      const list = [...(opt("site")?.split(",") ?? []), ...positional.slice(1)];
      const file = opt("sites");
      if (file) {
        const text = fsMod.readFileSync(file, "utf8");
        for (const line of text.split(/\r?\n/)) {
          const cell = line.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, "")).find((c) => /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(c));
          if (cell) list.push(cell);
        }
      }
      // --new-sites: the new sites (added from OneTrust) due for their every-other-day check.
      const filter = flag("new-sites") ? "new" as const : (["offline", "dead", "online", "all"] as const).find((f) => flag(f));
      const sel = { list: list.length ? list : undefined, filter: filter ?? (list.length ? undefined : "all" as const) };
      const { sites, label, unknown } = rc.selectSites(sel, all, map);
      for (const u of unknown) console.error(`Not in the site list and not an address: ${u}`);
      if (!sites.length) { console.log(filter === "new" ? "No new sites are due for a check." : "No sites to check."); return; }
      const record = !flag("no-record");
      const browser = !flag("no-browser");
      console.log(`Reachability check of ${label}: ${sites.length} site(s)${browser ? "" : ", plain requests only"}${record ? "" : ", not recorded"}` +
        ` (offline after ${rules.offline} failures in a row, dead at ${rules.failures})...`);
      const rows = await rc.checkReachability(sites, {
        record, browser, jurisdiction: opt("jurisdiction"),
        onResult: (c, d, t) => console.log(`${String(d).padStart(4)}/${t} ${rc.VERDICTS[c.verdict].label.padEnd(13)} ${c.url}  ${c.detail}${c.inList ? "" : "  (not in the list)"}${c.change ? `  → ${c.change}` : ""}`),
      });
      await closeBrowser();
      const by = (v: string) => rows.filter((r) => r.verdict === v).length;
      console.log(`\n${(Object.keys(rc.VERDICTS) as (keyof typeof rc.VERDICTS)[]).map((v) => `${rc.VERDICTS[v].label}: ${by(v)}`).join(" · ")}`);
      const back = rows.filter((r) => r.change?.startsWith("back")).length;
      if (back) console.log(`Back online: ${back}`);
      if (filter === "new") {
        const { untagDead } = await import("./scanner/newsites");
        const after = health.loadHealth();
        const ready = sites.filter((s) => after[s.id]?.lastOkAt && after[s.id]?.state !== "dead").length;
        const dead = untagDead(after);
        console.log(`New sites: ${ready} ready to scan, ${dead} dead after ${rules.failures} failed checks.`);
      }
      return;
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
    case "onetrust": {
      const sub = positional[0];
      const jobs = await import("./onetrust/jobs");
      const by = { name: "cli" };
      if (sub === "promote") {
        const { promoteToOverrides } = await import("./onetrust/decisions");
        const file = path.resolve("kb", "overrides.json");
        const n = promoteToOverrides(file);
        console.log(n ? `Added ${n} decided vendor cookie(s) to ${file}. Review the change, then commit it.` : "No decided vendor cookies to add.");
        return;
      }
      const start = sub === "refresh" ? () => jobs.startRefresh(by, undefined, { run: false })
        : sub === "advance" ? () => jobs.startAdvance(by, { run: false })
        : sub === "suggest" ? () => jobs.startSuggest(by, { run: false }) : null;
      if (!start) { console.error("Usage: npm run onetrust -- refresh | advance | suggest | promote"); process.exit(1); }
      let job;
      try { job = await start(); } catch (e: any) { console.error(e?.message ?? e); process.exit(1); }
      console.log(`${job.label}...`);
      const done = await jobs.runJob(job.id);
      const counts = done?.ok !== undefined || done?.failed !== undefined ? ` ${done?.ok ?? 0} ok, ${done?.failed ?? 0} failed.` : "";
      const added = done?.added?.length ? ` Added ${done.added.length} site(s) from OneTrust to the site list, tagged new.` : "";
      console.log(`${done?.state === "done" ? "Done." : `Finished: ${done?.state}.`}${counts}${added}${done?.error ? ` ${done.error}` : ""}`);
      for (const e of done?.errors ?? []) console.log(`  ${e.part}: ${e.error}`);
      if (done?.state === "failed") process.exit(1);
      return;
    }
    default:
      console.log("Commands: import <file.csv> [--dry-run] | egress [--pass id] | check [--site a,b] [--sites file] [--offline|--dead|--online|--all|--new-sites] [--no-browser] [--no-record] [--list] [--mark-dead id] [--restore id] | scan --pass <us|california|eu> [--sites file.csv] [--only ids] [--new] [--max-pages N] [--headful] [--resume RUN_ID] [--fresh-crawl] | report [--jurisdiction EU] | logs [--run ID] [--site id] [--level warn] [--event name] [--hours N] | diagnostics [--run ID] [--out file] | onetrust refresh|advance|suggest|promote");
  }
}

await main();

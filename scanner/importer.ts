// Site-list import shared by the dashboard and the command line. Accepts a site list
// (url, organization, owners, ...) or a domain inventory export (registrar or DNS tab),
// which is converted first. Inventory rows are not probed here; run `npm run inventory -- --probe`
// for that.
import { fromDns, fromRegistrar, detectInventoryKind, mergeCandidates, toSiteListCsv } from "./inventory";
import { saveListProblems } from "./reachability";
import { loadSites, parseSitesCsv, planImport, readRemovedList, saveSites, type ImportMode, type ImportPlan, type ImportReport } from "./sites";

export interface ImportResult {
  saved: boolean;
  plan: ImportPlan;
  report: ImportReport;
  /** Set when the file was a domain inventory export and was converted. */
  converted?: { kind: "registrar" | "dns"; candidates: number; included: number; skippedRecords: number };
}

export function importSites(text: string, opts: { mode: ImportMode; dryRun: boolean }): ImportResult {
  let csv = text;
  let converted: ImportResult["converted"];
  const kind = detectInventoryKind(text);
  if (kind) {
    const r = kind === "registrar" ? fromRegistrar(text) : fromDns(text);
    const cands = mergeCandidates(r.candidates);
    csv = toSiteListCsv(cands);
    converted = { kind, candidates: cands.length, included: cands.filter((c) => c.include).length, skippedRecords: r.skipped.length };
  }
  const { sites, report, given } = parseSitesCsv(csv, readRemovedList());
  const plan = planImport(loadSites(), sites, given, opts.mode);
  if (!opts.dryRun) { saveSites(plan.sites); saveListProblems(report, opts.mode); }
  return { saved: !opts.dryRun, plan, report, converted };
}

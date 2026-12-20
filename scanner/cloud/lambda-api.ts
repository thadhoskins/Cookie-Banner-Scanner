// The hub's API Lambda: the Express app (app.ts) behind API Gateway, with sign-in, plus the
// events that are not web requests: scheduled sweeps, the daily OneTrust refresh (which also moves
// onboarding sites along) and the daily check of new sites (EventBridge Scheduler), and the background part of the reachability check and of OneTrust jobs (an
// asynchronous invocation of the tasks function).
import serverless from "serverless-http";

process.env.SCANNER_MODE ||= "cloud";
const { app, setAuth } = await import("../../app");
const { authConfigFromEnv, createAuth, readClientSecret } = await import("./auth");
const { runCheck, startCheck, startScans } = await import("./hub");
const ot = await import("../../onetrust/jobs");

if (process.env.ALLOW_NO_AUTH !== "1") setAuth(await createAuth(await authConfigFromEnv(), { reloadClientSecret: () => readClientSecret() }));
const http = serverless(app, { binary: ["image/*", "application/octet-stream", "application/zip"] });

type Task =
  | { task: "sweep"; passIds?: string[]; scope?: "all" | "new"; maxPages?: number }
  | { task: "reachability"; id: string }
  | { task: "onetrust"; id: string }
  | { task: "onetrust-refresh" }
  | { task: "check-new-sites" }
  | { task: "import-data"; key: string; keepExisting?: boolean }
  | { task: "export-data" };

export async function handler(event: any, context: any): Promise<any> {
  if (event && typeof event.task === "string") {
    const t = event as Task;
    if (t.task === "sweep") {
      const runs = await startScans({ passIds: t.passIds, scope: t.scope, maxPages: t.maxPages }, "schedule");
      console.log(JSON.stringify({ msg: "scheduled sweep", runs: runs.map((r) => ({ id: r.id, jobs: r.cloud?.jobs })) }));
      return { runs: runs.map((r) => r.id) };
    }
    if (t.task === "reachability") { const job = await runCheck(t.id); return { state: job?.state, rows: job?.rows.length }; }
    if (t.task === "onetrust") { const job = await ot.runJob(t.id); return { state: job?.state, ok: job?.ok, failed: job?.failed }; }
    if (t.task === "onetrust-refresh") {
      // The daily refresh runs here, in this invocation. Skipped while another OneTrust job runs.
      const cur = ot.runningJob();
      if (cur) { console.log(JSON.stringify({ msg: "OneTrust refresh skipped: a job is running", job: cur.id })); return { skipped: cur.id }; }
      const job = await ot.startRefresh({ name: "schedule" }, undefined, { run: false });
      const done = await ot.runJob(job.id);
      // Then move onboarding sites along (scans finish, cookies get decided between runs).
      const advanced = await advanceOnboarding();
      return { state: done?.state, errors: done?.errors, added: done?.added?.length ?? 0, advanced };
    }
    if (t.task === "check-new-sites") {
      // New sites from OneTrust: a plain request every other day until one is online, or dead after three failures.
      try {
        const job = await startCheck({ filter: "new" });
        console.log(JSON.stringify({ msg: "new-site check started", id: job.id, sites: job.total }));
        return { id: job.id, sites: job.total };
      } catch (e: any) {
        if (e?.status === 400 || e?.status === 409) { console.log(JSON.stringify({ msg: "new-site check skipped", reason: String(e.message) })); return { skipped: String(e.message) }; }
        throw e;
      }
    }
    if (t.task === "import-data") return importData(t.key, !!t.keepExisting);
    if (t.task === "export-data") return exportData();
    throw new Error(`Unknown task ${(event as any).task}`);
  }
  return http(event, context);
}

async function advanceOnboarding() {
  const [{ isActive, loadOnboarding }, { oneTrustConfig, writesEnabled }] = await Promise.all([import("../../onetrust/onboarding"), import("../../onetrust/settings")]);
  if (!writesEnabled() || !Object.values(loadOnboarding()).some(isActive)) return null;
  const cfg = await oneTrustConfig();
  if ("missing" in cfg || ot.runningJob()) return null;
  const job = await ot.startAdvance({ name: "schedule" }, { run: false });
  const done = await ot.runJob(job.id);
  return { state: done?.state, ok: done?.ok, failed: done?.failed };
}

// Data moves (scripts/cloud-data.ts, docs/DEPLOYMENT.md §9): bundles pass through the hub bucket
// under control/import/ and control/export/.
async function importData(key: string, keepExisting: boolean) {
  if (typeof key !== "string" || !/^control\/import\/[\w.-]+\.jsonl\.gz$/.test(key)) throw new Error("import-data: key must be control/import/<name>.jsonl.gz");
  const [{ hubDepsFromEnv }, { unpackData }, { SETTINGS }, { invalidateLatest }, { migrateData }, fs, path] = await Promise.all([
    import("./aws"), import("./bundle"), import("../config"), import("../store"), import("../migrate"), import("node:fs"), import("node:path"),
  ]);
  const blobs = hubDepsFromEnv().blobs;
  const bundle = await blobs.get(key);
  if (!bundle) throw new Error(`import-data: s3://${process.env.HUB_BUCKET}/${key} not found`);
  const r = unpackData(bundle, SETTINGS.dataDir, { keepExisting });
  invalidateLatest();
  // Data from before the US-baseline change is migrated now, unless the bundle says it already was.
  const marker = path.join(SETTINGS.dataDir, ".migrated-us-baseline");
  if (!r.paths.includes(".migrated-us-baseline")) fs.rmSync(marker, { force: true });
  const migrated = migrateData();
  console.log(JSON.stringify({ msg: "data imported", key, files: r.files, bytes: r.bytes, skipped: r.skipped, migrated }));
  return { files: r.files, bytes: r.bytes, skipped: r.skipped, migrated };
}

async function exportData() {
  const [{ hubDepsFromEnv }, { packData }, { SETTINGS }] = await Promise.all([import("./aws"), import("./bundle"), import("../config")]);
  const { bundle, summary } = packData(SETTINGS.dataDir);
  const key = `control/export/${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.jsonl.gz`;
  await hubDepsFromEnv().blobs.put(key, bundle, "application/gzip");
  console.log(JSON.stringify({ msg: "data exported", key, ...summary }));
  return { key, ...summary };
}

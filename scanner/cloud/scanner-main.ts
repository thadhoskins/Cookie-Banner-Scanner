// Entry point of the scanner container (Fargate task). Settings come from the environment set
// by the scanner stack (infra/scanner-stack.ts): SCANNER_ID, SCANNER_PASS, JOBS_QUEUE_URL,
// NOW_QUEUE_URL, REPORTS_QUEUE_URL, HUB_BUCKET, HUB_REGION. See docs/DEPLOYMENT.md.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Scratch space for screenshots and the crawl list of the job in hand; nothing is kept.
process.env.DATA_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), "scanner-"));

const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`${k} is not set`); process.exit(64); } return v; };
const { SqsQueue, S3Blobs } = await import("./aws");
const { defaultWorkerConfig, runWorker } = await import("./worker");

const cfg = defaultWorkerConfig();
// ECS puts the task's own id in its metadata; it labels reports so a log can be found.
if (!cfg.task && process.env.ECS_CONTAINER_METADATA_URI_V4) {
  try { const m = await (await fetch(`${process.env.ECS_CONTAINER_METADATA_URI_V4}/task`)).json() as { TaskARN?: string }; cfg.task = m.TaskARN?.split("/").pop(); } catch { /* optional */ }
}
const handle = runWorker({
  now: new SqsQueue(need("NOW_QUEUE_URL")),
  jobs: new SqsQueue(need("JOBS_QUEUE_URL")),
  reports: new SqsQueue(need("REPORTS_QUEUE_URL")),
  blobs: new S3Blobs(need("HUB_BUCKET"), process.env.HUB_REGION || "us-east-1"),
}, cfg);

// Fargate Spot gives two minutes' notice with SIGTERM.
let interrupted = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => {
  if (interrupted) return;
  interrupted = true;
  console.log(`${sig}: returning in-flight jobs to the queue`);
  handle.interrupt().finally(() => setTimeout(() => process.exit(0), 500));
});

handle.done.then((r) => {
  console.log(JSON.stringify({ msg: "scanner exit", ...r }));
  process.exit(r.exit === "egress-mismatch" ? 2 : 0);
}, (e) => { console.error(e); process.exit(1); });

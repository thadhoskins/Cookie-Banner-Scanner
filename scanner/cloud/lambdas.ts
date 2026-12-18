// Lambda handlers that are not the web API: ingest (hub) and the dead-letter forwarder (each
// scanner region). The API handler is in lambda-api.ts.
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { PROTOCOL_VERSION, ProtocolError, type JobResult } from "./protocol";

/** Hub: scan-reports queue → applyReport. Batch size and reserved concurrency 1 keep writes in order. */
export async function ingest(event: SQSEvent | { task: "rescore" | "migrate" }): Promise<SQSBatchResponse | object> {
  const { migrateData } = await import("../migrate");
  migrateData();
  if ("task" in event) {
    if (event.task === "rescore") { const { rescoreAll } = await import("../rescore"); const r = rescoreAll(); return { files: r.files, changed: r.changed.length }; }
    return { migrated: true };
  }
  const { hubDepsFromEnv, senderCheckFromEnv } = await import("./aws");
  const { applyReportText } = await import("./ingest");
  const deps = hubDepsFromEnv();
  const check = await senderCheck(senderCheckFromEnv);
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const r of event.Records) {
    try {
      const out = await applyReportText(deps, r.body, r.attributes.SenderId, check);
      console.log(JSON.stringify({ msg: "report", id: r.messageId, ...out }));
    } catch (e: any) {
      if (e instanceof ProtocolError) { console.error(JSON.stringify({ msg: "bad report dropped", id: r.messageId, error: e.message })); continue; }
      console.error(JSON.stringify({ msg: "report failed, will retry", id: r.messageId, error: String(e?.message || e) }));
      batchItemFailures.push({ itemIdentifier: r.messageId });
    }
  }
  return { batchItemFailures };
}

let checkPromise: Promise<any> | null = null;
const senderCheck = (make: () => Promise<any>) => (checkPromise ??= make());

/**
 * Scanner region: a job that reached the dead-letter queue (it crashed its task every try)
 * is reported to the hub as failed, so every job ends with a result.
 */
export async function deadLetters(event: SQSEvent): Promise<SQSBatchResponse> {
  const { SqsQueue } = await import("./aws");
  const reports = new SqsQueue(process.env.REPORTS_QUEUE_URL!);
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const r of event.Records) {
    let job: any;
    try { job = JSON.parse(r.body); } catch { console.error(`Dropping a dead letter that is not JSON: ${r.messageId}`); continue; }
    if (typeof job?.jobId !== "string" || typeof job?.runId !== "string" || typeof job?.site?.id !== "string") { console.error(`Dropping a dead letter that is not a job: ${r.messageId}`); continue; }
    const now = new Date().toISOString();
    const result: JobResult = {
      v: PROTOCOL_VERSION, type: "job.result", scanner: job.scanner ?? process.env.SCANNER_ID ?? "unknown", at: now,
      jobId: job.jobId, runId: job.runId, siteId: job.site.id, attempt: Number(r.attributes.ApproximateReceiveCount || 0),
      outcome: "failed", error: { code: "DEAD_LETTER", message: "The scan stopped its task on every try (crash or out of memory)", retryable: false },
      image: { version: process.env.IMAGE_VERSION || "dlq-forwarder", ruleSetVersion: job.ruleSetVersion ?? "", protocol: [PROTOCOL_VERSION] }, finishedAt: now,
    };
    try { await reports.send([{ body: JSON.stringify(result) }]); } catch (e: any) { console.error(e); batchItemFailures.push({ itemIdentifier: r.messageId }); }
  }
  return { batchItemFailures };
}

// Lambda handlers that are not the web API: ingest (hub) and the dead-letter forwarder (each
// scanner region). The API handler is in lambda-api.ts.
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { errorInfo, logger } from "../log";
import { PROTOCOL_VERSION, ProtocolError, type JobResult } from "./protocol";

/** The ids in a report, for the log line, without trusting it. */
function reportIds(body: string) {
  try { const r = JSON.parse(body); return { event: String(r.type ?? "?"), scanner: typeof r.scanner === "string" ? r.scanner : undefined, runId: typeof r.runId === "string" ? r.runId : undefined, siteId: typeof r.siteId === "string" ? r.siteId : undefined, outcome: r.outcome, step: r.step }; } catch { return { event: "?" }; }
}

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
      const { event, outcome, step, ...ids } = reportIds(r.body);
      (out.applied ? logger.info : logger.warn)(`ingest.${event}`, out.note, { ...ids, data: { messageId: r.messageId, applied: out.applied, outcome, step, receiveCount: Number(r.attributes.ApproximateReceiveCount || 1) } });
    } catch (e: any) {
      const { event, ...ids } = reportIds(r.body);
      if (e instanceof ProtocolError) { logger.error("ingest.bad", `Bad report dropped: ${e.message}`, { ...ids, err: errorInfo(e), data: { messageId: r.messageId, type: event } }); continue; }
      logger.error("ingest.retry", `Report failed, will retry: ${String(e?.message || e)}`, { ...ids, err: errorInfo(e), data: { messageId: r.messageId, type: event, receiveCount: Number(r.attributes.ApproximateReceiveCount || 1) } });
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
    try { job = JSON.parse(r.body); } catch { logger.error("dlq.bad", `Dropping a dead letter that is not JSON: ${r.messageId}`); continue; }
    if (typeof job?.jobId !== "string" || typeof job?.runId !== "string" || typeof job?.site?.id !== "string") { logger.error("dlq.bad", `Dropping a dead letter that is not a job: ${r.messageId}`); continue; }
    logger.error("dlq.job", `Job ${job.jobId} for ${job.site.url ?? job.site.id} crashed its task on every try; reporting it as failed`, { runId: job.runId, siteId: job.site.id, scanner: job.scanner, data: { receiveCount: Number(r.attributes.ApproximateReceiveCount || 0) } });
    const now = new Date().toISOString();
    const result: JobResult = {
      v: PROTOCOL_VERSION, type: "job.result", scanner: job.scanner ?? process.env.SCANNER_ID ?? "unknown", at: now,
      jobId: job.jobId, runId: job.runId, siteId: job.site.id, attempt: Number(r.attributes.ApproximateReceiveCount || 0),
      outcome: "failed", error: { code: "DEAD_LETTER", message: "The scan stopped its task on every try (crash or out of memory)", retryable: false },
      image: { version: process.env.IMAGE_VERSION || "dlq-forwarder", ruleSetVersion: job.ruleSetVersion ?? "", protocol: [PROTOCOL_VERSION] }, finishedAt: now,
    };
    try { await reports.send([{ body: JSON.stringify(result) }]); } catch (e: any) { logger.error("dlq.send", `Could not report dead letter ${r.messageId}: ${e?.message || e}`, { runId: job.runId, siteId: job.site.id, err: errorInfo(e) }); batchItemFailures.push({ itemIdentifier: r.messageId }); }
  }
  return { batchItemFailures };
}

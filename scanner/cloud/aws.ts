// AWS implementations of the transport (SQS, S3, ECS) and the wiring from environment
// variables that the CDK stacks set (infra/). docs/DEPLOYMENT.md lists every variable.
import { ECSClient, ListTasksCommand, RunTaskCommand, type RunTaskCommandInput } from "@aws-sdk/client-ecs";
import { GetRoleCommand, IAMClient } from "@aws-sdk/client-iam";
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, SQSClient, SendMessageBatchCommand } from "@aws-sdk/client-sqs";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import type { HubDeps, ScannerChannels, ScannerConfig, TaskStarter } from "./dispatcher";
import type { SenderCheck } from "./ingest";
import type { Blobs, InQueue, OutMessage, OutQueue, QueueMessage } from "./transport";

const clients = new Map<string, unknown>();
function client<T>(kind: string, region: string, make: () => T): T {
  const k = `${kind}:${region}`;
  if (!clients.has(k)) clients.set(k, make());
  return clients.get(k) as T;
}
const sqs = (region: string) => client("sqs", region, () => new SQSClient({ region }));
const s3 = (region: string) => client("s3", region, () => new S3Client({ region }));
const ecs = (region: string) => client("ecs", region, () => new ECSClient({ region }));
const ssm = (region: string) => client("ssm", region, () => new SSMClient({ region }));

/** https://sqs.eu-central-1.amazonaws.com/123456789012/name → eu-central-1 */
export function queueRegion(url: string): string {
  const m = /^https:\/\/sqs[.-]([a-z0-9-]+)\.amazonaws\.com\//.exec(url);
  if (!m) throw new Error(`Not an SQS queue URL: ${url}`);
  return m[1];
}

export class SqsQueue implements InQueue, OutQueue {
  private c: SQSClient;
  constructor(readonly url: string) { this.c = sqs(queueRegion(url)); }

  async receive({ max, waitSeconds, visibilitySeconds }: { max: number; waitSeconds: number; visibilitySeconds?: number }): Promise<QueueMessage[]> {
    const r = await this.c.send(new ReceiveMessageCommand({
      QueueUrl: this.url, MaxNumberOfMessages: Math.min(10, max), WaitTimeSeconds: waitSeconds, VisibilityTimeout: visibilitySeconds,
      MessageSystemAttributeNames: ["ApproximateReceiveCount", "SenderId"],
    }));
    return (r.Messages ?? []).map((m) => ({
      id: m.MessageId!, body: m.Body ?? "", receiptHandle: m.ReceiptHandle!,
      receiveCount: Number(m.Attributes?.ApproximateReceiveCount ?? 1), senderId: m.Attributes?.SenderId,
    }));
  }
  async delete(m: QueueMessage) { await this.c.send(new DeleteMessageCommand({ QueueUrl: this.url, ReceiptHandle: m.receiptHandle })); }
  async setVisibility(m: QueueMessage, seconds: number) {
    await this.c.send(new ChangeMessageVisibilityCommand({ QueueUrl: this.url, ReceiptHandle: m.receiptHandle, VisibilityTimeout: seconds }));
  }
  async send(messages: OutMessage[]) {
    const fifo = this.url.endsWith(".fifo");
    for (let i = 0; i < messages.length; i += 10) {
      const batch = messages.slice(i, i + 10);
      const r = await this.c.send(new SendMessageBatchCommand({
        QueueUrl: this.url,
        Entries: batch.map((x, n) => ({ Id: String(n), MessageBody: x.body, ...(fifo ? { MessageGroupId: x.groupId ?? "default", MessageDeduplicationId: x.dedupId } : {}) })),
      }));
      if (r.Failed?.length) throw new Error(`SQS refused ${r.Failed.length} message(s): ${r.Failed.map((f) => `${f.Code} ${f.Message}`).join("; ")}`);
    }
  }
}

export class S3Blobs implements Blobs {
  private c: S3Client;
  constructor(readonly bucket: string, region: string) { this.c = s3(region); }
  async put(key: string, body: Buffer | string, contentType: string) {
    await this.c.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }
  async get(key: string): Promise<Buffer | null> {
    try {
      const r = await this.c.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return Buffer.from(await r.Body!.transformToByteArray());
    } catch (e: any) {
      if (e instanceof NoSuchKey || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }
  async link(key: string, seconds: number) { return getSignedUrl(this.c, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: seconds }); }
}

/** What a scanner stack publishes in SSM Parameter Store, in its own region, for the hub. */
export interface ScannerResources {
  jobsQueueUrl: string;
  nowQueueUrl: string;
  cluster: string;
  taskDefinition: string;
  subnets: string[];
  securityGroups: string[];
  /** Fargate Spot first, on-demand Fargate when Spot has no capacity. */
  spot: boolean;
}

export class EcsTasks implements TaskStarter {
  constructor(private region: string, private r: ScannerResources) {}
  private family() { return this.r.taskDefinition.replace(/^.*task-definition\//, "").replace(/:\d+$/, ""); }

  async running(): Promise<number> {
    const out = await ecs(this.region).send(new ListTasksCommand({ cluster: this.r.cluster, family: this.family(), desiredStatus: "RUNNING" }));
    return out.taskArns?.length ?? 0;
  }

  async start(count: number, reason: string): Promise<number> {
    let started = 0;
    const base: Omit<RunTaskCommandInput, "count"> = {
      cluster: this.r.cluster, taskDefinition: this.r.taskDefinition, startedBy: "cookie-monitor-hub",
      networkConfiguration: { awsvpcConfiguration: { subnets: this.r.subnets, securityGroups: this.r.securityGroups, assignPublicIp: "ENABLED" } },
      tags: [{ key: "reason", value: reason.slice(0, 255) }], propagateTags: "TASK_DEFINITION",
    };
    while (started < count) {
      const n = Math.min(10, count - started); // RunTask starts at most 10 at a time
      let r = await ecs(this.region).send(new RunTaskCommand({ ...base, count: n, ...(this.r.spot ? { capacityProviderStrategy: [{ capacityProvider: "FARGATE_SPOT", weight: 1 }] } : { launchType: "FARGATE" }) }));
      let ok = r.tasks?.length ?? 0;
      if (ok < n && this.r.spot) {
        // No Spot capacity (or another placement failure): the rest on on-demand Fargate.
        r = await ecs(this.region).send(new RunTaskCommand({ ...base, count: n - ok, capacityProviderStrategy: [{ capacityProvider: "FARGATE", weight: 1 }] }));
        ok += r.tasks?.length ?? 0;
      }
      started += ok;
      if (ok === 0) throw new Error(`ECS started no tasks: ${(r.failures ?? []).map((f) => `${f.reason}${f.detail ? ` (${f.detail})` : ""}`).join("; ") || "no reason given"}`);
      if (ok < n) break;
    }
    return started;
  }
}

// ---------------------------------------------------------------- hub wiring

export interface HubScannerEnv extends ScannerConfig { parameter: string }

/** SCANNERS: JSON list of { id, passId, region, label, maxTasks, jobsPerTask, parameter }. */
export function scannersFromEnv(env = process.env): HubScannerEnv[] {
  const raw = env.SCANNERS;
  if (!raw) return [];
  const list = JSON.parse(raw) as Partial<HubScannerEnv>[];
  return list.map((s) => {
    if (!s.id || !s.passId || !s.region || !s.parameter) throw new Error(`SCANNERS entry needs id, passId, region and parameter: ${JSON.stringify(s)}`);
    return { id: s.id, passId: s.passId, region: s.region, label: s.label, maxTasks: s.maxTasks ?? 10, jobsPerTask: s.jobsPerTask ?? 30, parameter: s.parameter };
  });
}

const resourceCache = new Map<string, { at: number; r: ScannerResources }>();
async function scannerResources(s: HubScannerEnv): Promise<ScannerResources> {
  const hit = resourceCache.get(s.id);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.r;
  const out = await ssm(s.region).send(new GetParameterCommand({ Name: s.parameter }));
  const r = JSON.parse(out.Parameter?.Value ?? "{}") as ScannerResources;
  resourceCache.set(s.id, { at: Date.now(), r });
  return r;
}

/** A queue or task starter whose resources are looked up (once, then cached) on first use. */
class LazyChannels implements ScannerChannels {
  constructor(private s: HubScannerEnv) {}
  private async q(which: "jobsQueueUrl" | "nowQueueUrl") { return new SqsQueue((await scannerResources(this.s))[which]); }
  jobs: OutQueue = { send: async (m) => (await this.q("jobsQueueUrl")).send(m) };
  now: OutQueue = { send: async (m) => (await this.q("nowQueueUrl")).send(m) };
  tasks: TaskStarter = {
    start: async (n, reason) => new EcsTasks(this.s.region, await scannerResources(this.s)).start(n, reason),
    running: async () => new EcsTasks(this.s.region, await scannerResources(this.s)).running(),
  };
}

let hub: HubDeps | null = null;
/** The hub's dependencies in the cloud: HUB_BUCKET, AWS_REGION and SCANNERS. */
export function hubDepsFromEnv(env = process.env): HubDeps {
  if (hub) return hub;
  const bucket = env.HUB_BUCKET;
  if (!bucket) throw new Error("HUB_BUCKET is not set");
  const region = env.AWS_REGION || "us-east-1";
  const scanners = scannersFromEnv(env);
  const channels = new Map(scanners.map((s) => [s.id, new LazyChannels(s)]));
  hub = {
    scanners, bucket, blobs: new S3Blobs(bucket, region),
    channels: (id) => { const c = channels.get(id); if (!c) throw new Error(`Unknown scanner ${id}`); return c; },
    jobTtlHours: Number(env.JOB_TTL_HOURS || 72),
    log: (l) => console.log(l),
  };
  return hub;
}

/**
 * SCANNER_ROLES: JSON { scannerId: [role names] }: the scanner task role and its dead-letter
 * forwarder. Reports for a scanner must come from one of its roles (SQS SenderId = role id).
 */
export async function senderCheckFromEnv(env = process.env): Promise<SenderCheck | undefined> {
  if (!env.SCANNER_ROLES) return undefined;
  const map = JSON.parse(env.SCANNER_ROLES) as Record<string, string[]>;
  const iam = new IAMClient({ region: env.AWS_REGION || "us-east-1" });
  const ids = new Map<string, { set: Set<string>; at: number }>();
  const resolve = async (scanner: string) => {
    const set = new Set<string>();
    for (const RoleName of map[scanner] ?? []) {
      try { const r = await iam.send(new GetRoleCommand({ RoleName })); if (r.Role?.RoleId) set.add(r.Role.RoleId); } catch (e: any) { console.warn(`Role ${RoleName} not found yet: ${e?.message || e}`); }
    }
    ids.set(scanner, { set, at: Date.now() });
    return set;
  };
  for (const scanner of Object.keys(map)) await resolve(scanner);
  // SenderId for a role session is "<RoleId>:<session name>". A scanner deployed (or its roles
  // replaced) after this function started is looked up again, at most every 5 minutes.
  return async (scannerId, senderId) => {
    if (!senderId || !(scannerId in map)) return false;
    const roleId = senderId.split(":")[0];
    let hit = ids.get(scannerId);
    if (!hit?.set.has(roleId) && (!hit || Date.now() - hit.at > 5 * 60_000)) hit = { set: await resolve(scannerId), at: Date.now() };
    return hit.set.has(roleId);
  };
}

// AWS implementations of the transport (SQS, S3, ECS) and the wiring from environment
// variables that the CDK stacks set (infra/). docs/DEPLOYMENT.md lists every variable.
import { ECSClient, ListTasksCommand, RunTaskCommand, type RunTaskCommandInput } from "@aws-sdk/client-ecs";
import { GetRoleCommand, IAMClient } from "@aws-sdk/client-iam";
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, SQSClient, SendMessageBatchCommand } from "@aws-sdk/client-sqs";
import type { HubDeps, ScannerChannels, TaskStarter } from "./dispatcher";
import { approvedScanners } from "./registry";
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

/** The resources a scanner stack reports in its registration (registry.ts), for the hub. */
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

let hub: HubDeps | null = null;
/**
 * The hub's dependencies in the cloud: HUB_BUCKET and AWS_REGION. The scanners are the approved
 * entries of the registry (registry.ts), read again on every use, so a scanner approved in the
 * dashboard is used at once, without a deploy.
 */
export function hubDepsFromEnv(env = process.env): HubDeps {
  if (hub) return hub;
  const bucket = env.HUB_BUCKET;
  if (!bucket) throw new Error("HUB_BUCKET is not set");
  const region = env.AWS_REGION || "us-east-1";
  const resourcesOf = (id: string) => {
    const r = approvedScanners().find((x) => x.id === id);
    if (!r) throw Object.assign(new Error(`Scanner ${id} is not approved`), { status: 400 });
    return r;
  };
  hub = {
    get scanners() { return approvedScanners(); },
    bucket, blobs: new S3Blobs(bucket, region),
    channels: (id): ScannerChannels => ({
      jobs: { send: async (m) => new SqsQueue(resourcesOf(id).resources.jobsQueueUrl).send(m) },
      now: { send: async (m) => new SqsQueue(resourcesOf(id).resources.nowQueueUrl).send(m) },
      tasks: {
        start: async (n, reason) => { const r = resourcesOf(id); return new EcsTasks(r.region, r.resources).start(n, reason); },
        running: async () => { const r = resourcesOf(id); return new EcsTasks(r.region, r.resources).running(); },
      },
    }),
    jobTtlHours: Number(env.JOB_TTL_HOURS || 72),
    log: (l) => console.log(l),
  };
  return hub;
}

/**
 * Who may report for a scanner: its task role and its dead-letter forwarder role (SQS records
 * the sender's role id). The role names follow the deployment's fixed pattern,
 * <RESOURCE_PREFIX>-<scanner id>-scanner-task and -dlq-forwarder, so a scanner that registers
 * later is checked the same way. SCANNER_ROLES (JSON { scannerId: [role names] }) overrides it.
 */
export async function senderCheckFromEnv(env = process.env): Promise<SenderCheck | undefined> {
  const map = env.SCANNER_ROLES ? JSON.parse(env.SCANNER_ROLES) as Record<string, string[]> : undefined;
  const prefix = env.RESOURCE_PREFIX;
  if (!map && !prefix) return undefined;
  const rolesFor = (id: string) => map ? map[id] ?? [] : /^[a-z][a-z0-9]{1,11}$/.test(id) ? [`${prefix}-${id}-scanner-task`, `${prefix}-${id}-dlq-forwarder`] : [];
  const iam = new IAMClient({ region: env.AWS_REGION || "us-east-1" });
  const ids = new Map<string, { set: Set<string>; at: number }>();
  const resolve = async (scanner: string) => {
    const set = new Set<string>();
    for (const RoleName of rolesFor(scanner)) {
      try { const r = await iam.send(new GetRoleCommand({ RoleName })); if (r.Role?.RoleId) set.add(r.Role.RoleId); } catch (e: any) { console.warn(`Role ${RoleName} not found: ${e?.message || e}`); }
    }
    ids.set(scanner, { set, at: Date.now() });
    return set;
  };
  // SenderId for a role session is "<RoleId>:<session name>". Roles are looked up on first use,
  // and again at most every 5 minutes when a sender doesn't match (a role replaced by a deploy).
  return async (scannerId, senderId) => {
    if (!senderId || !rolesFor(scannerId).length) return false;
    const roleId = senderId.split(":")[0];
    let hit = ids.get(scannerId);
    if (!hit || (!hit.set.has(roleId) && Date.now() - hit.at > 5 * 60_000)) hit = { set: await resolve(scannerId), at: Date.now() };
    return hit.set.has(roleId);
  };
}

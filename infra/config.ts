// Deployment settings for one environment (dev, prod): infra/environments/<env>.json.
// infra/environments/example.json is the template; docs/DEPLOYMENT.md §3 explains each field.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ScannerSpec {
  /** Short id, also used in resource names: us, eu, ca. */
  id: string;
  /** The location it scans as: us (US baseline), california, eu. */
  passId: "us" | "california" | "eu";
  region: string;
  /** Most tasks one dispatch starts. Each task runs `slots` browsers. */
  maxTasks?: number;
  slots?: number;
  cpu?: number;
  memoryMiB?: number;
  /** Fargate Spot first (cheaper), on-demand when Spot has no capacity. Default true. */
  spot?: boolean;
  /** Extra scanner settings (docs/DEPLOYMENT.md §19.2), e.g. { "NAV_TIMEOUT_MS": "60000" }. */
  environment?: Record<string, string>;
}

export interface DeployConfig {
  env: string;
  account: string;
  /** The hub (dashboard, API, data): us-east-1. */
  hubRegion: string;
  /** Optional custom domain for the dashboard; without it the CloudFront address is used. */
  domain?: { name: string; certificateArn: string };
  oidc: { issuer: string; clientId: string; scopes?: string; groupsClaim?: string; viewerGroups?: string[]; adminGroups?: string[] };
  scanners: ScannerSpec[];
  /** The scanner used for rechecks (a pass id). Default "us". */
  homePass?: string;
  /**
   * EventBridge Scheduler: when the full sweep runs (in `timezone`), or null for none. newSites: when
   * new sites (from OneTrust) are checked; daily is right, each one is checked every other day.
   */
  schedule?: { sweep: string; timezone: string; newSites?: string | null } | null;
  /** "instance" (a t4g.nano NAT instance, cheapest) or "gateway" (managed NAT gateway). */
  nat?: "instance" | "gateway";
  /** Gets the alarm and budget emails. */
  alertEmail?: string;
  /** Monthly budget alert in USD (0 = none). */
  budgetUsd?: number;
  /** A prebuilt scanner image (ECR URI with tag). Without it, CDK builds scanner.Dockerfile on deploy. */
  scannerImage?: string;
  /** Recorded on every scan, e.g. a git commit. */
  imageVersion?: string;
  /** Extra hub settings (docs/DEPLOYMENT.md §19.1), e.g. { "STATUS_MODE": "confirmed" }. */
  hubEnvironment?: Record<string, string>;
  /**
   * The OneTrust module (docs/DEPLOYMENT.md §7a). Without it the module shows a setup page.
   * The client secret goes in the OneTrustSecret the stack creates, never here.
   */
  onetrust?: {
    /** The OneTrust app host, e.g. app.onetrust.com. */
    host: string;
    clientId: string;
    /** The Okta groups that may change OneTrust (schedule scans, publish scripts). */
    adminGroups?: string[];
    /** false switches off every change to OneTrust. Default true. */
    writes?: boolean;
    /** EventBridge Scheduler: when the OneTrust data is refreshed (in schedule.timezone), or null for never. */
    refresh?: string | null;
    /**
     * Model suggestions for unknown cookies (docs/COOKIE-CATEGORIZER.md §11): Claude on Amazon Bedrock.
     * Omit or null for none. The account needs access to the model in that region.
     */
    model?: { id?: string; region?: string } | null;
  };
}

/** Set by the stacks themselves; an `environment` entry may not replace them. */
export const RESERVED_ENV = new Set([
  "SCANNER_MODE", "APP_BUILD", "DATA_DIR", "HUB_BUCKET", "HUB_REGION", "SCANNERS", "PREAPPROVED_SCANNERS", "RESOURCE_PREFIX", "ACCOUNT_ID", "HOME_PASS", "PUBLIC_URL", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_SCOPES",
  "OIDC_GROUPS_CLAIM", "VIEWER_GROUPS", "ADMIN_GROUPS", "OIDC_SECRET_ARN", "OIDC_CLIENT_SECRET", "SESSION_SECRET", "TASKS_FUNCTION_NAME", "SCANNER_ROLES",
  "ALLOW_NO_AUTH", "SCANNER_ID", "SCANNER_PASS", "SCANNER_SLOTS", "SCANNER_MAX_RECEIVES", "JOBS_QUEUE_URL", "NOW_QUEUE_URL", "REPORTS_QUEUE_URL",
  "IMAGE_VERSION", "SCAN_CONCURRENCY", "NODE_OPTIONS", "SKIP_EGRESS_CHECK",
  "ONETRUST_HOST", "ONETRUST_CLIENT_ID", "ONETRUST_CLIENT_SECRET", "ONETRUST_SECRET_ARN", "ONETRUST_ADMIN_GROUPS", "ONETRUST_WRITES", "ALLOW_LOCAL_ONETRUST", "COOKIE_MODEL", "COOKIE_MODEL_ID", "COOKIE_MODEL_REGION",
]);

const ID = /^[a-z][a-z0-9]{1,11}$/;

export function validate(c: DeployConfig): DeployConfig {
  const errs: string[] = [];
  if (!ID.test(c.env)) errs.push("env: 2–12 lowercase letters or digits, starting with a letter");
  if (!/^\d{12}$/.test(c.account)) errs.push("account: the 12-digit AWS account id");
  if (!c.hubRegion) errs.push("hubRegion is required");
  if (!c.oidc?.issuer || !c.oidc?.clientId) errs.push("oidc.issuer and oidc.clientId are required");
  if (!c.scanners?.length) errs.push("scanners: at least one");
  const ids = new Set<string>(), passes = new Set<string>();
  for (const s of c.scanners ?? []) {
    if (!ID.test(s.id)) errs.push(`scanner id "${s.id}": 2–12 lowercase letters or digits`);
    if (ids.has(s.id)) errs.push(`scanner id "${s.id}" is used twice`);
    if (passes.has(s.passId)) errs.push(`two scanners scan as "${s.passId}"`);
    if (!["us", "california", "eu"].includes(s.passId)) errs.push(`scanner ${s.id}: passId must be us, california or eu`);
    ids.add(s.id); passes.add(s.passId);
  }
  const envCheck = (where: string, e?: Record<string, string>) => {
    for (const [k, v] of Object.entries(e ?? {})) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(k)) errs.push(`${where}: "${k}" is not an environment variable name`);
      else if (RESERVED_ENV.has(k) || k.startsWith("AWS_")) errs.push(`${where}: ${k} is set by the deployment and can't be changed here`);
      if (typeof v !== "string") errs.push(`${where}.${k}: the value must be a string`);
    }
  };
  envCheck("hubEnvironment", c.hubEnvironment);
  for (const s of c.scanners ?? []) envCheck(`scanner ${s.id} environment`, s.environment);
  if (c.homePass && !passes.has(c.homePass)) errs.push(`homePass "${c.homePass}" has no scanner`);
  if (c.onetrust) {
    const o = c.onetrust;
    if (!/^app(-[a-z]+)?\.onetrust\.com$|^(trial|uat)\.onetrust\.com$/.test(o.host ?? "")) errs.push("onetrust.host: the OneTrust app host, such as app.onetrust.com");
    if (!o.clientId) errs.push("onetrust.clientId is required (the secret goes in the OneTrust secret, not here)");
    if (o.adminGroups && !Array.isArray(o.adminGroups)) errs.push("onetrust.adminGroups: a list of group names");
    if (o.refresh && !/^(cron|rate)\(.+\)$/.test(o.refresh)) errs.push("onetrust.refresh: an EventBridge schedule expression, e.g. cron(23 5 * * ? *)");
    if (o.model && (typeof o.model !== "object" || (o.model.id !== undefined && !/^[\w.:-]+$/.test(o.model.id)) || (o.model.region !== undefined && !/^[a-z]{2}(-[a-z]+)+-\d$/.test(o.model.region)))) {
      errs.push("onetrust.model: {id?, region?}, e.g. {\"id\": \"anthropic.claude-haiku-5-5\", \"region\": \"us-east-1\"}");
    }
  }
  if (c.schedule?.newSites && !/^(cron|rate)\(.+\)$/.test(c.schedule.newSites)) errs.push("schedule.newSites: an EventBridge schedule expression, e.g. cron(41 6 * * ? *)");
  if (c.domain && !c.domain.certificateArn.includes(":us-east-1:")) errs.push("domain.certificateArn must be an ACM certificate in us-east-1 (CloudFront needs that)");
  if (errs.length) throw new Error(`Deployment settings are not valid:\n- ${errs.join("\n- ")}`);
  return c;
}

export function loadConfig(env: string, dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "environments")): DeployConfig {
  const file = path.join(dir, `${env}.json`);
  if (!fs.existsSync(file)) throw new Error(`No settings for "${env}": create ${file} from example.json (docs/DEPLOYMENT.md §3)`);
  return validate(JSON.parse(fs.readFileSync(file, "utf8")));
}

/** Names fixed in advance, so the hub and the scanner stacks can refer to each other without stack outputs. */
export const names = (c: Pick<DeployConfig, "env" | "account">) => {
  const p = `ccm-${c.env}`;
  return {
    prefix: p,
    hubBucket: `${p}-hub-${c.account}`,
    reportsQueue: `${p}-scan-reports`,
    oidcSecret: `${p}/oidc`,
    oneTrustSecret: `${p}/onetrust`,
    apiFunction: `${p}-api`,
    tasksFunction: `${p}-tasks`,
    ingestFunction: `${p}-ingest`,
    jobsQueue: (id: string) => `${p}-${id}-jobs.fifo`,
    nowQueue: (id: string) => `${p}-${id}-now.fifo`,
    cluster: (id: string) => `${p}-${id}`,
    taskFamily: (id: string) => `${p}-scanner-${id}`,
    taskRole: (id: string) => `${p}-${id}-scanner-task`,
    execRole: (id: string) => `${p}-${id}-scanner-exec`,
    dlqRole: (id: string) => `${p}-${id}-dlq-forwarder`,
  };
};

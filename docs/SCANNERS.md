# AWS deployment with distributed scanners

Status: **built (v0.4)**, waiting for the AWS account. v0.4 adds scanner self-registration (§4.3) and Okta sign-in.

This document extends the main design (`DESIGN.md` §3 and §3b), and replaces its sweep flow (§3.4) and probe flow (§3b, "How a probe works").
- [DEPLOYMENT.md](DEPLOYMENT.md) is the step-by-step guide to deploying and running it.
- §11 lists what changed from the v0.2 draft, and why.
- §10 lists the decisions still open.

## 1. What this phase delivers

The local tool becomes an AWS application with one **hub** and several **scanners**.

- **Hub (us-east-1):** the dashboard, API, data, schedule, results and screenshots. It owns all state: the site list, site health (offline and dead), runs, results and issues.
- **Scanners:** one per location, each in the AWS region that gives the right visitor location:
  - **US baseline** (us-east-1, beside the hub);
  - **California** (us-west-1, N. California);
  - **EU** (eu-central-1, Frankfurt).

  Every scanner is the same container image with different settings.
- **The hub sends the work.** A scan is started by the schedule, or by an admin in the dashboard for all sites, new sites, a subset or one site.
  - The hub sends each scanner the exact sites to scan.
  - **Scanners keep no site list and no state between scans.** They scan, store the results and screenshots in the hub's bucket, and report back.
- **Scanners only make outbound calls.** Nothing connects into a scanner, so it needs no open ports, load balancer or public endpoint.
- **A scanner costs nothing while idle:** its tasks exit a minute after their queues empty.
- **Local mode keeps working.** `npm run dev` and `npm run scan` run on one machine as before. The cloud code paths are tested in-process, with in-memory queues and storage.

## 2. Layout

```
                         Company users (Okta)
                                    │ OIDC sign-in
┌──────────────────────────── Hub: us-east-1 ─────────────────────────────────┐
│ CloudFront ─▶ S3 (dashboard files)                                          │
│     │ /api /auth /evidence                                                  │
│     ▼                                                                       │
│ API Gateway ─▶ Lambda api ──────┐                                           │
│ Scheduler ───▶ Lambda tasks ────┼──▶ EFS: sites, health, runs, scans,       │
│ SQS scan-reports ─▶ Lambda ingest┘     latest results (JSON files)          │
│        ▲                 │ jobs + ecs:RunTask                               │
│        │                 ▼                                                  │
│ S3 hub bucket: results/, evidence/, control/runs/  ◀── written by scanners  │
└────────┼─────────────────┼──────────────────────────┬───────────────────────┘
         │                 ▼                          ▼                      ▼
         │   US scanner (us-east-1)     California (us-west-1)    EU (eu-central-1)
         │   SQS jobs.fifo + now.fifo   the same                  the same
         │   Fargate Spot tasks (arm64, Chromium)
         └─── reports (outbound only), from every scanner
```

**One AWS account per environment** (dev and prod), each holding the hub and every scanner region. That keeps IAM simple: a scanner's task role is given access to the hub's queue and bucket in the same account.

## 3. How the hub and scanners talk

### 3.1 Principles

1. **The hub decides; scanners do.** Every job carries what is needed to scan one site from one location:
   - the site's scan settings;
   - its last crawl list;
   - the location's id.

   The location's definition (expected geography, OneTrust override, scenarios) is in the scanner image's code. A scanner never reads the hub's data or the site list.
2. **Pull, never push.** Jobs wait on a queue in the scanner's region. Scanners pull them, so a scanner that isn't running costs nothing, and work waits safely until one starts.
3. **Small messages, big files in S3.** A full scan result (often hundreds of KB) and its screenshots go to the hub bucket. Messages carry the S3 key, a checksum and a summary.
4. **At-least-once, idempotent.** Any message can arrive twice. Each job has an id, and the hub ignores a result it has already applied.
5. **IAM only, no shared secrets.** Scanners use their task role. The hub checks which role sent each report.
6. **Versioned.** Every message has `v`, the protocol version (§3.7).

### 3.2 Channels

| Direction | Channel | Used for |
|---|---|---|
| Hub → scanner | **SQS FIFO** `ccm-<env>-<id>-jobs.fifo` in the scanner's region | Sweep jobs. `MessageGroupId` is the site's host, so a host never has two scans at once in one location, even across tasks (the per-host politeness rule). `MessageDeduplicationId` is a hash of the job id. |
| Hub → scanner | **SQS FIFO** `ccm-<env>-<id>-now.fifo` | Ad hoc jobs ("Scan this site", a chosen subset, rechecks). Scanners read it before the sweep queue, so a one-site scan doesn't wait behind a 500-site sweep. |
| Hub → scanner | **ecs:RunTask** in the scanner's region | Starts tasks when jobs are queued: `ceil(jobs / 30)`, minus tasks already running, up to `maxTasks`. Fargate Spot first, on-demand when Spot has no capacity. |
| Hub → scanner | **S3** `control/runs/<runId>.json` in the hub bucket | Run state: running, paused or cancelled. Scanners read it before each job, cached for 30 seconds. |
| Scanner → hub | **SQS standard** `ccm-<env>-scan-reports` in the hub | Registration (§4.3), job progress, job results and scanner status (§3.4). The ingest function reads it. Its address is built from fixed names, so a scanner knows it without being told. |
| Scanner → hub | **S3** hub bucket | The full `SiteScan` JSON under `results/`, and screenshots under `evidence/`, written before the result is reported. |

**Why queues and not direct calls.**
- Queues give retries, dead-letter queues, back-pressure and work that waits for capacity, with no server running in between.
- A hub that called scanners directly would need an open endpoint and a running service in every region.
- A scanner that asked the hub for work over HTTP would need the hub to track leases, retries and timeouts, which SQS already does.
- EventBridge and Step Functions add cost and moving parts, and give nothing this flow needs.

**Why run control is an S3 object, not an API call.** Scanners need one fact: is this run still wanted? An object in the bucket they already write to answers that, with no API routes, no extra IAM-authorized endpoint and no hub function invoked per job.

### 3.3 The job (hub → scanner)

There is one message per **site × location**. The authoritative types are in `scanner/cloud/protocol.ts`.

```ts
interface ScanJob {
  v: 1;
  type: "scan.job";
  jobId: string;              // `${runId}.${siteId}`
  runId: string;              // ends with the location's pass id, e.g. 20261218T031700Z-eu
  scanner: string;            // "eu": the scanner it was sent to
  passId: string;             // "eu": the location it scans as
  jurisdiction: string;       // "EU": the scanner's image holds the definition
  issuedAt: string;
  expiresAt: string;          // 72 h later; a job not started by then is reported "expired"
  ruleSetVersion: string;     // the scanner must have this rule set
  site: {                     // the fields the scan engine uses, nothing else
    id; url; host; pathPrefix; name; environment; trimbleOwned;
    seedPaths; excludePaths; maxPages; rejectSelector; acceptSelector;
  };
  crawl?: { createdAt: string; maxPages: number; pages: string[] };  // reused unless freshCrawl
  options: { quickCheck: boolean; freshCrawl: boolean; maxPages?: number; darkPatterns?: boolean; linkChecks?: boolean };
  output: { bucket: string; resultsPrefix: "results/"; evidencePrefix: "evidence/" };
}
```

Site owners' names, organization and notes stay in the hub: they don't change how a site is scanned.

### 3.4 Reports (scanner → hub)

There are three message types on `scan-reports` for scanning, and two for registration (§4.3). Each carries `v` and `scanner`; the scanning ones also carry the ECS task id and a timestamp.

```ts
/** Progress, at most once per step (reachability check, crawl, S0…S3, upload). */
interface JobUpdate { v: 1; type: "job.update"; jobId; runId; siteId; attempt: number; step: string }

/** The end of one job, whatever happened. */
interface JobResult {
  v: 1; type: "job.result"; jobId; runId; siteId; attempt: number;
  outcome: "scanned" | "skipped" | "failed" | "cancelled" | "expired" | "refused";
  scan?: { bucket; key; sha256; bytes; status; findings };  // scanned and skipped
  crawl?: { createdAt; maxPages; pages };                   // stored by the hub, sent with the next job
  error?: { code; message; retryable };
  egress?: { country?; region?; checkedAt };
  image: { version; ruleSetVersion; protocol: number[] };
  startedAt?; finishedAt;
}

/** The scanner task itself. */
interface ScannerStatus {
  v: 1; type: "scanner.status"; passId;
  state: "starting" | "ready" | "egress-mismatch" | "draining" | "stopped" | "interrupted" | "error";
  egress?: { country?; region?; matches: boolean; reason: string };
  image; slots: number; jobsDone: number; detail?: string;
}

/** Sent by the scanner stack on every deploy, and on destroy (§4.3). */
interface ScannerRegister {
  v: 1; type: "scanner.register"; passId; region; label?;
  maxTasks: number; jobsPerTask: number; slots: number;
  resources: { jobsQueueUrl; nowQueueUrl; cluster; taskDefinition; subnets: string[]; securityGroups: string[]; spot: boolean };
  stack?; imageVersion?; at?;
}
interface ScannerDeregister { v: 1; type: "scanner.deregister"; stack?; at? }
```

What each outcome means:

| Outcome | When | What the hub does |
|---|---|---|
| `scanned` | The scan ran. The JSON is in S3. | Checks the checksum and reads the JSON. Updates latest results, findings, issues and the cookie index. Records the scan in site health and stores the crawl list. |
| `skipped` | The reachability check (`options.quickCheck`) found the site down: no DNS, refused, a 404, parked, a timeout, … | Stores the not-live result. Counts a failure in site health: offline after 3, dead per its rule. |
| `failed` | A scanner error on the last try, or the job reached the dead-letter queue. | Records the error for that site and location. Health is unchanged, as locally. |
| `cancelled` | The run was cancelled before the job started. | Counts it as cancelled. |
| `expired` | The job waited past `expiresAt`. | Counts it as expired; the next sweep includes the site again. |
| `refused` | A protocol or rule-set version the image can't run, or the job was sent to the wrong scanner. | Counts it as refused and records why. Nothing was scanned. |

A run that is paused also gets `held` counts: jobs the scanners dropped while the run was paused (§3.9).

### 3.5 One scan, start to finish

```mermaid
sequenceDiagram
  participant U as Dashboard / schedule
  participant H as Hub (api or tasks function)
  participant Q as Scanner queues (region)
  participant S as Scanner task (Fargate Spot)
  participant B as Hub S3
  participant R as scan-reports + ingest
  U->>H: Start (locations[], all | new | siteIds[])
  H->>H: One run per location, saved on EFS
  H->>B: control/runs/<runId>.json = running
  H->>Q: SendMessageBatch (FIFO, group = host)
  H->>S: ecs:RunTask (N tasks)
  S->>S: Location check (several IP geolocation services)
  S->>R: scanner.status ready (or egress-mismatch, then exit 2)
  loop Until both queues are empty for 60 s
    S->>Q: ReceiveMessage (now first; 1 message per free browser)
    S->>B: GetObject control/runs/<runId>.json (cached 30 s)
    S->>R: job.update (reachability check, crawl, S0…S3)
    S->>Q: ChangeMessageVisibility every 2 min while scanning
    S->>B: PutObject scan JSON + screenshots
    S->>R: job.result (S3 key, checksum, summary)
    S->>Q: DeleteMessage
  end
  S->>R: scanner.status stopped
  R->>H: Apply: latest, findings, health, crawl list, run progress
```

Details that matter:

- **One message per receive, per browser.** FIFO queues can return several messages from the same group in one receive, which would put two scans on one host. Each free browser slot receives one message, so a host's group stays locked while its scan runs.
- **Report, then delete.** If a task dies between the two, the job is delivered again, and the hub ignores the duplicate result (§3.6).
- **Visibility timeout 15 minutes, extended every 2 minutes** while the scan runs, so a slow site isn't handed to a second task.
- **Location check** at start, and again after every few jobs (`egressRecheckEvery`), as locally. On a mismatch the task:
  - stops taking jobs and leaves its messages on the queue;
  - logs `Location check FAILED: …`;
  - reports `egress-mismatch` and exits with code 2.

  The hub then pauses that scanner's running runs, and an alarm fires. A result is never recorded from the wrong place.
- **Spot interruption** (SIGTERM, with 2 minutes' notice): the task stops receiving, makes its in-flight messages visible again, reports `interrupted` and exits. Another task picks the jobs up.
- **Retries:** a job is delivered up to 3 times, then goes to the scanner region's dead-letter queue.
  - On the last try, the scanner reports `failed` itself.
  - A small function in each scanner region reports anything that reaches the dead-letter queue without a result (a crash or out of memory) as `failed`, so every job ends with a result.

### 3.6 How the hub checks and applies reports

- **Sender:** SQS records the IAM role that sent each message (`SenderId`). Ingest accepts a scanner's reports only from that scanner's task role or dead-letter forwarder role. It looks the role ids up with `iam:GetRole` and refreshes them at most every 5 minutes.
- **Run:** a report must be for a run of the scanner that sent it. Run ids end with the location's pass id, and the scanner's IAM policy lets it write only under `results/*-<its pass>/` and `evidence/*-<its pass>/`.
- **File:** the scan JSON's SHA-256 must match the report.
- **Once only:** each run's results are applied under a lock on the shared volume (`scanner/lock.ts`). A second `job.result` for a job that already has one is ignored. `job.update` messages can arrive late or out of order on a standard queue; updates for a finished job are dropped.
- **Run end:** when every job has a result, or is skipped, expired or held, the run is done.
- **Registration:** see §4.3.
- **Bad messages:** a report that doesn't parse, or that comes from the wrong sender, is logged and dropped. A report that fails for another reason is retried, and goes to `scan-reports-dlq` after 5 tries (alarm).

### 3.7 Versions

- **Protocol:** every message carries `v`. Each build reads the versions in `SUPPORTED_VERSIONS` (`scanner/cloud/protocol.ts`); today that is version 1 only. When a version 2 comes, builds read 1 and 2, so the hub and scanners can be upgraded one at a time, hub first.
- **Image:** each scanner reports its image version, rule-set version and protocol versions in every status and result. A scanner that gets a job for a rule set or protocol it doesn't have reports `refused` and doesn't scan.
- **Scoring:** scanners score with their image's rules. The hub can rescore stored scans from their observations at any time (`npm run cloud -- rescore`), so a rule change needs no rescan.

### 3.8 Starting a scan: sweeps, new sites, subsets and one site

| Start | Who | Sites in the run |
|---|---|---|
| Schedule (weekly by default) | EventBridge Scheduler → the tasks function | Every active company-owned site, not dead |
| **Start › Compliance scan: all sites** | Admin | The same, for the chosen locations |
| **Start › Compliance scan: new sites** | Admin | Sites with no result from that location yet |
| **Site list: Scan the new sites** | Admin, after an import | The same, from every location |
| **Chosen sites** | Admin; also the API (`POST /api/runs` with `siteIds`) | The listed sites, dead ones included |
| **Scan this site** / confirming a reachability check of offline sites | Admin | One site, or the offline sites the hub's check couldn't settle, from the home location (`homePass`, default US) |

- **A run covers one location.** Runs started together share a `batchId`, and the dashboard groups them. Per-location runs keep each scanner's permissions, progress, pause and failures separate.
- Ad hoc runs (chosen sites, one site, rechecks) use the `now` queue.
- A one-site scan typically takes 1–2 minutes to start a task (Fargate start plus image pull), then a few minutes to scan.

### 3.9 Cancel and pause

- **Cancel:** the hub sets the run's control object to `cancelled`. Within 30 seconds, scanners report the run's remaining jobs as `cancelled` without scanning them, and the run ends.
- **Pause** (a failed location check, or by hand): the hub sets the control object to `paused`.
  - Scanners delete that run's queued jobs as they reach them, so the jobs don't use up their tries waiting. They count as `held`.
  - Scans already running finish.
- **Resume:** the hub sends the run's unfinished jobs again with new deduplication ids, and starts tasks. Sites removed from the site list in the meantime are skipped as `removed`.

## 4. The scanners

### 4.1 What each scanner is

Each scanner is one CDK stack, `ScannerStack` (`infra/scanner-stack.ts`), deployed to the scanner's region. They are all the same definition:

| Part | Detail |
|---|---|
| Queues | `…-jobs.fifo` and `…-now.fifo`, plus `…-jobs-dlq.fifo` (after 3 receives). All use SSE-SQS encryption and require TLS. |
| Compute | An ECS cluster, and a Fargate task definition: arm64, 2 vCPU / 4 GB, 3 browsers. Fargate Spot, with on-demand fallback chosen by the hub. |
| Network | Public subnets with public IPs and no NAT; a security group with **no inbound rules**; an S3 gateway endpoint (free). |
| Image | `scanner.Dockerfile`: the bundled worker on the Playwright image, run as the image's non-root user. CDK builds it and pushes it to each region, or a prebuilt image is named in the settings. |
| Logs | `/ccm-<env>/scanner/<id>`, kept 1 month. A metric filter on `Location check FAILED` drives an alarm. |
| Dead letters | A small function that reports dead-lettered jobs to the hub as `failed`. |
| Registration | A CloudFormation custom resource that sends `scanner.register` to the hub on every deploy, and `scanner.deregister` on destroy. It runs with the dead-letter forwarder's role. |
| Task role | Receive, delete and change visibility on its own queues. Send to the hub's `scan-reports`. Put objects under its own location's prefixes in the hub bucket; read `control/runs/`. **No access to the hub's data, and no secrets.** |

The task gets its settings from environment variables set by the stack: the scanner id and pass, queue URLs, the hub's reports queue, bucket and region, the number of browser slots, and the image version. Nothing else needs to be configured on the scanner.

### 4.2 The three scanners

| Scanner | Region | Scans as | Expected location (checked) | Notes |
|---|---|---|---|---|
| `us` | us-east-1 (N. Virginia), beside the hub | **US baseline**: a US visitor outside California | US, not California | The home location for one-site scans and rechecks. Compared with California, it shows whether California-specific behaviour takes effect. |
| `ca` | us-west-1 (N. California) | **California** | US, California | State-level geolocation of AWS addresses is confirmed on the first run. See D3. |
| `eu` | eu-central-1 (Frankfurt) | **EU** | An EU country | |

Adding a location (for example the UK or Canada) takes:
- a jurisdiction entry in `scanner/config.ts`;
- a scanner entry in the settings file;
- deploying the hub (it needs the new jurisdiction's code) and the new scanner stack.

A new scanner for an existing location needs only its stack: it registers itself, and an admin approves it (§4.3).

### 4.3 Registration: how the hub learns about scanners

Scanners register themselves. The hub keeps a registry, and sends work only to approved scanners.

**The scanner's address for the hub** is the hub's reports queue:

```
https://sqs.<hubRegion>.amazonaws.com/<account>/ccm-<env>-scan-reports
```

It is built from the environment name, the account and the hub region, which the scanner stack takes from the same settings file as the hub. So a scanner needs no hub web address, API key or endpoint. SQS authenticates every message with the sender's IAM role, and the queue accepts messages only from the account.

**Flow:**

```
cdk deploy Ccm-<env>-Scanner-<id>
  └─ creates queues, cluster, task definition, roles, network
  └─ Registration custom resource ──scanner.register──► scan-reports ──► ingest
                                                                          ├─ sender is the scanner's role?
                                                                          ├─ resource names, account, region right?
                                                                          └─ registry: scanners/registry/<id>.json
                                                                                ├─ in the settings file → approved
                                                                                └─ otherwise → pending (an admin approves)
```

**Checks** (`scanner/cloud/registry.ts`). A registration is refused, and the reasons logged, unless:
- SQS shows it was sent by `ccm-<env>-<id>-scanner-task` or `ccm-<env>-<id>-dlq-forwarder` (the same sender check as every report, §3.6);
- the location is one the hub knows;
- both queues are in the scanner's region and the hub's account, and named `ccm-<env>-<id>-jobs.fifo` and `-now.fifo`;
- the cluster is `ccm-<env>-<id>` and the task definition `ccm-<env>-scanner-<id>`;
- subnet and security group ids are well formed, and task limits are in range.

The hub's IAM permissions match: it can send only to queues named `ccm-<env>-*-jobs.fifo` and `-now.fifo`, start tasks only from `ccm-<env>-scanner-*` task definitions, and pass only `ccm-<env>-*-scanner-task` and `-scanner-exec` roles, in any region of its account. A registration can't point the hub at anything else.

**States:** `pending` → `approved` ⇄ `disabled`; `removed` after `scanner.deregister`.
- One approved scanner per location. Approving another disables the current one ("Replaced by scanner …").
- Scanners in the settings file (`PREAPPROVED_SCANNERS`, set at the hub's deploy) are approved on their first registration, unless the location already has an approved scanner.
- Every deploy registers again. That updates the resources, limits and image version, and keeps the state. A change of location or region sends the scanner back to `pending`.
- A removed scanner that registers again starts as `pending`.
- Admins approve and disable scanners on Admin › Scanners (`POST /api/scanners/<id>/approve` or `/disable`). The record keeps who decided and when.

**Status:** the hub stores each scanner's last status (state, location check, image, when last seen) from its `scanner.status` reports. Admin › Scanners shows it beside the registration state.

Texas is not part of the plan. It was in the local trial only because the trial machine is in Texas; it is now the US baseline (`us`).

## 5. What stays in the hub

- **Site list, health, runs, latest results:** JSON files on an EFS volume.
  - The layout and code are the same as locally (`scanner/store.ts`, `scanner/health.ts`).
  - The api, tasks and ingest functions mount the volume, and share it through file locks (`scanner/lock.ts`).
  - Offline and dead are worked out at ingest from each `job.result`, exactly as locally.
  - The dispatcher leaves dead sites out of sweeps.
- **Crawl lists:** stored per site from each result, and sent with the next job, so a scanner never needs its own cache.
- **Results:** the full `SiteScan` JSON in the hub bucket (`results/<runId>/<siteId>/attempt-<n>.json`). A copy is on EFS for the dashboard.
- **Screenshots:** in the same bucket (`evidence/<runId>/<siteId>/…`), served through 5-minute pre-signed links after the sign-in check.
- **EU screenshots in the EU:** if they must stay in the EU (open question Q6 in the design), the EU scanner can write to an EU bucket instead. The job's `output.bucket` names the bucket, and the hub presigns from it. That is not built yet (D4).

## 6. Security

- No inbound network access to any scanner. All traffic is outbound TLS.
- No long-lived keys. Scanners use their ECS task role, and the hub's functions their execution roles.
- **IAM boundaries:**
  - The hub can send only to scanner job queues, start only scanner task definitions, and pass only scanner roles, all limited by the `ccm-<env>-` name prefix (§4.3).
  - The hub sends work only to approved scanners, and accepts a registration only from the scanner's own roles and with the expected resource names.
  - Each scanner can write only under its own location's prefixes.
  - Ingest accepts reports only from the sending scanner's roles.
- Queues and buckets are encrypted; the bucket is private (Block Public Access); TLS is required.
- Scanner IP addresses come from AWS and change with each task. Only the country and region from the location check are stored.
- **Dashboard sign-in** is Okta, over OIDC with PKCE, with viewer and admin roles from Okta groups. Any OIDC provider works. See DEPLOYMENT.md §7.3 and §14.
- Everything already decided in the design stays in force:
  - no CAPTCHA solving;
  - the ignore-robots rule only for company-owned sites;
  - cookie values stored only as a shape and a hash;
  - no HAR files.

## 7. Cost

These are estimates; DEPLOYMENT.md §16 has the detail. With weekly sweeps of 500 sites from three locations, expect roughly **$20–40 a month**. The main parts:
- the NAT instance for the hub functions (about $7, including its public IP);
- Fargate Spot (about $5–15, billed only while scanning);
- logs and alarms (about $2–4);
- storage that grows slowly.

The protocol itself adds less than $1: SQS messages, cross-region S3 writes, and the dead-letter functions.

## 8. Plan

| Step | Scope | State |
|---|---|---|
| **C0 Protocol in code** | `scanner/cloud/protocol.ts`, the in-memory transport, dispatcher, worker and ingest; the US baseline replaces Texas | Done. Tested in-process, including real Chromium against fixture sites. |
| **C2 Scanner worker** | SQS and S3 transport, the worker loop, Spot handling, the container image, `ScannerStack` | Done. The image builds, and Chromium runs in it. AWS calls are tested with mocks. |
| **C3 Hub** | Cloud mode for the API, OIDC sign-in, the api, tasks and ingest functions, `HubStack`, the scanner panel and cloud scan controls | Done. Synth tests check both stacks. |
| **C1 Region spike** | Deploy to the dev account; check the location from each region; run the 21-site trial from each | Waiting for the AWS account. See DEPLOYMENT.md §10. |
| **C4 Cutover** | Import the site list; run one full sweep beside a laptop sweep; compare the results | Results match, apart from explained differences (location, blocked sites); the Privacy team signs off. |
| **C5 Operations** | Alarms, the runbook (DEPLOYMENT.md §12), promotion from dev to prod | Production sweeps run on schedule with no manual steps. |

## 9. The code

| Area | Files |
|---|---|
| Protocol and transport | `scanner/cloud/protocol.ts`, `transport.ts` (in-memory), `aws.ts` (SQS, S3, ECS) |
| Scanner registry | `scanner/cloud/registry.ts` |
| Hub | `scanner/cloud/dispatcher.ts` (jobs and tasks), `ingest.ts` (reports), `hub.ts` (cloud mode for the API), `auth.ts` (sign-in) |
| Functions | `scanner/cloud/lambda-api.ts` (api and tasks), `lambdas.ts` (ingest and the dead-letter forwarder) |
| Scanner | `scanner/cloud/worker.ts`, `scanner-main.ts`, `scanner.Dockerfile` |
| API | `app.ts`, shared by the local server (`server.ts`) and the api function |
| Infrastructure | `infra/` (CDK), `scripts/build-lambdas.mjs`, `scripts/cloud.ts` |
| Tests | `tests/cloud.test.ts`, `aws.test.ts`, `hub.test.ts`, `infra.test.ts`, `bundle.test.ts`, `cloud-cli.test.ts`, `e2e/cloud.test.ts` |

`scanner/scan.ts`, the checks, `health.ts` and `store.ts` are unchanged; they run in the scanner and the hub as they do locally.

## 10. Decisions

| # | Decision | Result |
|---|---|---|
| D1 | One AWS account per environment, or a separate account for scanners | **One account per environment**, all regions in it |
| D2 | Which EU region | **eu-central-1** (Frankfurt) |
| D3 | If AWS addresses in us-west-1 don't geolocate to California | Open; checked in C1. The location check refuses to scan from the wrong place. The fallback is the OneTrust override for OneTrust sites, with the others flagged. |
| D4 | Must EU screenshots stay in the EU (design Q6)? | Open. Everything starts in the hub bucket; an EU bucket can be added without a protocol change. |
| D5 | CDK or Terraform | **CDK in TypeScript** |
| D6 | Who may start scans | **Admins** (an IdP group); viewers can't |
| D7 | Hub storage | **JSON files on EFS** (§11) |

## 11. Changes from the v0.2 draft

| Draft | Built | Why |
|---|---|---|
| DynamoDB for sites, health, runs and results | JSON files on EFS, mounted by the hub functions | The same store code as local mode, with no second implementation to keep in step; the data is small. DynamoDB stays an option if the site count grows by an order of magnitude. |
| `/scanner/v1/*` IAM-authorized API routes for run state | An S3 control object per run | No extra API surface; scanners already write to that bucket |
| A job carries a snapshot of the jurisdiction | A job names the jurisdiction; the image holds its definition | One source of truth; the image and rule set versions are checked anyway |
| One run covering several locations | One run per location, grouped by `batchId` | Separate progress, pause and permissions per scanner |
| Paused jobs stay on the queue | Paused jobs are dropped and sent again on resume | Waiting jobs would use up their 3 tries and be dead-lettered |
| A scanner registry in the database | Scanners register themselves on deploy, through the reports queue; the registry is JSON on EFS; settings-file scanners are approved automatically, others by an admin | No hub deploy to add or move a scanner; no SSM parameters to read. (v0.3 used the settings file plus SSM parameters.) |
| Scanner ids `us-east`, `us-ca` | `us`, `ca`, `eu` | Short resource names |
| The API behind the Lambda Web Adapter | serverless-http | No container image for the API; small zip bundles |

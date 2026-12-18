# Next phase: AWS deployment with distributed scanners

Status: **Draft for review (v0.1).** It extends the main design (`DESIGN.md` §3 and §3b) and
replaces its sweep flow (§3.4) and probe flow (§3b, "How a probe works"). Decisions still
needed are listed in §10.

## 1. What this phase delivers

The local tool becomes an AWS application with one **hub** and several **scanners**:

- **Hub (us-east-1):** dashboard, API, database, scheduler, results and evidence. It owns all
  state: the site list, site health (offline and dead), schedules, runs, results and issues.
- **Scanners:** one per location, each in the AWS region that gives the right visitor
  location: **EU** (eu-central-1, Frankfurt), **California** (us-west-1, N. California) and
  **US East** (us-east-1, beside the hub). Each scanner is the same container image with a
  different configuration.
- **The hub sends the work.** A scan is started by the schedule, or by a person in the
  dashboard for all sites, new sites, a subset or one site. The hub sends each scanner the
  exact sites to scan. **Scanners keep no site list and no state between scans.** They scan,
  store the evidence, and report back.
- **Scanners only make outbound calls.** Nothing connects into a scanner, so it needs no open
  ports, load balancer or public endpoint. A scanner costs nothing while idle.

## 2. Layout

```
                         Trimble users (TID / Okta)
                                    │
┌──────────────────────────── Hub: us-east-1 ─────────────────────────────────┐
│ CloudFront ─▶ S3 (dashboard)                                                │
│ API Gateway (JWT) ─▶ Lambda: API ─────▶ DynamoDB: sites, health, runs, jobs,│
│        │                 │               latest results, issues, scanners   │
│        │ IAM-only routes │ "Scan now"                                       │
│        │ /scanner/v1/*   ▼                                                  │
│        │           Lambda: dispatcher ◀── EventBridge Scheduler (sweeps)    │
│        │                 │  1 job per site × location, then ecs:RunTask     │
│        │                 ▼                                                  │
│        │      ┌──────────┴───────────────┬──────────────────────┐           │
│        │      │                          │                      │           │
│ SQS scan-reports (standard) ─▶ Lambda: ingest ─▶ DynamoDB, model queue §6.6a│
│        ▲      │                          │                      │           │
│ S3: results + evidence (scans/…, evidence/…)                    │           │
└────────┼──────┼──────────────────────────┼──────────────────────┼───────────┘
         │      ▼                          ▼                      ▼
         │  US East scanner          California scanner       EU scanner
         │  (us-east-1)              (us-west-1)              (eu-central-1)
         │  SQS jobs + jobs-now      SQS jobs + jobs-now      SQS jobs + jobs-now
         │  Fargate Spot tasks       Fargate Spot tasks       Fargate Spot tasks
         └─── reports, scan JSON and screenshots, sent by every scanner (outbound only)
```

**One AWS account per environment** (dev and prod), each holding the hub and every scanner
region. That keeps IAM simple: a scanner's task role is given access to the hub's queue,
bucket and IAM-only API routes in the same account. A scanner in another account (for
example, one owned by an EU team) also works: its role is added to the same three
resource policies.

## 3. How the hub and scanners talk

### 3.1 Principles

1. **The hub decides; scanners do.** Every job carries everything needed to scan one site
   from one location, including the site's settings and its last crawl list. A scanner never
   reads the database or the site list.
2. **Pull, never push.** Jobs wait on a queue in the scanner's region. Scanners pull them, so
   a scanner that isn't running costs nothing, and work waits safely until one starts.
3. **Small messages, big files in S3.** A full scan result (often hundreds of KB) and its
   screenshots go to S3. Messages carry the S3 key, a checksum and a summary.
4. **At-least-once, idempotent.** Any message can arrive twice. Each job has an ID, and the
   hub ignores a report it has already applied.
5. **IAM only, no shared secrets.** Scanners sign every call with their task role. The hub
   checks who sent each report.
6. **Versioned.** Every message has `v` (the protocol version). The hub only sends jobs a
   scanner's image can run (§3.7).

### 3.2 Channels

| Direction | Channel | Used for |
|---|---|---|
| Hub → scanner | **SQS FIFO** `scan-jobs.fifo` in the scanner's region | Sweep jobs. `MessageGroupId` = the site's host, so a host never has two scans at once, even across tasks (the per-host politeness rule). `MessageDeduplicationId` = job ID |
| Hub → scanner | **SQS FIFO** `scan-jobs-now.fifo` in the scanner's region | Ad hoc jobs ("Scan this site", a chosen subset). Scanners check it before the sweep queue, so a one-site scan doesn't wait behind a 500-site sweep |
| Hub → scanner | **ecs:RunTask** in the scanner's region | Starts tasks when jobs are queued: `ceil(jobs / 30)` per region, up to a cap (default 10). One task for an ad hoc scan if none is running |
| Scanner → hub | **SQS standard** `scan-reports` in the hub | Job progress, job results and scanner status (§3.4). The ingest Lambda reads it |
| Scanner → hub | **S3** results bucket in the hub | The full `SiteScan` JSON and screenshots, written before the result is reported |
| Scanner → hub | **API Gateway, IAM-authorized routes** `/scanner/v1/*` | Two small reads: is this run still wanted (cancel and pause), and is this image version still allowed. Cached for 30 seconds |

**Why queues and not direct calls.** Queues give retries, dead-letter queues, back-pressure
and work that waits for capacity, with no server running in between. A hub that called
scanners directly would need an open endpoint and a running service in every region. A
scanner that asked the hub for work over HTTP would need the hub to track leases, retries
and timeouts, which SQS already does. EventBridge and Step Functions were considered too:
they add cost and moving parts, and give nothing this flow needs.

### 3.3 The job (hub → scanner)

One message per **site × location**. Everything the scanner needs is in it:

```ts
interface ScanJob {
  v: 1;
  type: "scan.job";
  jobId: string;              // ULID; also the SQS deduplication ID
  runId: string;
  scanner: string;            // e.g. "eu": the scanner this job was sent to
  issuedAt: string;
  expiresAt: string;          // a job not started by then is reported "expired", not scanned
  jurisdiction: {             // a snapshot, so the scanner needs no config of its own
    id: string; regime: string; scenarios: string[];
    expectedGeo: { country: string; state?: string; countries?: string[]; notState?: string[] };
    otGeo?: object; locale: string; timezone: string;
  };
  ruleSetVersion: string;     // the scanner must support it (§3.7)
  site: {                     // the fields the scan engine uses, nothing else
    id: string; url: string; host: string; pathPrefix: string;
    seedPaths: string[]; excludePaths: string[]; maxPages: number;
    rejectSelector?: string; acceptSelector?: string; trimbleOwned: boolean;
  };
  crawl?: { version: string; pages: string[] };   // last crawl list, reused unless freshCrawl
  options: {
    quickCheck: boolean; freshCrawl: boolean;
    darkPatternChecks: boolean; linkChecks: boolean;
    otOverride: string[];     // other jurisdictions to cross-check with the OneTrust override
  };
  output: { bucket: string; prefix: string };     // where results and screenshots go
}
```

Site owners' names, organization and notes stay in the hub: they don't change how a site is
scanned.

### 3.4 Reports (scanner → hub)

Three message types on `scan-reports`. Each carries `v`, `scanner`, the ECS task ID and a
timestamp.

```ts
/** Progress, at most once per step (quick check, crawl, S0…S3, upload). Feeds "Watch" in the dashboard. */
interface JobUpdate { v: 1; type: "job.update"; jobId: string; runId: string; attempt: number; step: string; at: string }

/** The end of one job, whatever happened. */
interface JobResult {
  v: 1; type: "job.result"; jobId: string; runId: string; attempt: number;
  outcome: "scanned" | "skipped" | "failed" | "cancelled" | "expired" | "refused";
  scan?: { key: string; sha256: string; bytes: number; status: string; findings: number };
  quickCheck?: { state: string; failure?: string; status?: number; detail: string };  // feeds offline and dead
  crawl?: { version: string; pages: string[] };   // stored by the hub, sent with the next job
  error?: { code: string; message: string; retryable: boolean };
  egress: { country: string; region?: string; method: "egress" | "override"; checkedAt: string };
  image: { version: string; browser: string };
  startedAt: string; finishedAt: string;
}

/** The scanner task itself: starting, its location check, draining, stopping. */
interface ScannerStatus {
  v: 1; type: "scanner.status";
  state: "starting" | "ready" | "egress-mismatch" | "draining" | "stopped" | "interrupted";
  egress?: { country: string; region?: string; matches: boolean; detail: string };
  image: { version: string; browser: string }; slots: number; jobsDone: number; at: string;
}
```

What each outcome means:

| Outcome | When | What the hub does |
|---|---|---|
| `scanned` | The scan ran. The JSON is in S3 | Reads the JSON, re-scores it if the hub's rules are newer, updates latest results, findings, issues and the cookie index; records the scan in site health |
| `skipped` | The quick check found no site (name doesn't resolve, connection refused) | Stores a not-live result, counts a failure in site health (offline after 3, dead per its rule) |
| `failed` | Scanner error after the last retry | Shows `SCAN_ERROR` for that site and location; health is unchanged (neutral, as today) |
| `cancelled` | The run was cancelled before this job started | Marks the job cancelled |
| `expired` | The job waited past `expiresAt` | Marks it expired; the next sweep includes the site again |
| `refused` | Wrong protocol or rule version, or the job was sent to the wrong scanner | Marks it refused and raises an alarm. Nothing was scanned |

### 3.5 One scan, start to finish

```mermaid
sequenceDiagram
  participant U as Dashboard / schedule
  participant H as Hub (API, dispatcher)
  participant Q as Scanner queues (region)
  participant S as Scanner task (Fargate Spot)
  participant B as Hub S3
  participant R as Hub scan-reports + ingest
  U->>H: Start run (sites: all | new | ids[], locations[])
  H->>H: Write run + one job per site × location (DynamoDB)
  H->>Q: SendMessageBatch (FIFO, group = host)
  H->>S: ecs:RunTask (N tasks)
  S->>S: Location check (OneTrust geo + IP geo)
  S->>R: scanner.status ready (or egress-mismatch, then exit)
  loop Until both queues are empty for 60 s
    S->>Q: ReceiveMessage (jobs-now first, 1 message per free browser)
    S->>H: GET /scanner/v1/runs/{runId} (cached 30 s): still running?
    S->>R: job.update (quick check, crawl, S0…S3)
    S->>Q: ChangeMessageVisibility every 2 min while scanning
    S->>B: PutObject scan JSON + screenshots
    S->>R: job.result (S3 key, checksum, summary)
    S->>Q: DeleteMessage
  end
  S->>R: scanner.status stopped
  R->>H: Apply result: latest, findings, issues, health, run progress
```

Details that matter:

- **One message per receive, per browser.** FIFO queues can return several messages from the
  same group in one receive, which would put two scans on one host. Each free browser slot
  receives one message, so a host's group stays locked while its scan runs.
- **Report, then delete.** If a task dies between the two, the job is delivered again, and the
  hub ignores the duplicate report (§3.6).
- **Visibility timeout 15 minutes, extended every 2 minutes** while the scan runs, so a slow
  site isn't handed to a second task.
- **Location check** at start and every 50 jobs, as in M0. On a mismatch the task stops
  taking jobs, leaves its message on the queue, reports `egress-mismatch` and exits. The hub
  pauses that location's part of the run and raises an alarm. US traffic is never recorded as
  an EU result.
- **Spot interruption** (2-minute notice): stop receiving, make in-flight messages visible
  again (visibility 0), report `interrupted`, exit. Another task picks the jobs up.
- **Retries:** a job is delivered up to 3 times, then goes to the scanner region's dead-letter
  queue. On its last attempt the scanner reports `failed` itself. A small Lambda in each
  scanner region forwards anything that reaches the dead-letter queue without a report (a
  crash), so every job ends with a result.

### 3.6 How the hub checks and applies reports

- **Sender:** SQS records which IAM role sent each message. Ingest accepts a report only from
  the role registered for that scanner, for a job that was sent to that scanner.
- **File:** the S3 key must be under that job's `output.prefix`, and its SHA-256 must match.
- **Once only:** each job item in DynamoDB moves `queued → running → done` with conditional
  writes. A second `job.result` for a finished job is ignored. `job.update` messages can
  arrive late or out of order on a standard queue; updates for a finished job are dropped.
- **Run end:** each result increments the run's counters atomically. When every job has a
  result, the run is done, and the model batch (§6.6a of the design) is flushed.

### 3.7 Versions

- **Protocol:** `v` on every message. The hub and scanners support the current version and
  the one before it, so the hub and scanners can be upgraded one at a time.
- **Image:** each scanner reports its image version and the rule-set versions it supports.
  The dispatcher sends a job only to a scanner whose image supports the job's rule set. A
  scanner that gets a job it can't run reports `refused` and doesn't scan.
- **Scoring:** scanners score with the rule set named in the job. The hub can re-score later
  from stored observations (as `rescore` does today), so a rule change needs no rescan.

### 3.8 Starting a scan: sweeps, new sites, subsets and one site

| Start | Who | Sites in the run |
|---|---|---|
| Schedule (weekly, monthly, per-site tier) | EventBridge Scheduler → dispatcher | Sites due, not dead |
| **Scan now: all sites** | Admin in the dashboard | Every active site, not dead |
| **Scan now: new sites** | Admin | Sites with no result from that location yet |
| **Scan now: chosen sites** | Admin; also the API (`POST /api/runs` with `siteIds`) | The listed sites, dead ones included if listed |
| **Scan this site** | Admin, from the site page | One site, at the locations chosen (default: all) |

Each run names its locations. The dispatcher sends one job per site to each location's
scanner. Ad hoc runs (chosen sites, one site) use the `jobs-now` queue. A one-site scan
typically takes about 1–2 minutes to start a task (Fargate start plus image pull), then
about 5–6 minutes to scan.

### 3.9 Cancel and pause

- **Cancel:** the hub marks the run cancelled. Scanners check before each job (the cached
  `/scanner/v1/runs/{runId}` call) and report `cancelled` without scanning. Queued messages
  drain within a minute or two.
- **Pause** (location mismatch, or by hand): the dispatcher stops starting tasks for that
  location, and scanners stop taking that run's jobs. **Resume** starts tasks again; the jobs
  are still on the queue.

## 4. The scanners

### 4.1 What each scanner is

Each scanner is a `ScannerStack(region, scannerId, locations)` CDK stack. Every one is the
same definition:

| Part | Detail |
|---|---|
| Queues | `scan-jobs.fifo`, `scan-jobs-now.fifo`, and a dead-letter queue (maximum 3 receives), all encrypted (SSE-SQS) |
| Compute | ECS cluster, Fargate task definition (arm64, 2 vCPU / 4 GB, 3 browsers), capacity provider: Fargate Spot with on-demand fallback |
| Network | Public subnets with public IPs, no NAT; a security group with **no inbound rules**; an S3 gateway endpoint (free) |
| Image | ECR replica of the hub's repository (cross-region replication) |
| Logs | CloudWatch log group, 30 days |
| Dead letters | A small Lambda that reports dead-lettered jobs to the hub as `failed` |
| Task role | Receive, delete and change visibility on its own queues; send to the hub's `scan-reports`; put objects under its own prefix in the hub bucket; call `/scanner/v1/*`. **No database access, no secrets** |

The task gets its settings from environment variables set by the stack: scanner ID, queue
URLs, the hub's reports queue and API URL, the expected location and the number of browser
slots. Nothing else is configured on the scanner.

### 4.2 The three scanners

| Scanner | Region | Scans as | Expected location (checked) | Notes |
|---|---|---|---|---|
| `eu` | eu-central-1 (Frankfurt) | **EU** | Germany (any EU/EEA country accepted) | Matches the trial VPN exit |
| `us-ca` | us-west-1 (N. California) | **US-CA** | US, California | State-level geolocation of AWS addresses must be confirmed in the spike (§8, C1) |
| `us-east` | us-east-1 (N. Virginia), beside the hub | **US baseline** (a US visitor outside California) | US, not California | Replaces the laptop's Texas pass. Real Texas egress isn't possible from AWS; see decision D3 |

Adding a location (for example the UK or Canada) means one more `ScannerStack` and one more
jurisdiction entry. No code changes.

### 4.3 The scanner registry

The hub keeps one DynamoDB item per scanner: its ID, region, locations, queue URLs, cluster
and task definition, task role (for checking senders), the cap on tasks, whether it's
enabled, and its last status (location check, image version, when it last reported). The
dashboard's Scans page shows each scanner's state, and the dispatcher reads the registry to
route jobs. A new scanner stack registers itself when it's deployed.

### 4.4 Optional: the laptop as a scanner

The same worker can run outside AWS: on the Windows machine in Texas, signed in to AWS with
IAM Identity Center (or IAM Roles Anywhere) and registered as scanner `us-tx-laptop`. That
gives real Texas egress for the Texas law check, and a way to scan from a VPN location AWS
doesn't have. It only needs outbound access, like the cloud scanners.

## 5. What stays in the hub

- **Site list, health, schedules:** in DynamoDB. Offline and dead are worked out at ingest
  from each `job.result`, exactly as `scanner/health.ts` does today. The dispatcher leaves
  dead sites out unless they're listed by hand.
- **Crawl lists:** stored per site and location from each result, and sent with the next
  job, so a scanner never needs its own cache.
- **Results:** the full `SiteScan` JSON in S3 (`scans/<run>/<location>/<site>/<job>-<attempt>.json`),
  summaries in DynamoDB, history through Athena (design §3.3).
- **Evidence:** screenshots in the same bucket. If EU evidence must stay in the EU (open
  question Q6 in the design), the EU scanner writes to an EU bucket instead. Its job's
  `output.bucket` says so, and the API presigns from whichever bucket holds the file.

## 6. Security

- No inbound network access to any scanner. All traffic is outbound TLS.
- No long-lived keys. Scanners use their ECS task role, the hub's Lambdas their execution
  roles.
- Resource policies: only the dispatcher may send to scanner queues; only registered scanner
  roles may send to `scan-reports` or write under their own S3 prefix; `/scanner/v1/*`
  accepts only those roles.
- Queues and buckets encrypted, the bucket private (Block Public Access), TLS required.
- The scanner IP addresses come from AWS and change with each task. Only the country and
  region from the location check are stored.
- Everything already decided in the design stays in force: no CAPTCHA solving, the
  ignore-robots rule only for Trimble-owned sites, cookie values stored only as a shape and
  a hash, no HAR files.

## 7. Cost

The protocol adds almost nothing to the design's estimate (§3.6 there: about $2–3 idle,
$15–20 a month with weekly sweeps of 500 sites):

| Item | Weekly sweeps, 500 sites × 3 locations |
|---|---|
| SQS (jobs, reports, about 10 messages per job) | Under $0.05 |
| Data from scanner regions to the hub (about 2 MB per job from EU and California) | About $0.15 |
| ECR replicas (2 extra regions, about 1.5 GB each) | About $0.30 |
| Dead-letter Lambdas, IAM-only API calls | About $0 |

Fargate Spot remains the main cost, and it is billed only while scanning.

## 8. Plan

| Step | Scope | Done when |
|---|---|---|
| **C0 Protocol in code** | `scanner/protocol.ts` (message types and runtime checks); a `Transport` interface with an in-process version; split `pass.ts` into dispatcher, worker and ingest that talk only through messages. Local mode runs the same protocol, so the existing tests cover it | Unit and browser tests pass with the in-process transport; contract tests for every message type |
| **C1 Region spike** | Run the image once as a Fargate task in each scanner region; location check and the 21-site trial from each | California and Germany confirmed (or a fallback chosen, D3/D4); blocked rate compared with the VPN runs |
| **C2 Scanner worker** | SQS transport, `worker.ts` loop (receive, extend, report, delete), Spot handling, container image (arm64, Chromium), `ScannerStack` | A scanner in a dev account scans a test site from a hand-sent job and reports back |
| **C3 Hub** | `AwsStore` (DynamoDB + S3), dispatcher and ingest Lambdas, `/scanner/v1/*` routes, scanner registry, `HubStack` (API via the Lambda Web Adapter, CloudFront, scheduler, alarms), TID/Okta sign-in | "Scan this site" from the dev dashboard runs in all three scanners and shows results |
| **C4 Cutover** | Import the site list, run one full sweep in parallel with a laptop sweep, compare results | Results match apart from explained differences (location, blocked sites); the Privacy team signs off |
| **C5 Operations** | Alarms (location mismatch, dead letters, refused jobs, run overdue, budget), a runbook, dev → prod promotion | Production sweeps run on schedule with no manual steps |

A **test site** (the fixture pages from `tests/fixtures`, served from an S3 website in the
dev account) gives the cloud a safe target for smoke tests after each deployment.

## 9. Changes to the code

| Today | Next phase |
|---|---|
| `scanner/pass.ts` runs the queue, scanning and storing in one process | `dispatcher.ts` (builds jobs), `worker.ts` (scans jobs), `ingest.ts` (applies reports), joined by a `Transport` |
| `scanner/store.ts` (JSON files) | `Store` interface: `FileStore` (local) and `AwsStore` (DynamoDB + S3) |
| `scanner/health.ts` | Unchanged; runs in ingest |
| `scanner/scan.ts` and the checks | Unchanged; take their site and location settings from the job instead of config files |
| `server.ts` | Same routes in Lambda; "Scan now" calls the dispatcher; new `/scanner/v1/*` routes; a Scanners panel on the Scans page |
| `scanner/quickcheck.ts` | Runs inside the scanner, before the browser, as part of each job |

Local mode (`npm run dev`, `npm run scan`) keeps working, using the in-process transport.

## 10. Decisions needed

| # | Decision | Recommendation |
|---|---|---|
| D1 | One AWS account per environment, or a separate account for scanners | One account per environment (dev, prod), all regions in it |
| D2 | Which EU region | eu-central-1 (Frankfurt), to match the trial's German exit |
| D3 | The US East scanner scans as the **US baseline**, not Texas. Is that acceptable, or is real Texas egress needed (laptop scanner, §4.4)? | US baseline from us-east-1 now; the laptop scanner only if the Privacy team scores Texas (design Q1) |
| D4 | If AWS addresses in us-west-1 don't geolocate to California | Fall back to the OneTrust override for OneTrust sites and flag the others; consider an in-state egress proxy later |
| D5 | Must EU evidence stay in the EU (design Q6)? | Start with the hub bucket; the EU bucket option is designed in |
| D6 | CDK or Terraform (design Q6) | CDK in TypeScript, the app's language |
| D7 | Who may start ad hoc scans | Admin and Privacy roles; Viewers can't |

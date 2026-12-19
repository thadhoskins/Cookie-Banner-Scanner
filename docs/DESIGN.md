# Cookie Compliance Monitor — Design (Draft v0.20)

Status: **Draft for review.** Open questions are collected in §12; items marked
**[ASSUMPTION]** are defaults I picked so the design could move forward and
should be confirmed or overridden.

**Decisions so far (v0.20):**

**Phase 1** is the first release. Everything later is **Phase 2+** (§10).


| Topic | Decision |
|---|---|
| Scale | **500+ sites.** Scanners scale out horizontally; sweeps are scheduled in tiers (§5.6). |
| OneTrust | **About 10% of sites** use OneTrust. The engine must work without OneTrust: OneTrust verification is an extra layer, not the core (§5.3a). Whether a site *should* be on OneTrust is **not part of the assessment**. |
| Import | **Phase 1:** spreadsheet (XLSX) and CSV, deduplicated (§4.1, §4.3). **The OneTrust API import moves to Phase 2** (§4.2). |
| Trial (M0) | **21 sites, chosen by the product owner** across `trimble.com` and 7 other Trimble domains. **`trimble.com` and `www.trimble.com` are required**, and are scanned as **two separate sites**. For the trial, this list replaces the earlier trimble.com-only rule (§4.4). |
| Where it runs | **Locally for now,** on a machine **in Texas** with open internet access. **California and EU (Germany) scans run over VPN** (§3a), so all three locations are real egress. AWS comes later; its account/region setup is **unsure**. |
| Site list source | The current list **is the OneTrust website export**, imported as a spreadsheet in Phase 1 (§4.4). |
| Non-production and archived | **Scanned if live.** They're tagged, so dashboards can filter them (§4.4). |
| Unowned domains | Rows that turn out not to be Trimble's are **removed from the list**, not scanned (§4.4). |
| Rule set | **Phase 1** uses the initial check catalog (§6.2) as-is. **The Privacy team's review and policy alignment is Phase 2.** |
| Pages | **Short crawl** per site, staying **inside the target domain** (§5.1a). The sites themselves span many domains. |
| Geo | **Both methods.** Real regional servers are the main method, since the OneTrust location override only helps the 10% of sites on OneTrust (§5.2). |
| AI | **Gemini is removed.** A model assists where it helps, but results must be **repeatable and consistent**, so model outputs are stored once and reused, never regenerated per scan (§6.6). |
| Distributed scanners | **One hub, many scanners** (v0.17). The hub (dashboard, API, data) runs in us-east-1 with a US East scanner beside it; more scanners run in the EU (eu-central-1) and California (us-west-1). The hub sends each scan, with its exact sites, to the scanners; scanners keep no site list or state, store evidence in the hub's S3 and report back over SQS. Protocol and plan: [`SCANNERS.md`](SCANNERS.md). |
| Texas | **Dropped from planning** (v0.18). Texas appears in the local trial only because the trial machine is in Texas. No Texas jurisdiction, scanner or override is planned; the non-California US view is the **US baseline**, from us-east-1 in the cloud. |
| Model usage | **Batch everything** (v0.16). No model call is made while a scan runs or while someone waits. Requests are queued, deduplicated across sites, packed several items to a request, and sent as batch jobs at the end of a sweep, at about half the price, with prompt caching on top (§6.6a). |
| Model vendor | ⚠ **UNRESOLVED (Q3).** No vendor is chosen. Every model feature is built behind a provider interface and **off by default**, and the tool must be fully usable without it (§6.6). |
| Site access | **Allowlisting is possible for some sites but unlikely for most.** The scanner loads sites the way a normal browser does. **No proxies for now:** a site that can't be scanned is flagged to admins as `SCAN_BLOCKED` (§5.5). |
| Crawl scope | **Strict:** same hostname only (§5.1a). |
| Model findings | **Count immediately.** A model-found banner problem flags the site by default. Only the **Privacy team can remove** it (§6.6). |
| Rules owner | **Privacy team** owns checks, severities and jurisdictions (§6.3). |
| Sign-in | **Okta** (v0.20; the company uses Okta), via standard OIDC with PKCE (§9). Setup: [`DEPLOYMENT.md`](DEPLOYMENT.md) §7.3. |
| Workflow (Phase 1) | **Dashboard only.** The Privacy team works from the dashboard and sends site owners what they need themselves, using exports (§8). There's **no owner workflow, no risk exceptions, and no notifications** in Phase 1. Owner routing comes in a later phase (§6.5a). |
| Issue decisions (Phase 1) | Issues are `open` until a rescan shows them fixed. **No accept-risk.** **Only the Privacy team can remove** a finding (false positive). |
| Owners | The current list has **owner names, not emails**, and some rows have none. Names are stored and filterable. Routing waits for a later phase. |
| Crawl size | **Configurable** globally and per site; **default 10 pages** (§5.1a). |
| Hosting | **AWS, serverless and cost-optimized** (§3): static dashboard on S3 + CloudFront, API on API Gateway + Lambda, EFS + S3 storage (v0.19; DynamoDB in the original design), and regional scanners on Fargate Spot that scale to zero. Deployment guide: [`DEPLOYMENT.md`](DEPLOYMENT.md). About **$10/month idle** and **$20–40/month with weekly sweeps** of 500 sites as built (v0.19; the NAT for the hub functions is most of the idle cost). |
| Retention | **Indefinite** for results and evidence (§9). |
| Dead sites | **Marked dead after repeated failed scans** (default 3 in a row), **not deleted**. Passes skip them. A reachability check that finds one working brings it back. People can mark a site dead by hand (§5.6a). |
| Offline sites | **Tagged offline after 3 failed scans or checks in a row** (unreachable; `OFFLINE_AFTER_FAILURES`), with no minimum span. Dead sites are offline too. Sites and Site list **hide offline sites by default**, with a Show filter for online, offline or all. Offline sites are still scanned; one success brings them back (§5.6a). |
| Scan frequency | **Set from per-site cost** (§5.7): about **$0.01 of compute per site per full scan**, so cost isn't the limit; traffic impact is. |

> ⚠ **Open blocker — model vendor (Q3).** Until a vendor is approved, the
> model-assist features in §6.6 stay designed but disabled. Nothing in
> milestones M0–M1, or the core of M2–M3, depends on them.

---

## 1. Goal

Turn the current single-URL scanner into a **portfolio compliance monitor** for
Trimble-owned websites:

1. Keep a managed **list of sites** (imported, then maintained in the tool).
2. **Scan each site per jurisdiction** (EU, California, others added via config)
   and per **consent scenario** (no action, reject, accept, GPC).
3. **Verify that observed behavior matches the OneTrust configuration** when
   OneTrust is the CMP.
4. Produce a **compliance report** per site and per jurisdiction, stored with
   history.
5. Expose a **sortable/filterable dashboard**, including an **issue-centric
   view** that shows problems spanning many sites (e.g. "`_fbp` set before
   consent on 37 sites").

Non-goal: the tool does not make legal determinations. It reports technical
facts against a rule set that Privacy/Legal owns (see §6.3).

---

## 2. What exists today, and the gaps that matter

The current app (`server.ts`, `src/App.tsx`) is an AI Studio–generated
Express + React app. Before building on it, these points shape the design:

| # | Current behavior | Why it blocks the goal |
|---|---|---|
| G1 | Scans with a plain `fetch()` of the HTML. No JavaScript runs. | Most tracking cookies (`_ga`, `_fbp`, `_gcl_au`, HubSpot, Hotjar…) are set by JS, and OneTrust itself is JS. The scanner can't see what a real visitor gets, and can't click "Reject All". |
| G2 | The "US / EU / CA" regions are **written by the LLM** from one US-origin fetch. No scan is done from or as the EU or California. | The per-jurisdiction results aren't observations. OneTrust picks its banner template by visitor geolocation, so we have to load the site *as* an EU or CA visitor. |
| G3 | The GDPR/CCPA/ePrivacy **scores come from Gemini**. | Results aren't repeatable or auditable. Two runs can disagree, and a privacy team can't defend an LLM-assigned "82". |
| G4 | With no API key it returns **simulated data** (and the UI defaults to hard-coded Trimble data). | A compliance tool must never show fabricated results. Remove this. |
| G5 | Stores JSON files per domain, capped at 15 runs. | No portfolio queries (issues across sites, trends, filters) and no durable history. |
| G6 | Only the homepage. | Cookies often appear on deeper pages: forms, video embeds, store/checkout, support portals. |

**Recommendation:** keep the stack (TypeScript, React/Vite/Tailwind, Express),
but **replace the scan engine and storage** and rebuild the UI around the
portfolio. Small pieces of the current code (Set-Cookie parsing, CMP signature
list, parts of the UI styling) can be kept.

---

## 3. Architecture (AWS, serverless, cost-optimized)

**Goal:** near-zero cost when idle, pay only while scanning, and no servers,
clusters or databases to run. Every part either scales to zero or is
billed per request.

> **v0.17:** the hub is in **us-east-1**, with a third scanner there for the US
> baseline. How the hub and scanners talk (job and report messages, queues,
> retries, cancel, versions, security) is in [`SCANNERS.md`](SCANNERS.md), which
> supersedes §3.4 below and "How a probe works" in §3b where they differ.
>
> **v0.19 (built):** the hub keeps its data as JSON files on **EFS**, mounted by the API,
> tasks and ingest functions, instead of DynamoDB (§3.3). That keeps one store
> implementation for local and cloud. The API runs as a zip Lambda through serverless-http.
> Sign-in is OIDC with PKCE, done by the API. [`SCANNERS.md`](SCANNERS.md) §11 lists every
> difference from this section, and [`DEPLOYMENT.md`](DEPLOYMENT.md) is the deployment and
> operations guide.

```
                      Trimble users (TID / Okta, OIDC + PKCE)
                                     │
 ┌───────────────────────── Hub region (us-east-1) ─────────────────────────┐
 │                                                                          │
 │  CloudFront ──▶ S3 (React SPA)                                           │
 │      │ /api/*                                                            │
 │      ▼                                                                   │
 │  API Gateway HTTP API (JWT authorizer) ──▶ Lambda: API (Express app)     │
 │                                              │        │                  │
 │                         DynamoDB (on-demand) ◀┘        └─▶ S3 evidence    │
 │                         sites, runs, latest results,      (presigned     │
 │                         issues, audit, config               URLs only)   │
 │                              ▲                                 │         │
 │                     Lambda: ingest ◀── SQS ◀── S3 event (scans/*.json)   │
 │                                                                          │
 │  EventBridge Scheduler ─▶ Lambda: dispatcher ──┬──▶ SQS jobs (EU region) │
 │  (and "Scan now" from the API)                 └──▶ SQS jobs (CA region) │
 │                                                  + ecs:RunTask workers   │
 │  Athena (+ Glue table) over S3 scan JSON: history, trends, ad-hoc        │
 └────────────────────────────────────────────────────────────────┬─┬───────┘
                                                                  │ │
 ┌──── eu-central-1 (Frankfurt) ──────┐  ┌── us-west-1 (N. California) ──┐
 │ SQS scan-jobs-eu                   │  │ SQS scan-jobs-ca               │
 │ ECS Fargate Spot (arm64) workers   │  │ ECS Fargate Spot (arm64)       │
 │ public IP, no NAT; drain + exit    │  │ same image, same behaviour     │
 │ → screenshots + SiteScan JSON to   │  │ → hub S3                       │
 │   hub S3 (never the database)      │  │                                │
 └────────────────────────────────────┘  └────────────────────────────────┘
```

### 3.1 Components and why each was chosen

| Part | Service | Why (cost) |
|---|---|---|
| Dashboard (SPA) | **S3 + CloudFront** | Static files; the CloudFront free tier covers this traffic. ≈ $0 |
| API | **API Gateway HTTP API + Lambda**. The existing Express app runs unchanged under the AWS Lambda Web Adapter | Billed per request ($1 per million plus Lambda time). No load balancer: saves the ~$16–20/month fixed cost of an ALB |
| Sign-in | **HTTP API JWT authorizer** against TID or Okta; the SPA signs in with OIDC Authorization Code + PKCE | No client secret, no auth servers. Free |
| Operational data | **DynamoDB, on-demand** (one table, §3.3) | Pennies at this size, no idle cost, no VPC. Postgres would cost $13–45+/month even when idle (RDS) or need VPC plumbing (Aurora) |
| Evidence and full results | **S3**: one JSON per site × jurisdiction scan, plus screenshots. Lifecycle to Glacier Instant Retrieval after 90 days; kept indefinitely | ~$0.023/GB-month, then ~$0.004. Still viewable instantly |
| History and ad-hoc analysis | **Athena** over the S3 scan JSON (Glue table with partition projection, so no crawler) | $5 per TB scanned. A query over years of scans costs cents |
| Scheduling | **EventBridge Scheduler** → dispatcher Lambda | Free tier |
| Job hand-off | **SQS**, one queue per scan region, plus a results queue in the hub | Cents |
| Scanning | **ECS Fargate Spot, arm64 (Graviton)**, launched per sweep with `RunTask`. Workers drain their queue and exit | Scales to zero. Spot is up to ~70% cheaper than on-demand and Graviton about 20% cheaper; jobs are idempotent, so a Spot interruption just retries the job (§3.2) |
| Container image | **ECR** in the hub, with cross-region replication to scan regions | ~$0.10/GB-month per region |
| Secrets | **None needed in Phase 1** (PKCE, no DB password). Phase 2's OneTrust API key goes in SSM Parameter Store (free) or Secrets Manager ($0.40/month) | ≈ $0 |
| Infra as code | **AWS CDK (TypeScript)**, same language as the app: `HubStack` + `ScanRegionStack(region, jurisdiction)` | — |
| Monitoring | CloudWatch Logs (30-day retention), metrics and alarms; AWS Budgets alert | A few dollars |

**No VPC NAT gateway anywhere.** Workers run in public subnets with public
IPs; that is the main cost trap avoided (~$33/month per region, plus $0.045/GB).
Lambdas run outside a VPC.

### 3.2 Why Fargate Spot and not Lambda for the scanner

Both are serverless and scale to zero. Lambda would also work, but for this
workload Fargate is both cheaper and closer to the M0 code:

| | Lambda (container image, 3 GB) | Fargate Spot (arm64, 2 vCPU / 4 GB, 3 browsers) |
|---|---|---|
| Time limit | **15 minutes per invocation.** A 10-page × 4-scenario job (~5–6 min typical, longer on slow sites) must be split per scenario, with state passed between steps through S3 and Step Functions | None. The M0 pass runner runs as is |
| Packing | One browser per invocation, and memory is billed even while waiting on the network | ~3 browsers share a task |
| Egress IP | Can change on every invocation, so the location check must run on every invocation | Stable for the task's life; the M0 location check (start, then every 50 jobs) still applies |
| Compute per site × jurisdiction | **≈ $0.009–0.013** | **≈ $0.001–0.002** (on-demand ≈ $0.004) |
| Weekly sweep, 500 sites × 3 jurisdictions | ≈ $60–85/month | **≈ $8/month** |

The scanner image keeps a thin entry point for each. If volumes ever stay
tiny (e.g. monthly scans of a few dozen sites), the Lambda entry point could
replace Fargate without changing the engine.

**Spot handling.** On the 2-minute Spot interruption notice, a worker stops
taking jobs and lets its in-flight message become visible again, and another
worker picks it up. The ECS capacity provider strategy falls back to
on-demand Fargate if Spot capacity is short.

### 3.3 Data in DynamoDB (single table) and S3

*Superseded in v0.19: the built hub keeps this data as JSON files on EFS (SCANNERS.md §5 and
§11). This section is kept as the design to return to if the site count grows by an order of
magnitude.*

S3 holds the full record of every scan, using the same layout as M0's
`data/` folder. DynamoDB holds only what the dashboard queries:

| Item | Key (PK / SK) | Holds |
|---|---|---|
| Site | `SITE#<id>` / `META` | Import fields, tags, pairing, schedule tier |
| Latest result | `SITE#<id>` / `LATEST#<jurisdiction>` | Status, severity counts, CMP, run id, S3 key of the full scan |
| Finding (current) | `SITE#<id>` / `FINDING#<jurisdiction>#<check>#<subject>` | Severity, state (open, fixed, removed), first and last seen |
| Issue roll-up | `CHECK#<check>` / `SITE#<id>#<jurisdiction>#<subject>` | Same, written at ingest, so the portfolio Issues view is a single query |
| Cookie index | `COOKIE#<name>` / `SITE#<id>#<jurisdiction>` | KB category, OneTrust category (portfolio cookie inventory, §8) |
| Run | `RUN#<id>` / `META`, `JOB#<site>#<jurisdiction>` | Sweep progress, per-job state |
| Audit | `SITE#<id>` / `EVENT#<time>` | Removals by Privacy, rescans, imports |
| Config | `CONFIG` / `RULESET#<version>`, `JURISDICTION#<id>` | Rule sets and jurisdictions (versioned) |

At 500–2,000 sites the "latest" set is a few thousand items, so the API can
load it and filter and sort in memory, as the M0 dashboard already does.
Trend and history questions go to Athena. The relational model in §7 is the
logical model; this table is how it is stored. If ad-hoc SQL becomes
important, **Aurora Serverless v2 with scale-to-zero and the RDS Data API**
is the fallback (no VPC needed for Lambdas). It costs more when in use and
takes about 15 seconds to resume after a pause.

### 3.4 Flow of one sweep

*Superseded in detail by [`SCANNERS.md`](SCANNERS.md) §3 (v0.17): ingest is driven by the
scanner's `job.result` report on the hub's `scan-reports` queue rather than by the S3 event,
jobs carry the site's settings so scanners read nothing else, and ad hoc scans use a
separate priority queue.*

1. The scheduler (or "Scan now" in the dashboard) calls the **dispatcher**.
   It reads the due sites and writes one job per site × jurisdiction to that
   region's queue. Path-scoped sites that share a host go in one job group,
   to keep the per-host limit of 1. It records the run in DynamoDB, then
   starts `ceil(jobs / 30)` worker tasks per region, up to a configured cap
   (default 10 tasks, about 30 browsers).
2. Each **worker** runs the location check (§3b). It then takes jobs, runs
   the M0 scan engine, and writes screenshots and the `SiteScan` JSON to the
   hub bucket under `scans/<run>/<jurisdiction>/<site>.json`. When the
   queue is empty, it exits.
3. Each new scan JSON triggers **ingest** (S3 event → SQS → Lambda). Ingest
   updates the latest result, opens or closes findings (an issue absent
   from a clean rescan becomes `fixed`; Privacy-removed findings stay
   removed for the same fingerprint), the issue roll-up, the cookie index,
   and run progress.
4. Failed jobs retry twice, then go to a dead-letter queue, which the
   dashboard shows as `SCAN_ERROR`.

### 3.5 Security

- Workers may only **put** objects under their own jurisdiction's prefix in
  the hub bucket, and read their own queue. They have no database access and
  no secrets.
- The evidence bucket is private (Block Public Access, TLS only, SSE-S3,
  versioning on; Object Lock optional for audit). The API returns
  short-lived presigned URLs for screenshots.
- Roles (§9) come from the IdP's group claims in the JWT. The API checks
  them per route; only Privacy can remove findings.
- **Data residency:** EU evidence (screenshots of public pages, cookie names
  with hashed values) is stored in the hub region. If Trimble policy needs
  EU evidence kept in the EU, add an EU evidence bucket. The API presigns
  from whichever bucket holds the scan, at no extra cost.

### 3.6 Monthly cost estimate

Approximate AWS list prices (us-east-1 / us-west-2 class regions). Per-job
time, memory and evidence size are **estimates until the cloud spike
measures them** (§3b). Check final numbers in the AWS Pricing Calculator.
Assumptions: 500 sites, 3 locations (EU, US-CA, US baseline), about
5.5 browser-minutes and 2 MB of evidence per site × jurisdiction.

| | Idle month | Monthly sweep (1,500 jobs) | Weekly sweep (~6,500 jobs) |
|---|---|---|---|
| Scan compute (Fargate Spot arm64) | $0 | ≈ $2 | ≈ $8 |
| Worker public IPv4 ($0.005/h while running) | $0 | ≈ $0.25 | ≈ $1 |
| S3 evidence (adds 3 / 13 GB/month; year-1 average) | — | ≈ $0.50 | ≈ $1.50 |
| DynamoDB on-demand | ≈ $0.25 | ≈ $0.50 | ≈ $1 |
| Lambda (API, dispatcher, ingest), API Gateway, SQS, Scheduler | ≈ $0 (free tier) | ≈ $0 | ≈ $1 |
| CloudFront + S3 site | ≈ $0 | ≈ $0 | ≈ $0 |
| CloudWatch Logs (30 days) + alarms | ≈ $1 | ≈ $1–2 | ≈ $2–3 |
| ECR (image in 3 regions) | ≈ $0.50 | ≈ $0.50 | ≈ $0.50 |
| Route 53 zone (if not using Trimble DNS) | $0.50 | $0.50 | $0.50 |
| **Total** | **≈ $2–3** | **≈ $5–7** | **≈ $15–20** |

Compared with the earlier always-on design (ALB + RDS + Fargate web tasks,
about $150–300/month fixed), the fixed cost drops to a few dollars. Scan
volume becomes the only real driver. A daily tier for 50 chosen sites adds
about $5/month.

**Optional extras and what they cost:**
- **Fixed egress IP** for sites that will allowlist the scanner: a NAT
  gateway in that region (~$33/month + $0.045/GB). The cheaper option is a
  small NAT instance (t4g.nano + Elastic IP, ~$4–5/month), at the cost of
  some upkeep. Build it only when a site team asks, and route only those
  jobs through it.
- **AWS WAF** in front of CloudFront (~$5+/month) only if the security team
  requires it; sign-in already protects the API.
- **Lambda Insights, X-Ray, KMS customer keys**: off by default (each adds
  cost).

### 3.7 Code changes from M0 (small)

The M0 code was built with these seams in mind:

| M0 part | Cloud version |
|---|---|
| `scanner/store.ts` (JSON files) | `Store` interface: `FileStore` (local, unchanged) and `AwsStore` (S3 + DynamoDB) |
| `scanner/pass.ts` (in-process queue) | `worker.ts`: pull from SQS, same egress check and per-host rule, drain and exit, Spot-aware |
| `server.ts` | Same Express routes, run in Lambda via the Lambda Web Adapter; evidence through presigned URLs; role checks from JWT claims |
| — | New: `dispatcher` and `ingest` Lambdas, CDK app |
| Browser flags | Add `--disable-dev-shm-usage` in containers; use the Chromium channel (Google Chrome isn't available for Linux arm64) |

Local mode (`npm run scan`, `npm run dev`) keeps working unchanged for
development and for one-off scans over VPN.

---

## 3a. Phase 1 local mode

Phase 1 runs **locally**. The AWS architecture above is the target; the code
is written so the same parts run on one machine:

| AWS part | Local equivalent |
|---|---|
| CloudFront + S3 SPA, API Gateway + Lambda API | `npm run dev` (Express + Vite) |
| DynamoDB + S3 scan JSON | JSON files under `./data/` (same key layout as S3) |
| S3 evidence | Local folder (`./data/evidence/`), same key layout as S3 |
| SQS + Fargate Spot workers | In-process job queue, with a configurable number of Chrome contexts (default 3) |
| EventBridge schedule | "Start pass" in the dashboard or `npm run scan` |
| Parameter Store / Secrets Manager | `.env` file (git-ignored) |
| JWT authorizer (TID / Okta) | No sign-in locally (single user, bound to 127.0.0.1) |

Storage and the job runner sit behind small seams (§3.7), so moving to AWS
adds cloud implementations rather than rewriting the engine.

**Network requirement.** The scanner needs **unrestricted outbound
internet**: the sites *and* every third party they load (tag managers,
analytics, ad pixels, `cdn.cookielaw.org`). On a network that blocks
third-party hosts, trackers never load, and **sites would falsely look
compliant**. So scans run on a normal internet connection (a laptop or
desktop), not in a locked-down sandbox. The development cloud session can't
reach Trimble sites, so code is built there and **run on your machine**.

**Geography when running locally.** The machine is in the **US**, and a
**VPN with an EU exit** is available. Scans are therefore run **as sweeps
per location**:

| Pass | Network | Produces |
|---|---|---|
| **1. Texas pass** | Normal connection (Texas) | **US baseline**, real egress, every site |
| **2. California pass** | VPN, **California exit** | **US-CA**, real egress, every site |
| **3. EU pass** | VPN, **EU exit (expected: Germany)** | **EU**, real egress, every site |

All three jurisdictions are real egress for every site, OneTrust or not. The
OneTrust override still runs as a cross-check for OneTrust sites
(`GEO_METHOD_DISAGREE`). The UI walks through the passes in order, and the
**egress check** (below) confirms each VPN location before a pass starts.
For the 21-site trial, each pass takes about 40 minutes, so about 2 hours in
all.

**The first pass is "Texas" only because the trial machine is there.** Texas
is not a planned jurisdiction (v0.18). The pass is kept as a **"US baseline"**:
what a **non-California US visitor** gets. Many sites (and OneTrust geolocation
rules) give California a stricter experience than the rest of the US, so
comparing the baseline with the California pass shows whether the
California-specific behavior actually takes effect. The baseline gives no
compliance status, and it isn't counted in portfolio rollups. In the cloud it
comes from the us-east-1 scanner ([`SCANNERS.md`](SCANNERS.md)), and the local
`US-TX` labels go away.

- **OneTrust override as a cross-check:** for OneTrust sites, each sweep also
  runs the override for the other jurisdiction, so OneTrust sites get both
  results from either sweep. The two methods are compared
  (`GEO_METHOD_DISAGREE`).
- **Egress check before every sweep (and every ~50 jobs):** the scanner
  asks a geolocation lookup where its public IP appears to be, using the
  same OneTrust geolocation service the banners use, plus one independent
  IP-geo service. It records the result on every scan. If the location
  doesn't match the sweep's jurisdiction (the VPN dropped, or the exit is
  in the wrong country), the sweep **pauses and says why**, so US traffic is
  never recorded as an EU result.
- **Which EU country:** the VPN's EU exit is expected to be **Germany**.
  The egress check confirms it before the EU pass and records the country on
  every result. Any EU/EEA country is accepted. If it's not Germany, the
  scan proceeds and the dashboard shows the actual country.
- **California exit:** the egress check must report **US / California**
  before the California pass. An exit that geolocates to another state
  pauses the pass.
- **VPN exits are datacenter IPs too:** some sites may challenge or block
  them (§5.5). Blocks are recorded as `SCAN_BLOCKED` for that jurisdiction
  only.
- Each result records how its jurisdiction was produced (`egress`,
  `override` or `vpn`), so local results are never confused with real
  regional ones later.

**Throughput:** one machine with 3 Chrome contexts takes about 5–6 minutes
per site per jurisdiction (§5.6). A 10-site spike runs in under an hour, and
~60 sites in about 3–4 hours per jurisdiction.

---

## 3b. Scanning from a region (cloud)

**Approach: one hub, many regional probes.** The dashboard, API, database,
evidence bucket and scheduler live in **one primary region**. Scan workers
("probes") run in **each region a jurisdiction needs**. Every probe runs the same
container image: the M0 scan engine (`scanner/`) with a different entry point,
running as **Fargate Spot tasks** (§3.2).

```
  Primary region (hub)                       Probe regions (spokes)
  ┌──────────────────────────────┐           ┌─────────────────────────────┐
  │ Dashboard + API (serverless) │           │ eu-central-1  probe (EU)    │
  │ DynamoDB, S3 evidence        │  SQS jobs │ us-west-1     probe (US-CA) │
  │ Dispatcher ──────────────────┼──────────▶│ …one per jurisdiction       │
  │ Ingest ◀─────────────────────┼───────────│ results → SQS, files → S3   │
  └──────────────────────────────┘  results  └─────────────────────────────┘
```

**How a probe works** (the full protocol is in [`SCANNERS.md`](SCANNERS.md))

1. The dispatcher puts one job per *site × jurisdiction* on that jurisdiction's
   queue in the probe's region (e.g. `scan-jobs-eu` in `eu-central-1`).
2. Probes **pull** jobs, so they need no inbound access, and only probes in the
   right region ever see that jurisdiction's jobs.
3. On start, and every 50 jobs, a probe runs the **same egress check as M0**
   (§3a): OneTrust's geolocation answer plus a second IP-geolocation service. If
   its location doesn't match the jurisdiction, it **stops taking jobs and raises
   an alarm**. Jobs stay on the queue. This guard catches a wrong region, a
   provider whose IP-geolocation data has moved, and misconfiguration.
4. Results: the probe writes evidence (screenshots, the full scan JSON)
   straight to the hub's S3 bucket. The S3 event drives ingest (§3.4).
   Probes never connect to the database.
5. Probes scale to zero between sweeps. The dispatcher starts them with
   `RunTask`; they exit when their queue is empty.

**Where each jurisdiction's traffic comes from (config, not code).** Each
jurisdiction names a *probe location* and the location the egress check expects:

| Jurisdiction | Probe location | Expected egress | Notes |
|---|---|---|---|
| EU | AWS `eu-central-1` (Frankfurt) | DE (any EU/EEA country passes) | Matches the M0 VPN exit. Other EU regions: Ireland, Paris, Stockholm, Milan, Spain |
| US-CA | AWS `us-west-1` (N. California) | US-CA | State-level geolocation of AWS IPs **must be verified** (step 1 below) |
| US baseline (v0.17) | AWS `us-east-1` (N. Virginia), beside the hub | US, not California | A real US visitor outside California, compared with US-CA; no compliance status |
| Future: UK, Switzerland, Canada/Quebec, Brazil, … | `eu-west-2`, `eu-central-2`, `ca-central-1`, `sa-east-1`, … | per jurisdiction | Adding one = a jurisdiction entry + a probe stack in that region |

**Why real regional egress and not just the override.** The OneTrust override
(§5.2) only changes what OneTrust *thinks*. Sites also geo-target with their CDN,
tag manager and server-side logic, which only a real in-region IP exercises.
The override stays as a cheap cross-check on OneTrust sites
(`GEO_METHOD_DISAGREE`). It is also the fallback for a jurisdiction with no
usable region.

**Known risks and fallbacks**

- **Datacenter IPs are blocked more often** than home or VPN IPs by bot
  protection. Fallback ladder: (1) site teams allowlist the probe's **fixed
  Elastic IP** (NAT gateway, for those jobs only); (2) a residential or ISP
  egress proxy in-region for blocked sites (Phase 2; cost and policy decision);
  (3) otherwise flag `SCAN_BLOCKED`.
- **Geolocation accuracy below country level** (e.g. California) varies by
  provider. The egress check makes this measurable, and it fails safe.
- **Consistency across regions**: same image, browser version and rule-set
  version everywhere; each result records the probe region, egress and image
  version.

**Rollout**

1. **Spike (½ day):** run the M0 container as a one-off Fargate task in
   `us-west-1` and `eu-central-1` and run `npm run egress`. This confirms
   whether OneTrust and ipinfo place those IPs in California and Germany.
   Repeat the 21-site trial from each region to compare the blocked rate with
   the VPN runs.
2. **Cloud milestone:** add `AwsStore` (S3 + DynamoDB), the SQS worker, the
   dispatcher and ingest Lambdas, and the CDK stacks (§3.7). The pass runner
   already pauses on an egress mismatch; in the cloud that becomes "stop
   pulling, release the job, alarm".
3. Add a `ScanRegionStack` per region. One stack definition is parameterised
   by region and jurisdiction.

---

## 4. Site inventory

### 4.1 Import

Sites come from these sources, all through the same preview → confirm →
upsert flow (the OneTrust API is **Phase 2**):

| Source | How | Typical content |
|---|---|---|
| **Spreadsheet (XLSX)** | Upload in the UI. First sheet or a chosen sheet; columns mapped by header, with a mapping step for non-standard headers. | The master site list from web/marketing teams. |
| **CSV** | Upload in the UI, or `POST /api/imports` for scripted loads. | Exports from other systems. |
| **OneTrust API** *(Phase 2)* | A scheduled sync (e.g. daily) plus a "Sync now" button (§4.2). | OneTrust domains, domain-script IDs, cookie categories. |

Proposed columns for spreadsheet/CSV:

| Column | Required | Notes |
|---|---|---|
| `url` | ✔ | Canonical start URL: a **host, or host + path prefix** (e.g. `example.com/products/`). Normalized; duplicates rejected. (The current export calls it `Domain`.) |
| `name` | | Display name; defaults to hostname. |
| `business_unit` | | For filtering/rollups. (The current export calls it `Organization`.) |
| `owner_names` | | Display names, `,`-separated. (The current export calls it `Owners`.) |
| `environment` | | `production` / `non-production`. Auto-suggested from the hostname (`dev`, `stage`, `stg`, `uat`, `preprod`, `sandbox`, hosting-platform preview domains); an admin confirms. Used for **filtering only**; non-production hosts are scanned like any other if they're live. |
| `owner_email` | | Optional; not in the current spreadsheet. Stored for a later phase's owner routing (§6.5a), and shown and filterable in the dashboard when present. |
| `jurisdictions` | | e.g. `EU;US-CA`. Defaults to the global default set. |
| `cmp_expected` | | `onetrust`, `none`, `other`. Lets us flag "expected OneTrust, found none". |
| `onetrust_domain_id` | | The `data-domain-script` GUID. Auto-discovered if blank. |
| `seed_paths` | | Pages that must always be included in the crawl, e.g. `/contact;/store`. |
| `max_pages` | | Crawl page cap; defaults to the global setting (§5.1a). |
| `tags` | | Free-form. |
| `active` | | Paused sites keep history but aren't scanned. |

Import shows a **preview with diff** (new / changed / removed) before
committing. The import is an upsert keyed on normalized URL. **Column
mapping** is remembered per header set, so re-importing the same export
needs no setup.

### 4.2 OneTrust sites

About 10% of sites are in OneTrust. **The OneTrust API import is Phase 2.**
In Phase 1, OneTrust verification uses the configuration each OneTrust site
publishes on its own pages (§5.3b), so no credentials are needed. Phase 2
design:

- **Credentials** (OAuth client ID/secret) are kept in the secret manager,
  never in an import file or the repo.
- **Sync pulls:** the list of OneTrust domains, each domain's domain-script
  ID, the cookies OneTrust has categorized for it, and its geolocation rules
  and templates. Exact endpoints and fields are to be confirmed in the M0
  spike.
- **Field precedence:** OneTrust is authoritative for OneTrust fields
  (domain-script ID, categories, rules). The spreadsheet/CSV is authoritative
  for business fields (BU, owner, tags). Both are configurable.
- **Fallback:** if the API is unavailable, the scanner still reads each
  OneTrust site's published configuration from the page itself (§5.3b), so
  scans never block on the sync.
- **Mapping:** a OneTrust "domain" is sometimes a bare domain that covers
  several hosts, so it can map to more than one site. Mapping uses host
  match, plus the domain-script ID the scanner actually sees on each page.
  Sites whose observed domain-script ID doesn't match the imported one are
  flagged (`OT_DOMAIN_ID_MISMATCH`).

### 4.3 Deduplication

There will be several imports (the main site list, the OneTrust export, later
re-uploads), and they will overlap. Sites are deduplicated in three passes:

1. **Normalization at import:** lowercase host, strip the default port,
   trailing slash, `index.html` and tracking query params. `http` and
   `https` count as the same site.
2. **`www.` pairing:** `www.example.com` and `example.com` are linked as a
   **pair**. If only one is listed, the other becomes an alias. **If both
   are listed, both stay separate sites.** For example, `trimble.com` and
   `www.trimble.com` are both required. The apex usually redirects to `www`,
   and scanning it separately catches cookies set during that redirect hop.
   The current list has several such pairs whose `Organization` values
   differ, and those are shown as a conflict for review.
3. **Redirect resolution:** before a site is first scanned, a lightweight
   check follows redirects. Entries that land on the same final origin are
   **proposed** for merging, with the other URLs kept as **aliases**. Two
   entries that were **both explicitly listed** are never merged
   automatically. They're linked as "redirects to", and both are scanned.
3a. **Path-scoped sites:** an entry with a path (`example.com/store/`) is
   its own site, limited to that path prefix. When a host has both a root
   entry and path entries, the root entry's crawl **skips the paths that
   belong to the other entries**. So each page belongs to exactly one site.

4. **OneTrust matching:** a OneTrust domain is matched to existing sites
   by host, and later confirmed by the domain-script ID seen during a scan.

Merges are **proposed, not silent**. The import preview shows "these 3 rows
look like 1 site" and an admin confirms. Each field records its **source**
(which import set it), so a later import from one source doesn't overwrite
data from another. Conflicts, e.g. two different BU values, are flagged for
review.

**Shared configurations:** several distinct sites may use one OneTrust
domain-script, or one Google Tag Manager container. They stay separate sites,
but the shared ID is stored so the Issues view can group by it (§6.5).

### 4.4 The current site list and the first scans

The detailed analysis of the current export (hostnames, organizations,
owners) is kept **outside this repository**, because it lists internal
environments and staff names. The design rules it led to:

- **Path-scoped entries** and **hosts with both root and path entries**
  exist in the list, so the import supports them (§4.3 3a).
- **`www`/apex pairs** are both listed, sometimes under different
  organizations, so both are kept separate and linked (§4.3 2).
- **Non-production hosts** are present (dev, stage, UAT, preprod and
  hosting-platform sandboxes). They are **scanned if live** (decided).
  `environment = non-production` is suggested at import so the dashboard
  can show or hide them. Every dashboard has a production / non-production
  / all toggle, and the default is **all**.
- **Shared hosting-platform domains** (e.g. `netlify.app`,
  `azurewebsites.net`, Salesforce `my.site.com`) appear, where the
  registrable domain belongs to the platform. Strict same-host crawl scope
  is essential for these.
- **Archived organizations** appear. Those rows are flagged at import and
  **scanned** like any other (decided).
- **Liveness check (all sites):** before each sweep, each site gets a quick
  check: DNS resolves, the server responds, and the landing page isn't an
  error page, a parked-domain page or a hosting-platform "site not found"
  page. Sites that fail show as **"Not live"** with the reason. They aren't
  scanned or counted in compliance status, and they're rechecked every
  sweep. A sign-in wall (401, or a redirect to a login page) counts as live:
  the public pages up to the login are scanned.
- **Site-ownership guard:** a site is scanned with the "ignore anti-robot
  signals" policy (§5.5) only if it's marked **Trimble-owned**. Everything
  is marked owned by default, except rows an admin holds for review. That
  keeps a typo or a stale row from pointing the scanner at a site Trimble
  doesn't own. **A row confirmed as not Trimble's is removed from the list**
  (decided). One row in the current export was removed this way, and the
  removal is recorded so re-importing the export doesn't bring it back.
- **The export is OneTrust's website list.** Being in OneTrust doesn't mean
  a site runs the OneTrust banner; the scan reports which ones actually do.
  The importer recognizes this export format (`Domain`, `Organization`,
  `Owners`), so a fresh export can be re-imported directly. In Phase 2 the
  OneTrust API replaces the manual export (§4.2). Sites not in OneTrust come
  from other spreadsheets or CSVs.

**Trial (M0): 21 sites.** The product owner chose 19 sites: 11 on
`trimble.com`, and 8 on 7 other Trimble domains, including EU-based sites
that are useful for the EU pass. **`trimble.com` and `www.trimble.com` are
added as required.** For the trial, this list replaces the earlier
trimble.com-only rule. It includes **two `www`/apex pairs**, which test the
pairing rule (§4.3). The list is kept in the private analysis, and it's
loaded into the scanner from a **git-ignored local file**
(`data/sites/trial.csv`), not committed. The estimate is about 40 minutes
per pass with 3 browsers, so roughly 1.5 hours for the US and EU passes.

**After the trial:** the first full scan is every **live** host on
`trimble.com` (67 rows in the current export, including non-production and
archived-org hosts), plus whatever the trial adds.
**`trimble.com` and `www.trimble.com` are required**, and are scanned as two
separate sites in every scan set.

---

## 5. Scan engine

### 5.1 One job = one site × one jurisdiction

For each job the worker runs a set of **scenarios**. Each scenario uses a
**fresh, isolated browser context** (no shared cookies):

| Scenario | What it does | What it proves |
|---|---|---|
| `S0 no-consent` | Load the landing page, wait for network idle + settle time, then browse the crawl pages **without touching the banner**. | What's set **before consent**, including on deep pages a visitor might land on from search. |
| `S1 reject` | Load, click "Reject All" (or open preferences → reject all → save), reload, then browse the crawl pages. | Non-essential cookies/trackers are **blocked after opt-out** on every page, and the choice persists. |
| `S2 accept` | Load, click "Accept All", reload, then browse the crawl pages. | Baseline inventory. Catches cookies OneTrust (or the KB) doesn't know about. |
| `S3 gpc` | Browse the crawl pages with `Sec-GPC: 1` header and `navigator.globalPrivacyControl = true`. | California (and other US states) require honoring opt-out preference signals. |

Which scenarios run is set **per jurisdiction** (e.g. EU: S0/S1/S2;
US-CA: S0/S1/S2/S3). Every observation records **which page** it came from.

### 5.1a Short crawl

Page discovery runs **separately from the scenarios**. The page list is
built once, then reused by every scenario and jurisdiction, so all of them
test the same pages.

- **Scope — stay in the target domain (decided: exact host).** Only links
  on the site's own hostname (plus its `www.` twin and its aliases from
  §4.3) are followed. For `geospatial.trimble.com`, links to
  `www.trimble.com` are *not* followed, because that is likely another site
  on the list. A per-site setting can widen scope to the whole registrable
  domain (`*.example.com`). **Third-party cookies and requests are still
  recorded on every page.** The scope limit applies only to which pages are
  visited, not to what is observed. (See Q2.)
- **Size:** at most **10 pages per site** by default (decided; configurable globally
  and per site). The landing page plus up to 9 more, link depth ≤ 2.
- **Choosing pages:** `seed_paths` first. Then pages most likely to carry
  extra tags: forms (contact, demo request, quote), store/checkout entry,
  login/portal landing, pages with video or map embeds, careers. Then
  breadth-first, skipping near-duplicates (`/blog/post-1` and `/blog/post-2`
  count as one template). Sources are the sitemap (`sitemap.xml`, read even
  though `robots.txt` is ignored) and the landing page's links.
- **Excluded:** logout/delete/unsubscribe-style links, file downloads,
  `mailto:`/`tel:`, and anything that submits a form. The crawl only reads
  pages and never submits or changes anything.
- **Language variants:** if the site has locale paths (`/de/`, `/fr/`), the
  EU scan prefers an EU-locale variant of the landing page where one exists.
- **Stability:** the page list is refreshed weekly, not per scan, so that
  scan-to-scan diffs reflect site changes, not crawl randomness. The list
  used is stored with each scan.

Per scenario, capture:

- **Cookies**: name, domain, path, expiry, `Secure`/`HttpOnly`/`SameSite`,
  first- vs. third-party, the setter (response header vs. `document.cookie`,
  and which script when we can attribute it).
- **Network requests** to third parties (trackers can fire without cookies:
  pixels, `collect` beacons). Include Google Consent Mode parameters
  (`gcs`, `gcd`) where present.
- **localStorage / sessionStorage** keys.
- **CMP state**: OneTrust `OptanonConsent` groups, `OnetrustActiveGroups`,
  the rule/template applied, banner text/buttons.
- **Evidence**: a screenshot of the banner, plus a HAR file and a DOM
  snapshot of the banner region (retention per §9).

### 5.2 Making the browser look like an EU or California visitor

OneTrust picks a **geolocation rule** (e.g. "EU — GDPR opt-in",
"California — CPRA opt-out", "Global — notice only") from the visitor's IP.
Two ways to control that:

1. **Real regional egress** — run the worker in an EU region and in a
   California region (AWS `eu-central-1` Frankfurt and `us-west-1`
   N. California). This is the most
   realistic: it also exercises CDN/server-side geo logic and tag-manager geo
   triggers. **Caveat:** we have to check that cloud IPs geolocate correctly
   in OneTrust's database. Other states/countries need an AWS region there
   (proxies are out of scope for now).
2. **OneTrust geo override** — intercept OneTrust's geolocation lookup
   (`geolocation.onetrust.com/...`) with Playwright request routing and
   return the target country/state. This is cheap, deterministic, and covers
   any jurisdiction from one worker, but it **only tests OneTrust's
   decision**, not server-side geo behavior.

**Decision: both.** Since only ~10% of sites use OneTrust, the override
can't serve as the main method. Other CMPs and custom banners use their own
geo lookups, or server-side geo. So:

- **Real regional egress is the default for every site.** Workers run in an
  EU region and in California, plus one region per extra jurisdiction where
  AWS has one. Where none fits (e.g. most US states), the OneTrust override
  covers OneTrust sites, and other sites can't be tested for that
  jurisdiction yet. The dashboard shows that jurisdiction as **"not
  testable"** rather than guessing.
- **The OneTrust override is added for OneTrust sites.** It covers
  jurisdictions that have no egress location, and checks the egress results.
  If the two disagree for a site (real CA egress gets the global template,
  but the override gets the CPRA template), that is a finding in itself: the
  IP is misgeolocated, or the rule is misconfigured. Also set `Accept-Language`, timezone and
locale to match the jurisdiction. The exact OneTrust endpoints and response
shapes need to be **confirmed in a spike** (M0).

### 5.3a The CMP-agnostic baseline (all sites)

For about 90% of sites, the scanner has no configuration to compare against.
The baseline therefore judges **behavior**, against the cookie knowledge base
(§5.4) and the jurisdiction's rules:

- **CMP detection** by signature (OneTrust, Cookiebot, TrustArc, Usercentrics,
  Didomi, Osano, CookieYes, Termly, Google's CMP, custom). The current
  signature list in `server.ts` is a starting point.
- **"Do they need a banner at all?"** A site that sets only strictly
  necessary cookies and fires no trackers passes in the EU **without** a
  banner. Pre-consent tracking without any consent mechanism is
  `BANNER_MISSING` (Critical).
- **Clicking the banner without a known CMP API**, in this order:
  1. Known CMP selectors / JS APIs (OneTrust, Cookiebot and others have
     stable IDs).
  2. A **per-site stored selector** for "reject" / "accept" /
     "preferences" (set by an admin or the model, below).
  3. **Model-assisted discovery** (§6.6): give the model the banner's DOM
     and a screenshot, and get back the selectors for the reject/accept
     controls. The request is **queued for the next batch** (§6.6a); the scan
     doesn't wait, and records `REJECT_PATH_UNKNOWN` for now. The selectors
     that come back are **stored on the site** and used from the next scan
     on, so discovery runs once per banner version, not once per scan.
     When stored selectors stop matching (banner redesigned), discovery runs
     again, and the change is logged.
- If no reject path can be found, the result is `NO_REJECT_FIRST_LAYER` (or
  `REJECT_PATH_UNKNOWN` for human review), never a silent pass.

### 5.3b OneTrust configuration verification (~10% of sites)

When OneTrust is detected (or expected):

1. Read the `data-domain-script` ID from the `otSDKStub.js` / `otBannerSdk.js`
   tag.
2. Fetch the published config from the OneTrust CDN (the domain's rule list,
   then the per-rule config with **categories (C0001–C0005…), cookies per
   category, default consent state, GPC setting, banner template**). Or use
   the OneTrust API if access is granted.
3. Store a **snapshot** of that config with each scan, so a report shows what
   the config was at scan time and config changes show up as diffs.
4. Compare **configured vs. observed** behavior:
   - The geo rule applied matches what's expected for the jurisdiction (an EU
     visitor gets an opt-in template).
   - Cookies observed in S0 belong only to categories that are on by default
     for that rule.
   - Cookies observed after S1 (reject) belong only to Strictly Necessary.
   - Every observed cookie is **known to OneTrust** (it's in a category).
     Otherwise it's **unclassified**, usually a new tag added after the last
     OneTrust scan.
   - Known tracker cookies aren't **miscategorized** (e.g. `_ga` filed under
     Strictly Necessary). Checked against an independent cookie knowledge
     base (§5.4).
   - Scripts in non-essential categories are blocked (auto-blocking on, or
     `optanon-category-Cxxxx` script tags), and GPC is honored where the rule
     says it should be.

### 5.4 Cookie knowledge base

An independent classifier is needed so we aren't just trusting OneTrust's
categories. Seed it from the **Open Cookie Database** (open-source,
Apache-2.0, on GitHub), then layer on Trimble-specific entries (internal
cookies, approved vendors). Pattern-matched (`_ga_*`, `_hjSession_*`). It is
editable in the UI by privacy admins.

### 5.5 Site access ("ignore anti-robot signals")

Since Trimble owns these sites, the scanner **ignores `robots.txt`,
`noai`/`noindex`-style meta tags, and AI-crawler opt-outs**.

WAF/bot management (Akamai, Cloudflare, etc.) is different: it can actively
block a headless browser. **Allowlisting is possible for some sites but
unlikely for most**, so the scanner has to load sites the way a normal
browser does:

- **Realistic browser by default:** full Chrome (not the stripped headless
  shell), a standard Chrome user agent with no `HeadlessChrome` marker, no
  `navigator.webdriver` flag, and a realistic viewport, locale and timezone
  for the jurisdiction. Pacing is human-like, with 1–2 concurrent sessions
  per origin. This is also the more accurate test, because some tag
  managers and CMPs behave differently for detected bots.
- **Per-site escalation ladder,** recorded on the site and reused:
  1. Standard realistic profile.
  2. Headful Chrome (under a virtual display).
  3. The allowlist, where the site's team can provide one (a fixed IP or a
     secret header the WAF accepts).
  4. Otherwise the site is **flagged as not scannable**. There are **no
     proxies for now**, so a site that blocks cloud IPs stays blocked.
- **"Couldn't scan" list for admins:** a dashboard panel listing every
  blocked site, with the reason (challenge page, CAPTCHA, 403/429, timeout),
  the ladder steps tried, when it was first blocked, and the last successful
  scan. Status for that site × jurisdiction is **Unknown**, never Compliant.
  It's retried on every sweep, so a site that becomes scannable recovers on
  its own.
- **Block detection:** recognize challenge and denial pages (Cloudflare
  interstitials, Akamai "Access Denied" with a reference number, CAPTCHA
  widgets, 403/429 with WAF headers). Record the scan as `SCAN_BLOCKED` with
  the reason. The scanner **never tries to solve CAPTCHAs**. The blocked-site
  rate is a dashboard KPI.
- **Scanner marker:** a header such as `X-Trimble-Compliance-Scan: 1`, on by
  default and switchable off per site if it triggers blocks. It lets the
  analytics teams that *can* filter do so.
- **Analytics pollution where filtering isn't possible:** about 2
  jurisdictions × 4 scenarios × ~10 pages ≈ **~80–100 pageviews per site per
  week** on the weekly tier. That's negligible for busy sites, but visible on
  low-traffic ones. Site owners should be told, and low-traffic sites can be
  put on a less frequent tier.
- **Consent-log pollution:** each "Accept"/"Reject" click may be recorded as
  a consent receipt in OneTrust if consent logging is on. Check with the
  OneTrust admins whether that matters.

### 5.6 Throughput at 500+ sites

**Estimate (with the 10-page crawl):** each scenario is ~20–30 s for the
landing page plus banner, then ~9 pages × ~6–8 s, so about 1.5 min. Four
scenarios come to **~5–6 browser-minutes per site × jurisdiction**. 500
sites × 2 jurisdictions ≈ **80–100 browser-hours** per full sweep, plus a
small weekly page-discovery pass. Each new jurisdiction adds about half that
again.

**Design:**

- **Workers scale horizontally:** Fargate Spot tasks (arm64, 2 vCPU / 4 GB),
  N per region, each running ~3 browser contexts, started per sweep and
  exiting when the queue is empty (§3.4). At 40 concurrent contexts per region, each
  region handles its ~45 browser-hours in about **1–2 hours**. At 10
  contexts per region, about 5 hours, which is still fine for a weekly sweep.
- **Tiered schedule:** a full weekly sweep for everything. Sites with high
  traffic or many issues get a more frequent tier (e.g. nightly), plus
  on-demand rescans. Scheduling spreads load instead of starting
  everything at 00:00.
- **Per-origin politeness:** at most 1–2 concurrent contexts per
  **hosting origin**. Many Trimble sites likely share a CDN/WAF, so hundreds
  of simultaneous hits could trip rate limits even with an allowlist.
- **Shared-infra dedup:** sites that share a OneTrust domain-script fetch
  its configuration once per sweep, not once per site.
- **Idempotent, resumable jobs:** a crashed worker's job is retried (up to
  N times), and one bad site never stalls a sweep.
- **Cost:** see §5.7.

### 5.6a Reachability check and dead sites

**Why.** The first browser load already works as a liveness check: a dead site costs one
page load, not the ~40 of a live one. What remains is the wait. A site that times out can
hold a browser slot for up to `NAV_TIMEOUT_MS` (45 s), in every pass. The reachability check
settles the question once per site, cheaply, and the dead state stops a retired site from
costing anything at all.

**The check (`scanner/reachcheck.ts`).** One plain GET per site (16 at a time, redirects
followed by hand), then one browser load of the start page (`SCAN_CONCURRENCY` at a time).
No DNS, or refused over both HTTPS and HTTP, is *down* without a browser load, because the
browser would fail the same way. Otherwise the browser decides: **live** (a real page),
**redirected** (another site, which loads), **blocked** (a bot wall or sign-in page: the site
answered), or **down** (404/410, parked, "no site here", timeout, TLS, 5xx). A failure of
the checker itself is a **checker error**. The probe uses the browser's host-resolver rules,
so tests and the browser see the same hosts.

**Where it runs.** On its own, for any selection: one site, chosen ids, a preset (all,
online, offline, dead) or a pasted list. Pasted entries that aren't in the site list are
checked but never recorded. And optionally before a compliance scan (the *Check reachability
first* box, `REACHABILITY_CHECK`): sites found down get a minimal stored result
(`quickCheck` set, no scenarios), so the dashboards and the Reachability page treat it like
any other not-live result.

**Health record (per site, `data/sites/health.json`; a `SiteHealth` item in DynamoDB later).**
Every stored scan, and every standalone check, adds an event:

| Outcome | When |
|---|---|
| fail | dead or offline: no DNS, refused or failed connection, timeout, TLS, 404/410, parked, no site on the host, broken redirect, 5xx |
| ok | the site answered: a normal page, bot protection, sign-in, or a redirect to a working site |
| neutral | scanner or checker error; a result from a plain request alone (no browser load) other than no DNS or refused |

A success resets the count. Because every location's scan adds events, a site that works
from one location breaks the run, so geo-blocking alone never marks a site dead.

**State.** `active`, then `failing` (1 or more failures in a row), then `dead` after
`DEAD_AFTER_FAILURES` (3) failures in a row, however long they took. (An earlier rule also
required the failures to span 2+ days; it let sites pile up failures without being marked
dead, so it was dropped. Records over the limit are read as dead, and saved that way at
start-up.) Because any success resets the count, and every location adds events, a one-day
outage seen from every location can now mark a site dead; the next check or scan that
reaches it brings it back. Dead sites are not deleted. Passes skip them
(unless picked one by one), and the Sites list hides them by default. A person can mark a
site dead by hand, with a note.

**Coming back.** A reachability check (one site, the offline or dead list, or a pasted list)
that finds the site live, redirected or blocked restores it, and the next pass scans it. A
parked page, a hosting "no site here" page, a 404 or a 5xx keeps it down. A site marked dead
by hand comes back only by hand (*Bring back*), so a "check all" can't undo a retirement.

**Cloud (§3).** The dispatcher drops dead sites from the sweep. The hub has no browser, so
its check is the plain request alone: no DNS and refused count; anything else about an
offline site is settled by a scan from the home scanner, whose browser load confirms it.

### 5.7 Cost per site scan, and what it means for frequency

Prices are AWS on-demand list prices for `eu-central-1` and `us-west-1`
(fetched from the AWS price list, Dec 2026). The volumes are **estimates
that the M0 spike measures for real**.

**Variable cost per site per full scan** (2 jurisdictions × 4 scenarios ×
~10 pages):

| Item | Basis | Cost |
|---|---|---|
| Compute | Fargate on-demand x86 $0.04656/vCPU-h + $0.00511/GB-h → 2 vCPU/4 GB task ≈ $0.114/h, ~3 browsers per task ≈ $0.038 per browser-hour; ~11 browser-minutes per site, plus ~30% for startup, retries and page discovery. **Fargate Spot on arm64 (§3.2) cuts this to roughly a quarter** (≈ $0.002–0.003) | **≈ $0.009** on-demand |
| Evidence storage | ~10 MB per site-scan (gzipped bodiless HARs, screenshots, DOM snippets, raw observations). S3 Standard $0.026/GB-mo for 90 days, then Glacier Instant Retrieval $0.005/GB-mo, kept indefinitely | **≈ $0.0001 per month retained** (≈ $0.0006/year) |
| Data transfer | Inbound is free; workers use public IPs (no NAT) | ≈ $0 |
| Model calls | Off until a vendor is approved; afterwards only for new cookies and changed banners, sent in batches at about half price (§6.6a) and shared across every site with the same cookie or banner | — |
| **Total** | | **≈ $0.01 per site per full scan** |

**Annual variable cost, 500 sites, 2 jurisdictions:**

| Frequency | Scans/year | Compute | Evidence added/year | Evidence storage after 5 years |
|---|---|---|---|---|
| Monthly | 6,000 | ≈ $55 | ≈ 60 GB | ≈ $2/month |
| Weekly | 26,000 | ≈ $240 | ≈ 260 GB | ≈ $7/month |
| Daily | 182,500 | ≈ $1,650 | ≈ 1.8 TB | ≈ $46/month |

**Fixed platform cost:** with the serverless design (§3.6), about
**$2–3/month** when idle. There's no load balancer, database server or
always-on task. (The earlier always-on design was ~$150–300/month.) The
compute figures above are on-demand; on Fargate Spot, divide them by about 4.

**What actually limits frequency is the effect on the sites, not
cost:**

- Each full scan adds **~80–100 pageviews per site** (§5.5). Weekly, that's
  noise on most sites. Daily, it's ~600–700 pageviews per site per week,
  which is visible on low-traffic sites and in their analytics.
- Frequent hits from cloud IPs raise the chance that bot management starts
  blocking the scanner.

**Recommendation:**

- **Weekly** full sweep by default.
- **Daily** tier for sites the Privacy team selects (high traffic, recent
  Critical issues, or recently changed).
- **On-demand** rescans of any site, BU or issue.
- **Monthly** for very low-traffic sites.
- Frequency is a per-site setting, so this can be changed after M0
  reports real costs.

---

## 6. Compliance model

### 6.1 Jurisdictions are configuration, not code

```yaml
- id: EU
  name: EU / EEA (GDPR + ePrivacy)
  geo: { country: DE }            # representative country; could be a list
  regime: opt-in
  scenarios: [S0, S1, S2]
  checks: [BANNER_PRESENT, REJECT_ALL_FIRST_LAYER, NO_PRECONSENT_NONESSENTIAL, ...]

- id: US-CA
  name: California (CCPA/CPRA)
  geo: { country: US, state: CA }
  regime: opt-out
  scenarios: [S0, S1, S2, S3]
  checks: [DNSS_LINK_PRESENT, GPC_HONORED, OPTOUT_EFFECTIVE, ...]
```

To add a jurisdiction (UK, Switzerland, Quebec Law 25, Brazil LGPD,
Colorado/Connecticut/Oregon…), add an entry and a check set. No code
change unless it needs a new check.

### 6.2 Check catalog (initial set)

Each check has a **stable ID**. That ID is what makes cross-site issue
tracking work.

| Check ID | Applies | Severity | Logic (deterministic) |
|---|---|---|---|
| `BANNER_MISSING` | opt-in | Critical | No CMP UI shown in S0. |
| `CMP_EXPECTED_NOT_FOUND` | all | High | Inventory says OneTrust; none detected. |
| `GEO_RULE_MISMATCH` | OneTrust | High | Applied OneTrust rule ≠ expected regime for jurisdiction. |
| `NO_REJECT_FIRST_LAYER` | opt-in | High | No reject/decline control on the first layer. |
| `PRECONSENT_NONESSENTIAL_COOKIE` | opt-in | Critical | Non-essential cookie present in S0. |
| `PRECONSENT_TRACKER_REQUEST` | opt-in | High | Request to a known tracker endpoint in S0. |
| `COOKIE_AFTER_REJECT` | all | Critical | Non-essential cookie present after S1. |
| `TRACKER_AFTER_REJECT` | all | High | Tracker request after S1. |
| `REJECT_NOT_PERSISTED` | all | High | After reload, consent state reverts or banner reappears with defaults on. |
| `GPC_NOT_HONORED` | opt-out | High | In S3, non-essential cookies/trackers still active or OneTrust groups not opted out. |
| `DNSS_LINK_MISSING` | US-CA | High | No "Do Not Sell or Share" / "Your Privacy Choices" link found. |
| `UNCLASSIFIED_COOKIE` | OneTrust | Medium | Observed cookie not in any OneTrust category. |
| `MISCATEGORIZED_COOKIE` | OneTrust | High | Knowledge base says the cookie is analytics/marketing, but OneTrust files it under Strictly Necessary. |
| `CONSENT_MODE_DEFAULT_GRANTED` | opt-in | High | Google Consent Mode reports granted before consent. |
| `EXCESSIVE_COOKIE_LIFETIME` | EU | Low | Consent/tracking cookie lifetime > 13 months (CNIL guidance). |
| `PRIVACY_POLICY_LINK_MISSING` | all | Medium | No privacy/cookie policy link in banner or footer. |
| `OT_SDK_OUTDATED` | OneTrust | Low | SDK version older than N releases. |
| `REJECT_PATH_UNKNOWN` | opt-in | Info | Banner present but no reject control could be located; needs human review. |
| `OT_DOMAIN_ID_MISMATCH` | OneTrust | Medium | Domain-script ID seen on the page differs from the one imported from OneTrust. |
| `GEO_METHOD_DISAGREE` | OneTrust | Medium | Real-egress and override scans got different OneTrust rules for the same jurisdiction. |
| `SCAN_BLOCKED` / `SCAN_ERROR` | all | Info | Couldn't complete. Shown as a separate "unknown" state, never as compliant. |

**Model-assessed checks** (only once a model vendor is approved; §6.6) use
`BANNER_DESIGN_<RUBRIC_ITEM>`, e.g. `BANNER_DESIGN_REJECT_LESS_PROMINENT`
and `BANNER_DESIGN_CONFUSING_WORDING`. Each rubric item has a severity set by
the Privacy team, like any other check.

**Possible later checks:** cookie banner accessibility, and cookies set by
embedded third-party iframes.

### 6.3 Ownership

The **Privacy team** owns which checks apply to which jurisdiction, at what
severity, and the jurisdiction list itself. The tool provides the evidence.

- Checks are data: a catalog table plus evaluators implemented in code.
  The Privacy team can switch them on or off, or change severities, in the
  Settings UI without a deploy.
- **Rule-set versioning:** each change creates a new rule-set version, with
  who changed it, when and why. Every scan records the version it was judged
  against, so a past report can always be explained.
- **Re-evaluation without rescanning:** findings are computed from stored
  observations. After a rule change, statuses for the whole portfolio can be
  recalculated straight away from the latest scans, and the dashboard shows
  what changed because of the rule change.

### 6.4 Status, not a fake-precise score

Each **site × jurisdiction** gets one status:

- **Non-compliant**: any open Critical.
- **At risk**: any open High.
- **Compliant**: only Medium/Low or none.
- **Unknown**: scan failed or was blocked.

A numeric score (weighted by severity) can be shown for sorting, but
**status** is what goes in the report.

**Not testable:** a jurisdiction the tool can't test for a site (no egress
location and no OneTrust override) shows as "Not testable" and is never
counted as compliant.

### 6.5 Issues: site-level and portfolio-level

- A **Finding** is one check failing in one scan
  (`scan × check × subject`, where the subject is e.g. a cookie name or tracker
  domain).
- An **Issue** is a finding deduplicated across scans, keyed by
  `site × jurisdiction × check × subject`. It has `first_seen`, `last_seen`
  and `status`.

  **Phase 1 statuses:**
  - `open`: the default for **every** finding, deterministic or
    model-assessed. It counts toward status.
  - `fixed`: closed automatically when a rescan no longer finds it. The
    Privacy team can trigger a rescan at any time to confirm a fix.
  - `removed`: **only the Privacy team** can remove a finding, and only as
    a false positive. A reason is required. The finding is hidden from status
    and counts but kept for audit. The removal persists across rescans for
    the same `site × jurisdiction × check × subject`. If a later scan finds
    a *materially different* version (a different cookie value pattern, a
    changed banner fingerprint), the issue reopens with a "changed since
    removal" note.

  There is **no accept-risk or exception status in Phase 1**: a real issue
  stays open, and counts toward status, until it's fixed.

  Later phases add `accepted-risk`, `remediating` and `disputed` (§6.5a).
  The data model reserves them so nothing has to migrate.

### 6.5a Owner workflow — *future phase, not in Phase 1*

Phase 1 has no owner workflow and no owner data. The Privacy team uses the
dashboard and exports to send site owners what they need. The direction for a
later phase, kept here so Phase 1 doesn't block it:

Issues go to the **site owner**, who either **accepts the risk** or
**remediates**.

- **Routing:** each site has one or more owners (`owner_email` from the
  import, editable in the app). A signed-in user whose email matches sees
  **"My sites"** and **"My issues"** first. New issues land there
  automatically, with the evidence, the check's explanation and a remediation
  note.
- **Owner actions on an issue:**
  - **Accept risk:** reason (required) and a review date (default and maximum
    set by the Privacy team, e.g. 6 or 12 months). When the date passes, the
    issue reopens.
  - **Mark remediated:** triggers a re-verify scan of that site and
    jurisdiction (§6.5).
  - **Dispute:** "this finding is wrong", with a comment. It goes to the
    Privacy team, who **alone can remove** a finding (decided).
- **Privacy team oversight:** sees every acceptance, remediation and
  dispute across the portfolio. It can **revoke an acceptance** (the issue
  reopens and goes back to the owner) and can set rules such as "Critical
  issues can't be accepted without Privacy approval".
- **No owner:** sites with no matching owner, or with an owner who has left
  (their email no longer signs in), go to an **"Unowned sites"** list in
  Needs attention for admins to assign.
- **Ownership changes:** open issues move to the new owner. Past decisions
  keep the name of whoever made them.
- **Aging:** each issue shows days open. The dashboard can sort and filter
  owners and BUs by open and overdue issues, so the Privacy team can see who
  isn't acting.

- A **Portfolio issue** groups issues by `check × subject` across sites. This
  is the "spans many websites" view: *"`COOKIE_AFTER_REJECT · _fbp` — 37
  sites, 3 business units, first seen Oct 2"*. Grouping hints can also point
  at a likely shared root cause: the same **GTM container ID**, the same
  **OneTrust domain-script ID**, or the same **site template/platform**.

### 6.6 Model assistance without losing repeatability

**Principle:** the model creates **reference data** (cookie classifications,
banner selectors, banner assessments). Deterministic checks then run on that
data. A rescan of an unchanged site must give **the same result**, and a
person must be able to see why.

**Where a model adds value:**

| Use | Input | Output (structured JSON) | Reused via |
|---|---|---|---|
| **Classify unknown cookies** | Name, domain, setter script URL, sample value shape, Open Cookie Database near-matches | `{vendor, category, confidence, rationale}` | Written to `cookie_kb` with `source=model`. Every later scan looks it up there; the model isn't asked again. |
| **Find banner controls** (non-OneTrust sites) | Banner DOM fragment + screenshot | `{reject_selector, accept_selector, preferences_selector, confidence}` | Stored on the site, keyed by a **banner fingerprint** (hash of the banner DOM structure). Rediscovered only when the fingerprint changes. |
| **Assess the banner design** (dark patterns, e.g. reject less prominent than accept, or pre-ticked boxes) | Screenshot + extracted button styles | `{finding_ids[], evidence}` against a fixed rubric | Cached by banner fingerprint. Findings **count toward status immediately** (decision v0.4), labeled **"model-assessed"** so reviewers can spot them. Only the Privacy team can remove one (§6.5). A removal is stored against the banner fingerprint, so the same banner isn't re-flagged. |
| **Remediation write-ups** | The finding + evidence | Plain-language fix suggestion for site owners | Cached per `check × subject`, regenerated only when a template version changes. |

**How results stay repeatable:**

1. **Store and reuse, never regenerate.** Every model call is keyed by a hash
   of `(task, prompt version, model ID, normalized input)`. A cache hit
   returns the stored answer. This is the main guarantee, because current
   Claude models **don't accept `temperature` or other sampling settings**,
   so determinism can't come from sampling.
2. **Structured outputs.** Responses are forced into a JSON schema with
   fixed enums (cookie categories, finding IDs), so free-form drift can't
   happen.
3. **Pinned model ID and versioned prompts.** Changing either is a
   deliberate **re-baseline**. A test set of labeled cookies and banners is
   re-run, and the classification diff is reviewed before it goes live.
4. **Provenance on every record:** model ID, prompt version, date, and
   confidence. Low-confidence answers go to a **review queue**. A human can
   override any model answer, and the override always wins.
5. **Status rules stay deterministic.** The model supplies
   classifications, selectors and banner-design findings. Status is then
   computed by the same severity rules as every other finding. Model
   findings count by default, and only the Privacy team can remove them (§6.5).

**Volume:** after the first sweep, model work happens only for *new* cookies
and *changed* banners. That's probably a few hundred items a week across 500+
sites, and fewer requests than that, because items are packed several to a
request. **All of it, the initial backfill included, goes through batches**
(§6.6a).

**Vendor — ⚠ UNRESOLVED (Q3).** No vendor is chosen yet. The design
requires:

- A small, **batch-first `ModelProvider` interface** (§6.6a): `submit(items)`
  returns a job ID, `poll(job)` and `results(job)` collect the answers. The
  four tasks (classify cookie, locate banner controls, assess banner, write
  remediation) are item types, with one adapter per vendor. Whatever is
  chosen must support structured (schema-constrained) output, image input,
  **a discounted batch mode** (now a requirement, not a nice-to-have), and
  prompt caching.
- **Every model feature is off by default** (a feature flag per use). With
  them off, the tool still works fully:

  | Use | Without a model |
  |---|---|
  | Unknown cookies | Classified from the Open Cookie Database where possible. The rest go to a **human review queue**, and stay `UNCLASSIFIED_COOKIE` until someone classifies them. |
  | Banner controls (non-OneTrust) | Known-CMP click paths, plus a selector an admin enters per site. Sites with neither get `REJECT_PATH_UNKNOWN`. |
  | Banner design assessment | Not performed. Only deterministic checks run, e.g. "is there a reject button on the first layer". |
  | Remediation text | A static, hand-written template per check. |

- With hosting on AWS, **Amazon Bedrock** is the natural route if it's
  approved: no new vendor contract, IAM-based access, and traffic stays in
  AWS. Claude (`claude-opus-5-5`) is one candidate there. Still
  **unresolved**; listed only so the interface is designed with it in mind.
  **Batching changes this comparison** (§6.6a): Anthropic's Message Batches
  endpoint is offered on the Claude API and on Claude Platform on AWS, but not
  on Bedrock. Bedrock has its own batch inference jobs (files in and out of
  S3) with their own pricing and minimum job size, which must be checked for
  the chosen model before relying on them. Either way the adapter hides the
  difference.

### 6.6a Batch every model call (cost)

**Rule:** the scanner and the dashboard **never call a model directly and
never wait for one.** Model work is reference data (§6.6), so it can arrive
later. Every request goes through a queue and is sent as part of a batch job.

**How it flows:**

1. **Queue, don't call.** When a scan meets something only a model can answer
   (an unknown cookie, a banner with no known controls, a changed banner
   fingerprint), it writes a `model_job` item keyed by the same cache key as
   §6.6 (task, prompt version, model ID, normalized input). If the answer is
   already stored, nothing is queued. The scan finishes straight away with
   the no-model result: `UNCLASSIFIED_COOKIE` marked *model pending*, or
   `REJECT_PATH_UNKNOWN`.
2. **Deduplicate across sites.** The queue holds each key once. A cookie seen
   on 300 sites, or one banner template used by 40 sites, is one item. Its
   answer is applied to every site that has it.
3. **Pack several items per request.** Cookie classification sends many
   cookies in one request (start at about 50, tuned against the labeled test
   set) with one shared instruction block and an output array keyed by item
   ID. Banner tasks carry screenshots, so they go one banner per request, but
   still share the instruction block. Answers are stored per item, so packing
   doesn't change the cache.
4. **Flush at the end of a sweep.** After a pass ends, one job sends
   everything the pass queued. A daily flush picks up stragglers (single-site
   scans, rechecks). A size cap splits very large backlogs across jobs.
   Remediation text is generated the same way when a check's template version
   changes, never on demand.
5. **Cache the shared part.** Each request puts the stable content first
   (instructions, rubric, output schema, worked examples) with a prompt-cache
   breakpoint, and the item data last. Within a batch, cache hits are
   best-effort; the 1-hour cache lifetime suits jobs that run for a while.
   The batch discount and caching stack.
6. **Collect and apply.** A scheduled job polls until the batch ends, writes
   each answer to `model_call` and the reference tables (cookie KB, banner
   profile), then **rescores** the affected scans from their stored
   observations (re-evaluation without rescanning, §6.3, the same step used
   for rule changes). Classifications need no rescan. New banner
   selectors are used from each site's next scan; a site can also be queued
   for a rescan of just that jurisdiction.
7. **Retry in the next batch.** Items that come back errored or expired go
   into the next job. After 3 failures they go to the human review queue.

**Facts to design around (Anthropic Message Batches, as documented at the
time of writing; confirm against current pricing before estimating):**

| Item | Value |
|---|---|
| Price | 50% of standard on every token, cache reads and writes included |
| Size | Up to 100,000 requests or 256 MB per batch |
| Turnaround | Most batches end within an hour; up to 24 hours, after which unfinished requests expire |
| Results | Kept 29 days; we copy them into `model_call` as soon as the batch ends |
| Order | Results come back in any order, so each is matched by its item ID |
| Prompt cache | Writes cost 1.25× (5-minute) or 2× (1-hour) the input price; reads cost a small fraction of it, depending on the model |
| Not in a batch | Multi-step tool loops: each request is one shot, so each task is written as a single request with all its inputs included |

**What a person sees:** a cookie or banner waiting for a model answer shows
*model pending* in the dashboard, with the time it was queued. It is never
shown as compliant while it waits.

**Exceptions:** none in Phase 1 (dashboard only; nobody is waiting on a model
answer). If a "classify now" button is added later, it still queues the item,
flagged for a small batch sent within minutes, rather than calling the model
directly. A direct, full-price call would need an admin setting, and that
setting is off by default.

**In AWS (§3):** `model_job` items live in DynamoDB (`pending`, `submitted`,
`done`, `failed`). An EventBridge schedule runs a Lambda that sends a job at
the end of each sweep and once a day, and another that polls open jobs every
15–30 minutes and applies the results. Inputs and screenshots for banner
items are read from the evidence bucket. No compute stays running while a
batch waits.

---

## 7. Data model (core tables)

This is the **logical** model. In the cloud it is stored as DynamoDB items
plus S3 JSON (§3.3); locally, as JSON files under `data/`.

```
site(id, url, name, business_unit, owner_email, tags[], cmp_expected,
     onetrust_domain_id, seed_paths[], max_pages, crawl_scope, jurisdictions[], active, created_at)

jurisdiction(id, name, geo_json, regime, scenarios[], enabled)
check_def(id, title, description, remediation, regulation_refs[], default_severity)
jurisdiction_check(jurisdiction_id, check_id, severity, enabled)

scan_run(id, trigger[manual|schedule|api], requested_by, started_at, finished_at, scope_json)
site_scan(id, run_id, site_id, jurisdiction_id, rule_set_version_id, geo_method[egress|override],
          status[ok|blocked|error], cmp_detected, cmp_version,
          ot_config_snapshot_id, started_at, duration_ms, error)
scenario_result(id, site_scan_id, scenario, final_url, banner_shown, consent_state_json,
                screenshot_key, har_key)
observed_cookie(scenario_result_id, page_url, name, domain, path, expires_at, secure, http_only,
                same_site, party, setter, kb_category, ot_category)
observed_request(scenario_result_id, page_url, url_host, url_path, type, tracker_vendor, consent_params_json)
ot_config_snapshot(id, domain_id, fetched_at, hash, raw_json)

finding(id, site_scan_id, check_id, subject, severity, evidence_json)
issue(id, site_id, jurisdiction_id, check_id, subject, severity, source[rule|model],
      status[open|fixed|removed],   -- Phase 1; later phases add accepted-risk|remediating|disputed
      first_seen_scan_id, last_seen_scan_id,
      decision_by, decision_reason, decision_at, review_date, decided_fingerprint)

cookie_kb(id, pattern, is_regex, vendor, category, description,
          source[ocd|trimble|model|human], confidence, model_call_id, reviewed_by)

site_alias(site_id, url, source)                       -- dedup (§4.3)
crawl_list(id, site_id, version, built_at, scope[host|domain], max_pages)
crawl_page(crawl_list_id, url, template_key, reason[seed|priority|bfs], depth)
site_access(site_id, ladder_step, marker_header_on, blocked_since, last_block_reason, last_ok_scan_id)
rule_set_version(id, created_by, created_at, reason, snapshot_json)   -- §6.3
site_schedule(site_id, tier[daily|weekly|monthly], next_due_at)
site_owner(site_id, email, source[import|manual], added_at)     -- optional in Phase 1
issue_event(id, issue_id, actor_email, action[opened|fixed|removed|reopened|rescan_requested|...later phases],
            comment, review_date, at)               -- full audit trail of the workflow
site_field_source(site_id, field, source_import_id)    -- per-field provenance
import_batch(id, filename, source_kind[sites|onetrust|other], uploaded_by, at, summary_json)
banner_profile(site_id, jurisdiction_id, fingerprint, reject_sel, accept_sel, prefs_sel,
               source[cmp|human|model], model_call_id, verified_at)
model_call(id, task, prompt_version, model_id, input_hash, output_json, confidence, created_at, batch_id)
model_job(input_hash, task, prompt_version, model_id, status[pending|submitted|done|failed],
          batch_id, attempts, first_queued_at, site_ids[])   -- §6.6a: one row per key, many sites
```

---

## 8. Dashboard

All tables support **sorting, multi-filter, column choice, free-text search
and CSV export**. Filter state lives in the URL so views can be shared as
links.

1. **Portfolio overview**: status by jurisdiction (counts and %), open issues
   by severity, the top 10 portfolio issues, a 90-day trend, and recently
   regressed sites.
2. **Sites**: one row per site. Columns: status per jurisdiction, open
   Critical/High counts, CMP and version, last scan, BU, owner, tags.
   Filters: BU, owner, jurisdiction, status, CMP, tag, "has issue X".
3. **Site detail**: a jurisdiction × scenario matrix, findings with evidence
   (screenshot, the cookie that triggered it, the request), cookie inventory
   (observed vs. OneTrust config, with diffs highlighted), scan history, and
   a "what changed since last scan" diff.
4. **Issues (portfolio)**: one row per `check × subject`, showing affected
   sites, BUs and severity, with likely-shared-cause hints. Drill down to the
   list of sites.
5. **Cookie inventory**: every cookie seen across the portfolio. Shows how
   many sites set it, the KB category versus the OneTrust category per site,
   and flags where categorization is inconsistent across sites.
6. **Runs**: queue/progress, failures, rerun.
7. **Needs attention** (admin/Privacy): the action list:
   - sites that **couldn't be scanned**, with reason, steps tried and last
     successful scan (§5.5)
   - **new Critical/High issues** since the last visit, or since a chosen date
   - **model-assessed findings** awaiting a look
   - **unknown cookies** in the review queue
   - **import conflicts** to resolve
8. **Settings**: site imports and the OneTrust sync (admin); jurisdictions,
   check catalog, severities and rule-set history (Privacy); cookie KB;
   per-site frequency tiers.

**Exports (Phase 1).** In Phase 1, exports are how the Privacy team gets
findings to site owners, so they're part of the first release, not a later
extra:

- **Site report:** PDF and CSV, "as of" a date. Contents: status per
  jurisdiction, open issues with plain-language explanation, evidence
  (screenshot, cookie, request, page URL) and the remediation note. Written
  for a site owner who has never seen the tool.
- **Issue report:** for one portfolio issue (e.g. `_fbp` after reject), the
  affected sites and evidence. Useful when one fix (a shared GTM container)
  covers many sites.
- **Filtered table export:** CSV of any Sites or Issues view as filtered.
- **Issue links:** stable URLs to a site or issue page, so the Privacy team
  can send a link to anyone with dashboard access.

---

## 9. Operations, security, retention

- **Sign-in:** OIDC against **Okta** (decided in v0.20). The app uses a
  generic OIDC configuration (issuer, client ID), with Okta's specifics
  handled: the scopes Okta's org and custom authorization servers accept, a
  userinfo fallback for missing claims, and sign-out with `id_token_hint`.
  *As built (v0.19–v0.20), the hub is a confidential client: the API function
  runs the code flow with PKCE and a client secret, and keeps a signed session
  cookie, instead of the SPA and JWT authorizer described next.* The SPA signs in with Authorization
  Code + PKCE (a public client, so no secret). API Gateway's JWT authorizer
  validates every API call. The API reads the verified identity and group
  claims.
- **Roles:**
  - **Viewer:** read everything, and export.
  - **Privacy:** rules, severities, jurisdictions, **removing findings
    (the only role that can)**, on-demand rescans, cookie KB.
  - **Admin:** imports, OneTrust sync, sites, schedules.
  - *(Later phase: site owners, see §6.5a.)*

  Roles are mapped from IdP groups if the IdP can send them; otherwise
  they're assigned in the app.
- **Workflow (Phase 1):** **dashboard only.** The Privacy team sends site
  owners what they need, using exports and links (§8). There are no
  notifications, no owner routing and no ticket integration. These come in a
  later phase; the data model already supports them.
- **Scheduling:** per-site frequency tiers (§5.7), run by EventBridge
  Scheduler through the dispatcher Lambda (§3.4). On-demand rescans of a site, BU or issue (Privacy/Admin), e.g. to confirm a
  fix the owner reported.
- **Retention: indefinite** for structured results and evidence. S3
  lifecycle moves evidence to Glacier Instant Retrieval after 90 days (still
  instantly viewable from the dashboard). Nothing expires. S3 versioning is
  on, and Object Lock (write-once) is optional if evidence must be provably
  tamper-proof for audits.
- **Evidence sensitivity:** HARs are stored **without response bodies**, and
  cookie values are recorded only as shape/length plus a hash, not raw. That
  keeps indefinitely retained evidence free of session tokens. Screenshots
  are of public pages. Evidence is readable only through the app, with
  access logged.
- **Secrets:** Phase 1 in the cloud needs none (PKCE sign-in, DynamoDB via
  IAM roles). The Phase 2 OneTrust API key goes in SSM Parameter Store or
  Secrets Manager. No secret is ever in the repo or an import file.

---

## 10. Delivery plan

### Phase 1 — first release

**M0 status (v0.12):** the local trial tool is built (see `README.md`). It runs three
passes (Texas, then California over VPN, then EU over VPN), each with the
location check, and scans every site in all four scenarios plus the OneTrust
override check. Tested against local fixture sites. Still to do on real sites:
the OneTrust config/geo confirmation, the blocked rate and per-site time and size
measurements, and the full-export dedup preview.

Added since (v0.14): banner design checks (unequal accept and reject buttons,
categories switched on in advance, implied consent, close counted as accept, cookie
wall, no way to change the choice) from three extra short visits per site and
jurisdiction; link checks (privacy, cookie-policy, Do Not Sell and banner links opened
in the scan's browser); and site-list import that can add and update or replace, with
a change preview. Rules version `2026-12-r3`. Both new check groups can be turned off
(`DARK_PATTERN_CHECKS`, `LINK_CHECKS`) if they cost too much scan time.

Added since (v0.15): the quick reachability check and dead-site lifecycle (§5.6a).
Since then: a site whose start URL redirects to another host is **Redirected** (not assessed)
unless the host has pages of its own, which are then scanned from a fresh browser. A
redirect to another host of the same domain gets an info **host switch** note, because the
banner set up for one host may not work on the other. "Scan new sites" scans only sites with
no result from the current location. Sitemaps are now loaded in a browser tab. Rules `2026-12-r4`.

Added in v0.16: **every model call is batched** (§6.6a). Scans queue model work instead of
calling a model; the queue deduplicates across sites, packs several items to a request, uses
prompt caching, and is sent as batch jobs at the end of a sweep. Answers are applied by
rescoring. The provider interface is batch-first, and a discounted batch mode is now a
requirement for the model vendor (Q3). Long dashboard lists are paged on the server: the API
filters, sorts and returns one page, so the browser never loads a whole list. A site that fails
3 scans or checks in a row is tagged **offline** (dead sites are offline too); Sites and Site list
hide offline sites by default.

Added in v0.17: the **next phase**, AWS with distributed scanners, is planned in
[`SCANNERS.md`](SCANNERS.md). The hub (us-east-1) owns the site list and all state and sends
every scan, whether a sweep, new sites, a subset or one site, as one SQS job per site and
location to the scanner in that location's region. Scanners are stateless Fargate Spot tasks
with no inbound access; they write the scan JSON and screenshots to the hub bucket and report
progress and results on the hub's `scan-reports` queue. The phase runs as steps C0–C5 inside M4.

Changed in v0.18: **Texas is dropped from planning.** It was in the trial only because the
trial machine is in Texas. The cloud has no Texas jurisdiction, scanner or override; the
non-California US view is the US baseline from us-east-1, and C0 renames the local `US-TX`
reference to that baseline.

Built in v0.19: the **AWS deployment**.
- The hub stack and three scanner stacks, written in CDK.
- The scanner image.
- OIDC sign-in with viewer and admin roles.
- Cloud mode for the dashboard: scanner status, cloud scan controls and pre-signed screenshot links.
- Operator commands for the secret, data moves, sweeps and rescoring.
- [`DEPLOYMENT.md`](DEPLOYMENT.md), the deployment guide.

Hub storage moved from DynamoDB to EFS (§3.3). The local `US-TX` reference is now the US
baseline, with a one-time data migration.

Changed in v0.20:
- **Sign-in is Okta.** The hub chooses scopes by authorization server (the org server gets
  the `groups` scope, a custom server doesn't), falls back to Okta's userinfo endpoint for
  missing name, email or groups, and signs out of Okta with `id_token_hint`.
- **Scanners register themselves.** Each scanner stack sends a `scanner.register` message
  to the hub's reports queue on every deploy, and `scanner.deregister` on destroy. The hub
  checks the sender and the resource names, then records the scanner as approved (if it is
  in the settings file) or pending. Admins approve and disable scanners on Admin › Scanners,
  and the hub sends work only to approved scanners. The SSM parameters are gone, and the
  hub's IAM permissions are scoped by name prefix, so adding or moving a scanner needs no
  hub deploy ([`SCANNERS.md`](SCANNERS.md) §4.3).

Built in milestones:

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0 Spike (≈1 wk), local** | Playwright scan of the **21-site trial list** (including the required `trimble.com` and `www.trimble.com`; §4.4), run **locally** as a **US sweep** and an **EU sweep over VPN**, with the OneTrust override as a cross-check, and the **egress check** verified before each sweep (§3a). Confirm the published OneTrust config fetch and the geo override. **Measure the blocked rate** with the realistic browser profile, and **measure browser-minutes, bytes and evidence size per site** (inputs to the cost model in §5.7). Run the **full current export** through import + dedup. | Evidence that scenario capture works with and without OneTrust, the CMP each spike host uses, measured per-site time and size, a dedup preview of the real list, and a list of blockers. |
| **M1 Engine + storage (local)** | Local stack (§3a), storage interface (local JSON now; DynamoDB + S3 in the cloud, §3.3), import from XLSX and CSV with dedup (path-scoped sites, `www` pairs, environment and ownership flags), jurisdiction config, short crawl, scenario runner, block detection, CMP detection with known-CMP click paths, first ~10 checks, evidence storage, CLI to scan a site. **Remove Gemini, the simulated scoring, and the AI Studio scaffolding** (`@google/genai`, `metadata.json`, the AI Studio entries in `.env.example`, the AI Studio comments in `vite.config.ts`). | Scanning a site produces deterministic findings stored in the DB, and all live `trimble.com` hosts scan unattended in both sweeps. |
| **M2 Batch + issues + model assist** | Queue, regional workers, per-origin politeness, tiered scheduling, issue dedup/lifecycle, portfolio grouping. Cookie KB seeded from OCD, with the human review queue. *If a vendor is approved:* model-assisted cookie classification and banner-control discovery, sent only as batches (§6.6a), with caching and a labeled test set. | A full 500+ site sweep completes unattended in a set time; rescanning unchanged sites gives identical results; issues open and close across runs. |
| **M3 Dashboard** | Portfolio, Sites, Site detail, Issues, Cookies, Runs, Needs attention. **Exports: site report (PDF/CSV), issue report, table CSV, stable links.** Privacy-only removal. | The privacy team can answer "which sites need help" and "which issues span sites" without help, and can send a site owner a report they understand. |
| **M4 Hardening + AWS** | Serverless AWS deployment (§3) with CDK, in the steps C0–C5 of [`SCANNERS.md`](SCANNERS.md) §8: hub stack in us-east-1, scanner stacks (EU, US-CA, US East), Fargate Spot workers, DynamoDB/S3 store, dispatcher and ingest. TID/Okta sign-in and roles (Viewer, Privacy, Admin), rule-set versioning UI, extra jurisdictions as the Privacy team defines them. | Production on AWS, with CloudWatch alarms (egress mismatch, dead-letter queue, failure and blocked rates) and an AWS Budgets alert. |

**Not in Phase 1:** owner routing, accept-risk/exceptions, disputes,
notifications (email/Teams/Slack), ticketing integration, proxies, and model
features (until a vendor is approved).

### Phase 2+ — future (not scheduled)

Smaller feature ideas, with what exists to build on and the open questions, are in
[`IDEAS.md`](IDEAS.md): a scheduled recheck of the dead list, and Jira tickets for
non-compliant sites.

- **OneTrust API import** (§4.2).
- **Privacy team rule review:** align the check catalog and severities
  with Trimble's cookie policy (§6.3).
- *(AWS deployment moved into Phase 1 M4, §3, once the account setup is known.)*

- **Owner workflow** (§6.5a): owners loaded or assigned, "My sites / My
  issues", accept risk with review dates, mark remediated with automatic
  re-verify, and dispute → Privacy removes. Privacy oversight and revocation.
- **Notifications:** new-issue and digest emails to owners and the Privacy
  team (e.g. Amazon SES).
- **Ticketing:** Jira tickets for non-compliant sites, to the site owner and marketing ([`IDEAS.md`](IDEAS.md) §2). ServiceNow as an alternative.
- **Proxies** for sites that block cloud IPs, if the blocked rate from M0
  justifies it.
- **Model features,** once a vendor is approved (§6.6).
- **More jurisdictions,** as the Privacy team defines them.

---

## 11. Risks

- **Bot protection** blocks the scanner on some properties, and allowlisting
  is unlikely for most. Mitigation: a realistic browser profile, the
  per-site escalation ladder (§5.5), and reporting blocked sites as
  `SCAN_BLOCKED` (never as compliant) in the admin list. With no proxies,
  some sites may stay unscannable. M0 measures how many, so the
  proxy question can be revisited with data.
- **Banner interaction is brittle** on custom or non-OneTrust CMPs.
  Mitigation: OneTrust's stable IDs (`#onetrust-reject-all-handler`,
  `#onetrust-accept-btn-handler`) cover most sites, with a configurable
  per-site selector override for the rest.
- **Flaky results** (timing-dependent tags). Mitigation: settle time, and a
  confirm-on-rescan rule before an issue goes Critical.
- **Model answers arrive late.** Batching means a classification can take
  up to a day. Mitigation: items show *model pending* and are never treated
  as compliant while they wait; rescoring applies the answer without a rescan.
- **Model false positives count by default.** Model-assessed findings flag
  sites until someone removes them. Mitigation: a "model-assessed" label, a
  queue in "Needs attention", fingerprint-based removal so the same banner
  isn't re-flagged, and a labeled test set to measure the false-positive
  rate before a model goes live.
- **AWS IP geolocation.** `us-west-1` IPs may not geolocate to California in
  every CMP's database. Mitigation: the cloud spike (§3b) checks this; every
  worker runs the egress check and stops on a mismatch; the OneTrust
  override cross-checks OneTrust sites; `GEO_METHOD_DISAGREE` flags
  mismatches.
- **Spot capacity or interruptions** slow a sweep. Mitigation: idempotent
  jobs with retry, and an on-demand fallback in the capacity provider
  strategy (§3.2).
- **Cloud IPs blocked more often than VPN IPs.** Mitigation: measure in the
  cloud spike; allowlisting via an optional fixed-IP egress (§3.6); local
  VPN scans remain available for sites that only block datacenter IPs.
- **False authority.** The report states technical findings. Legal
  interpretation stays with the Privacy team.

---

## 12. Open questions

**Answered so far:**

| Topic | Answer |
|---|---|
| Scale | 500+ sites |
| OneTrust share | ~10%; API credentials available |
| Geo method | Both (real egress primary) |
| AI | No Gemini; assist only; must be repeatable |
| Import sources | Phase 1: XLSX and CSV, deduplicated. OneTrust API in Phase 2 |
| First scans | `trimble.com` hosts only; `trimble.com` and `www.trimble.com` required |
| Where it runs | Locally, on a machine in Texas; California and EU (Germany) via VPN |
| Site list source | The OneTrust website export |
| Non-production / archived hosts | Scan if live |
| Non-Trimble rows | Remove from the list (also dropped from the trial list) |
| Trial list | 21 sites: the product owner's 19 plus `trimble.com` and `www.trimble.com` |
| AWS setup | Unsure; deferred |
| Starting rule set | Privacy review in Phase 2; Phase 1 uses the initial catalog |
| Should non-OneTrust sites be on OneTrust? | Irrelevant to the assessment |
| Page coverage | Short crawl, strict same-hostname scope |
| Domains | Many domains |
| Allowlisting / analytics filtering | Possible in some cases, unlikely in most |
| Proxies | Not for now; unscannable sites are flagged to admins |
| Model banner findings | Flag automatically; only the Privacy team can remove |
| Rules owner | Privacy team |
| Sign-in | Okta (v0.20) |
| Workflow / notifications | Phase 1: dashboard only; the Privacy team sends owners what they need. Owner workflow in a later phase |
| Risk exceptions | None in Phase 1 |
| Who can remove findings? | Only the Privacy team |
| Owner data | None in the spreadsheet yet |
| Crawl size | Configurable; 10 pages to start |
| Scan frequency | Based on per-site cost (§5.7) |
| Hosting | AWS |
| Texas | Dropped from planning; it was only the trial machine's location. The US baseline comes from us-east-1 |
| Hub and scanners | Hub (dashboard, API) in US East with a scanner there; scanners in the EU and California. The hub sends each scan with its site list; scanners store nothing and report back |
| Retention | Indefinite |

**Still open**, grouped by when the answer is needed:

*To start the M0 spike*

1. *(Answered in v0.18: Texas is dropped from planning; see the table above.)*
2. **The other sites:** the OneTrust export has 184 rows, and the design
   was sized for 500+. Where will the sites that aren't in OneTrust come
   from, and when?

*Before AI features and full sweeps (M2)*

3. ⚠ **Model vendor — UNRESOLVED; awaiting answer.** Which model provider
   (if any) is approved? On AWS, Amazon Bedrock is the obvious route. Model
   features stay off until this is answered. No keys exist today. Because
   every call is batched (§6.6a), the answer should also settle which batch
   route is used: Anthropic's Message Batches (Claude API or Claude Platform
   on AWS) or Bedrock's batch inference jobs.
4. **Consent-log pollution:** do the OneTrust admins mind each scan's
   Accept/Reject clicks being recorded as consent receipts (§5.5)?
5. **Analytics heads-up:** who tells site/analytics teams to expect about
    80–100 scanner pageviews per site per scan, and the marker header they
    can filter on (§5.5)?

*Before AWS / hardening (later)*

6. **AWS account:** unsure; needed before the AWS move. The hub region is
    now **us-east-1** (v0.17), with scanners in eu-central-1 and us-west-1;
    the scanner decisions are listed in [`SCANNERS.md`](SCANNERS.md) §10. Does
    Trimble mandate CDK or Terraform? (The design assumes CDK, in TypeScript.)
    Must EU evidence stay in the EU (§3.5)?
7. *(Answered in v0.20: **Okta**. Roles come from an Okta groups claim; DEPLOYMENT.md §7.3.)*

*Unknown for now (defaults in place)*

8. **Next jurisdictions:** the design ships **EU** and **US-CA**.
9. **EU granularity:** "EU" is any EU/EEA country the VPN exit geolocates to, with Germany preferred (`de-DE` locale).

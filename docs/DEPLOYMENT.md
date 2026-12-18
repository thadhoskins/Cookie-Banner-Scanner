# Deploying the Cookie Compliance Monitor to AWS

This guide takes you from an empty AWS account to a running monitor:
- the dashboard in us-east-1, behind company sign-in;
- three scanners, one per location: the US baseline in us-east-1, California in us-west-1 and the EU in eu-central-1.

It also covers day-to-day operation, updates, costs, teardown and troubleshooting.

- [SCANNERS.md](SCANNERS.md) explains how the hub and scanners talk to each other.
- [DESIGN.md](DESIGN.md) explains what is checked and why.
- The [README](../README.md) covers running everything on one machine.

Commands are written for PowerShell on Windows. They work the same in bash unless a bash form is shown. Run them from the repository root.

## Contents

1. [What gets deployed](#1-what-gets-deployed)
2. [Before you start](#2-before-you-start)
3. [The settings file](#3-the-settings-file)
4. [Prepare the AWS account](#4-prepare-the-aws-account)
5. [Build](#5-build)
6. [The scanner image](#6-the-scanner-image)
7. [Deploy](#7-deploy)
8. [Custom domain](#8-custom-domain)
9. [First data](#9-first-data)
10. [Smoke test](#10-smoke-test)
11. [Running scans](#11-running-scans)
12. [Operations and monitoring](#12-operations-and-monitoring)
13. [Updates](#13-updates)
14. [Security](#14-security)
15. [Backup, retention and restore](#15-backup-retention-and-restore)
16. [Costs](#16-costs)
17. [Teardown](#17-teardown)
18. [Troubleshooting](#18-troubleshooting)
19. [Reference](#19-reference)

---

## 1. What gets deployed

```
                         Company IdP (TID or Okta)
                                   ▲  sign-in (OIDC)
 Browser ──HTTPS──► CloudFront ────┤
                    │   /          └─► S3: dashboard files
                    │   /api/* /auth/* /evidence/*
                    ▼
               API Gateway (HTTP API) ──► Lambda "api" ─┐
                                                        │   EFS volume (the data: sites, runs, scans,
   EventBridge Scheduler ──► Lambda "tasks" ────────────┼── latest results, site health), mounted at /mnt/data
                                                        │
   SQS scan-reports ───────► Lambda "ingest" ───────────┘
        ▲                                                   S3 hub bucket: results/, evidence/ (screenshots),
        │ reports                                           control/ (run state the scanners read)
        │                                                         ▲
 ┌──────┴───────────── each scanner region ─────────────┐         │ results, screenshots
 │ SQS FIFO jobs + now queues ──► ECS Fargate tasks ────┼─────────┘
 │   (from the hub)               (Chromium, Spot)      │
 │ dead-letter queue ──► Lambda "dlq-forwarder"         │
 │ SSM parameter: the scanner's resource list           │
 └──────────────────────────────────────────────────────┘
```

**The hub stack (`Ccm-<env>-Hub`, us-east-1):**

| Resource | Name | Purpose |
|---|---|---|
| CloudFront distribution | `ccm-<env> dashboard` | One address for the dashboard and the API. Adds security headers. |
| S3 bucket (site) | generated | The built dashboard. Private, read through CloudFront Origin Access Control. |
| HTTP API | `ccm-<env>-api` | Passes `/api/*`, `/auth/*` and `/evidence/*` to the api function. |
| Lambda `ccm-<env>-api` | | The dashboard API (Express) and sign-in. 29 s timeout. |
| Lambda `ccm-<env>-tasks` | | Scheduled sweeps, the reachability check, data import and export. 15 min timeout. |
| Lambda `ccm-<env>-ingest` | | Applies scanner reports from the reports queue, at most 2 at a time. |
| EFS file system | generated | The data directory. Daily AWS Backup. Retained if the stack is deleted. |
| VPC | 2 AZs, public and private subnets | The functions run in private subnets to reach EFS. They go out through a NAT for the IdP and AWS APIs. S3 traffic uses a free gateway endpoint. |
| NAT | t4g.nano instance (default) or NAT gateway | Outbound internet for the functions. |
| S3 bucket (hub) | `ccm-<env>-hub-<account>` | Scan results, screenshots, run control, data import and export. Retained if the stack is deleted. |
| SQS | `ccm-<env>-scan-reports` and `-dlq` | Reports from every scanner. A report that fails 5 times goes to the dead-letter queue. |
| Secrets Manager | `ccm-<env>/oidc` | `clientSecret` (from the IdP) and `sessionSecret` (generated). |
| EventBridge Scheduler | `ccm-<env>-sweep` | The weekly full sweep. Optional. |
| SNS topic | `ccm-<env>-alerts` | Alarm emails. |
| CloudWatch alarms | 5 | Reports dead-lettered, report backlog, errors in each function. |
| AWS Budget | `ccm-<env>-monthly` | Emails at 80% of actual spend and 100% of forecast. Optional. |

**A scanner stack (`Ccm-<env>-Scanner-<id>`, one per region):**

| Resource | Name | Purpose |
|---|---|---|
| SQS FIFO | `ccm-<env>-<id>-jobs.fifo` and `ccm-<env>-<id>-now.fifo` | Scan jobs from the hub. `now` is for one-site and ad hoc scans and is read first. |
| SQS FIFO | `ccm-<env>-<id>-jobs-dlq.fifo` | A job that crashed its task 3 times. |
| ECS cluster | `ccm-<env>-<id>` | Fargate and Fargate Spot capacity providers. |
| Task definition | `ccm-<env>-scanner-<id>` | arm64, 2 vCPU, 4 GB, 3 browsers. |
| IAM roles | `ccm-<env>-<id>-scanner-task`, `-scanner-exec` | The task role: read its own queues, send reports, write its own results. |
| VPC | 2 AZs, public subnets only | No NAT and no inbound rules. Tasks get a public IP, so their traffic leaves from the region. |
| Lambda | dlq-forwarder (role `ccm-<env>-<id>-dlq-forwarder`) | Reports dead-lettered jobs to the hub as failed. |
| SSM parameter | `/ccm-<env>/scanners/<id>` | Queue URLs, cluster, subnets and security group, read by the hub. |
| Log group | `/ccm-<env>/scanner/<id>` | Scanner logs, kept for 1 month. |
| Alarms and SNS | `ccm-<env>-<id>-alerts` | Dead-lettered jobs; failed location check. |

**Names are fixed in advance**, built from `env`, the account id and the scanner id. So the hub and scanner stacks need no cross-stack references, and you can deploy, update or remove a scanner without touching the hub. Deploy the hub first.

**Data stays in two places:**
- the EFS volume holds the JSON files the dashboard reads; the layout is the same as `data/` locally;
- the hub bucket holds full scan reports and screenshots.

Nothing is stored in the scanner regions except queued jobs, for up to 4 days.

---

## 2. Before you start

### 2.1 People and access

| What | Who | Needed for |
|---|---|---|
| An AWS account for the monitor (one per environment is best: `dev`, `prod`) | Cloud team | Everything |
| Access to that account with enough rights to bootstrap CDK and create IAM roles. An IAM Identity Center permission set with AdministratorAccess is simplest for the first deploy. | Cloud team | §4, §7 |
| An OIDC application in the company IdP (Trimble Identity or Okta), with group claims | IdP team | §7.3 |
| Two IdP groups: viewers and admins (names are up to you) | IdP team or Privacy team | §3 |
| An email address or distribution list for alarms and budget alerts | Privacy or operations | §3 |
| Optional: a DNS name and a certificate for it | DNS team | §8 |

### 2.2 Tools on the machine you deploy from

| Tool | Version | Check |
|---|---|---|
| Node.js | 22 or later (24 works) | `node --version` |
| npm | comes with Node | `npm --version` |
| Git | any | `git --version` |
| AWS CLI | v2 | `aws --version` |
| Docker Desktop | any recent | `docker version`. Needed only if CDK builds the scanner image (§6.1). |

Install the project's packages once:

```powershell
npm ci
```

The CDK CLI is a dev dependency, so `npm run cdk -- <command>` uses the pinned version. You don't need a global install.

### 2.3 AWS credentials

With IAM Identity Center (SSO):

```powershell
aws configure sso --profile ccm-dev
aws sso login --profile ccm-dev
$env:AWS_PROFILE = "ccm-dev"
aws sts get-caller-identity
```

In bash, set the profile with `export AWS_PROFILE=ccm-dev`.

Every command below uses `AWS_PROFILE`. `get-caller-identity` must show the monitor's account id.

---

## 3. The settings file

Each environment has one settings file, `infra/environments/<env>.json`. Only `example.json` is in git; the real files are git-ignored, because they hold the account id and the IdP client id. Start from the example:

```powershell
Copy-Item infra/environments/example.json infra/environments/dev.json
```

Then edit `dev.json`:

```json
{
  "env": "dev",
  "account": "123456789012",
  "hubRegion": "us-east-1",
  "domain": null,
  "oidc": {
    "issuer": "https://idp.example.com/oauth2/default",
    "clientId": "replace-with-client-id",
    "scopes": "openid profile email groups",
    "groupsClaim": "groups",
    "viewerGroups": ["cookie-monitor-viewers", "cookie-monitor-admins"],
    "adminGroups": ["cookie-monitor-admins"]
  },
  "scanners": [
    { "id": "us", "passId": "us", "region": "us-east-1", "maxTasks": 4 },
    { "id": "ca", "passId": "california", "region": "us-west-1", "maxTasks": 4 },
    { "id": "eu", "passId": "eu", "region": "eu-central-1", "maxTasks": 4 }
  ],
  "homePass": "us",
  "schedule": { "sweep": "cron(17 3 ? * MON *)", "timezone": "America/Chicago" },
  "nat": "instance",
  "alertEmail": "privacy-ops@example.com",
  "budgetUsd": 75
}
```

**Top-level settings:**

| Field | Required | Meaning |
|---|---|---|
| `env` | yes | Environment name. 2–12 lowercase letters or digits, starting with a letter. It is part of every resource name (`ccm-<env>-…`) and of the stack names (`Ccm-<env>-…`). |
| `account` | yes | The 12-digit AWS account id. The stacks deploy only to this account. |
| `hubRegion` | yes | The hub's region. Use `us-east-1`. |
| `domain` | no | `null`, or `{ "name": "monitor.example.com", "certificateArn": "arn:aws:acm:us-east-1:…" }`. Without it, the dashboard is served at its CloudFront address. See §8. |
| `oidc` | yes | Sign-in settings; see the next table. |
| `scanners` | yes | One entry per location; see "Each scanner" below. |
| `homePass` | no | The location used for "Scan this site", rechecks of dead sites and other one-site scans. Default `us`. It needs a scanner. |
| `schedule` | no | The full sweep: an [EventBridge Scheduler expression](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html) and an IANA time zone. `null` for no schedule. The default runs Mondays at 03:17 Central time, within a 30-minute flexible window. |
| `nat` | no | `instance` (default): a t4g.nano NAT instance, about $7 a month including its public IP, but a single instance that you look after. `gateway`: a managed NAT gateway, about $36 a month plus data, with nothing to maintain. |
| `alertEmail` | no | Gets alarm and budget emails. AWS sends one confirmation email per topic (hub and each scanner), and each must be confirmed. |
| `budgetUsd` | no | Monthly budget alert in USD. `0` or missing: no budget. Needs `alertEmail`. |
| `scannerImage` | no | A prebuilt scanner image URI with a tag (§6.2). Without it, CDK builds the image with Docker on deploy (§6.1). |
| `imageVersion` | no | A label recorded with every scan. Default: the current git commit. |
| `hubEnvironment` | no | Extra hub settings as `{ "NAME": "value" }`; see §19.1. Names the deployment sets itself are refused. |

**`oidc`:**

| Field | Meaning |
|---|---|
| `issuer` | The IdP's issuer URL, without `/.well-known/openid-configuration`. For Okta it is usually `https://<org>.okta.com/oauth2/default` or a custom authorization server; for TID, use the value the TID team gives you. |
| `clientId` | The client id of the application registered in §7.3. |
| `scopes` | Scopes requested at sign-in. Default `openid profile email groups`. Some IdPs put groups in the ID token without a `groups` scope; remove the scope if the IdP rejects it. |
| `groupsClaim` | The ID-token claim that lists the user's groups. Default `groups`. |
| `viewerGroups` | Members of these groups can sign in and read everything. If the list is empty, any signed-in user may read. |
| `adminGroups` | Members can also start, pause, resume and cancel scans, import site lists and run checks. Admins are viewers too. If the list is empty, nobody is an admin. |

**Each scanner:**

| Field | Default | Meaning |
|---|---|---|
| `id` | | Short id used in resource names: `us`, `ca`, `eu`. Never change it after deploying; a new id makes a new set of resources. |
| `passId` | | The location this scanner scans as: `us` (US baseline, any state except California), `california` or `eu`. Each location can have only one scanner. |
| `region` | | The AWS region. The scanner's public IP must geolocate to the location. It checks this before every batch of work (§12.4). Use `us-east-1` for `us`, `us-west-1` (N. California) for `california`, and an EU region such as `eu-central-1` (Frankfurt) for `eu`. |
| `maxTasks` | 4 | The most Fargate tasks the hub starts for this scanner at once. Each task scans `slots` sites in parallel. |
| `slots` | 3 | Browsers per task. |
| `cpu` / `memoryMiB` | 2048 / 4096 | Task size. Keep about 1.3 GB of memory per slot. |
| `spot` | true | Use Fargate Spot first (about 70% cheaper), and on-demand Fargate when Spot has no capacity. An interrupted job goes back on the queue and runs again. |
| `environment` | | Extra scanner settings as `{ "NAME": "value" }`; see §19.2. |

The settings are checked on every `cdk` command. A mistake stops the command with a list of what is wrong.

---

## 4. Prepare the AWS account

### 4.1 Regions

us-east-1, us-west-1 and eu-central-1 are enabled in every account by default. If you use an opt-in region (for example eu-south-1), enable it first under Account → AWS Regions.

### 4.2 Service quotas

New accounts often start with low limits. Check these in Service Quotas, in each region:

| Quota | Service | Needed | Why |
|---|---|---|---|
| Concurrent executions | Lambda (us-east-1) | 100 or more | Some new accounts start at 10. The API, ingest and tasks functions share it. |
| Fargate On-Demand vCPU resource count | ECS / Fargate (each scanner region) | `maxTasks × cpu/1024`, so 8 with the defaults | On-demand tasks and the Spot fallback. |
| Fargate Spot vCPU resource count | ECS / Fargate (each scanner region) | the same | Spot tasks. |

To see a quota:

```powershell
aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384 --region us-east-1
```

To request an increase, either use the console, or run:

```powershell
aws service-quotas request-service-quota-increase --service-code lambda --quota-code L-B99A9384 --desired-value 1000 --region us-east-1
```

### 4.3 Bootstrap CDK

CDK needs a bootstrap stack (an S3 bucket and an ECR repository for assets, and deploy roles) in every region you deploy to. Do this once per account:

```powershell
npm run cdk -- bootstrap aws://123456789012/us-east-1 aws://123456789012/us-west-1 aws://123456789012/eu-central-1 -c env=dev
```

`-c env=dev` is there because the CDK app runs even while bootstrapping: it reads the settings file and checks that `dist/` is built. So build first (§5). Use the same account id as in `dev.json`.

If the account has a CDK bootstrap with a custom qualifier, or one managed by a cloud team, use their bootstrap and say so in `cdk.json` (`"@aws-cdk/core:bootstrapQualifier"`). See the [CDK bootstrapping guide](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html).

### 4.4 Availability zones

The VPCs use two availability zones per region. CDK looks them up from the account on the first `synth` or `deploy`, which needs credentials, and writes them to `cdk.context.json`. That file is git-ignored because it holds the account id. Keep it on the deploy machine, so later deploys choose the same zones.

---

## 5. Build

Every deploy deploys what is in `dist/`:

```powershell
npm ci
npm test
npm run build:cloud
```

- `npm test` runs the unit tests: the protocol, hub, sign-in, infrastructure synth and data moves. It needs no AWS access. Run `npm run test:e2e` as well for the browser tests against local fixture sites.
- `npm run build:cloud` runs `npm run build` (the dashboard into `dist/`), then `npm run build:lambdas` (the function bundles into `dist/lambda/`).
  - The bundles are `api.mjs` (about 5 MB) and `lambdas.mjs` (about 3 MB), with the knowledge base in `dist/lambda/kb/`.
  - Playwright is not in the function bundles; only scanners run browsers.

If `dist/` is missing, the CDK app stops and tells you to run `npm run build:cloud`.

---

## 6. The scanner image

The scanners run `scanner.Dockerfile`:
- the worker and scan engine, bundled into one file;
- on Microsoft's Playwright image, which includes Chromium and its system libraries;
- for arm64 (Graviton), which Fargate prices about 20% below x86;
- as the image's non-root user.

The image is about 3.6 GB uncompressed. There are two ways to provide it.

### 6.1 Let CDK build it (simplest)

Leave `scannerImage` out of the settings. On `cdk deploy`, CDK builds the image with Docker and pushes it to the CDK asset repository in each scanner region.

- Docker Desktop must be running.
- On an x86 Windows PC, Docker Desktop builds arm64 through emulation. Expect 10–20 minutes the first time; later builds reuse cached layers.
- The build downloads from `registry.npmjs.org`, Docker Hub and `mcr.microsoft.com`.

**A company proxy that inspects TLS** makes `npm ci` inside the build fail with `SELF_SIGNED_CERT_IN_CHAIN`. Use §6.2 instead, from a machine or CI runner outside the proxy, or build with the proxy's root certificate as shown there.

### 6.2 Build it yourself and point the settings at it

Use this from CI, or when Docker on the deploy machine can't build arm64 or can't reach the registries.

**1. Create a repository** in each scanner region. Run this once:

```powershell
foreach ($r in "us-east-1","us-west-1","eu-central-1") { aws ecr create-repository --repository-name ccm/scanner --image-scanning-configuration scanOnPush=true --region $r }
```

**2. Build and push the image.** The tag is the git commit. The image is pushed to us-east-1 and copied to the other regions:

```powershell
$acct = "123456789012"; $tag = (git rev-parse --short HEAD)
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin "$acct.dkr.ecr.us-east-1.amazonaws.com"
docker buildx build --platform linux/arm64 -f scanner.Dockerfile --build-arg IMAGE_VERSION=$tag -t "$acct.dkr.ecr.us-east-1.amazonaws.com/ccm/scanner:$tag" --push .
```

To copy the image to the other regions, either set up ECR replication on the account (Private registry → Replication), or push the same build to each region with an extra `-t` per region (log in to each region first).

**3. Point the settings at it**, in `dev.json`:

```json
"scannerImage": "123456789012.dkr.ecr.us-east-1.amazonaws.com/ccm/scanner:abc1234",
"imageVersion": "abc1234"
```

One `scannerImage` is used for every scanner. Fargate can pull across regions with the managed execution role, but every task start then downloads the image across regions, which is slower and adds transfer charges. Replicate the image instead, and keep it in us-east-1 under the same name.

**Behind a TLS-inspecting proxy**, build with the proxy's root certificate.
- Copy `scanner.Dockerfile` to a file outside git.
- After each `FROM` line, add:
  ```dockerfile
  COPY --from=ca root-ca.crt /tmp/ca.crt
  ENV NODE_EXTRA_CA_CERTS=/tmp/ca.crt
  ```
- Build with `--build-context ca=<folder holding root-ca.crt>`.

Don't commit that file.

**The Playwright version:** the `FROM mcr.microsoft.com/playwright:v1.63.0-noble` tag must match the `playwright` version in `package-lock.json`. The build stops with a message if they differ. When you upgrade Playwright, change both.

---

## 7. Deploy

### 7.1 Check what will be created

```powershell
npm run cdk -- synth -c env=dev --quiet
npm run cdk -- diff -c env=dev
```

`synth` must finish without errors. There are four stacks: `Ccm-dev-Hub`, `Ccm-dev-Scanner-us`, `Ccm-dev-Scanner-ca` and `Ccm-dev-Scanner-eu`.

### 7.2 Deploy the hub

```powershell
npm run cdk -- deploy Ccm-dev-Hub -c env=dev --outputs-file cdk-outputs-dev.json
```

- CDK shows the IAM changes and asks you to confirm; answer `y`.
- The first deploy takes about 10–15 minutes, mostly for CloudFront.
- The outputs are printed and saved in `cdk-outputs-dev.json`. That file is git-ignored with the other `cdk-outputs*.json` files; don't commit it.

| Output | Use |
|---|---|
| `Url` | The dashboard address. Register `<Url>/auth/callback` with the IdP. |
| `CloudFrontDomain` | Where a custom domain's DNS record points (§8). |
| `HubBucketName` | `ccm-dev-hub-<account>`. |
| `ReportsQueueUrl` | The reports queue. |
| `OidcSecretArn` | The sign-in secret. |
| `ApiFunction`, `TasksFunction`, `IngestFunction` | `ccm-dev-api`, `ccm-dev-tasks`, `ccm-dev-ingest`. |

Confirm the alert subscription from the email AWS sends to `alertEmail`.

At this point the dashboard answers, but sign-in does not work yet.

### 7.3 Register the application with the IdP

Ask the IdP team for an OIDC application with:

| Setting | Value |
|---|---|
| Application type | Web application (confidential client, with a client secret) |
| Grant type | Authorization code. The monitor always sends PKCE (S256). |
| Sign-in redirect URI | `<Url>/auth/callback`, for example `https://d1234abcd.cloudfront.net/auth/callback` |
| Sign-out redirect URI | `<Url>/` |
| Client authentication | Client secret, sent as HTTP Basic (`client_secret_basic`) |
| Scopes | `openid profile email`, plus `groups` if the IdP needs it for group claims |
| ID token claims | `sub`, `name` (or `preferred_username`), `email`, and the user's groups in the claim named by `groupsClaim` |
| Assignments | The viewer and admin groups |

**Okta:**
- Create an "OIDC – Web Application" app integration.
- On the authorization server you use as `issuer`, add a `groups` claim to the ID token, with a filter that matches the monitor's groups (for example "starts with `cookie-monitor-`").
- Assign the groups to the app.

**Trimble Identity (TID):** ask the TID team for the issuer URL, and for how group or role membership is put in the ID token. Set `groupsClaim` to that claim's name.

You get back a **client id** and a **client secret**.

### 7.4 Finish the sign-in setup

**1. Put the client id in the settings and deploy the hub again.** This takes about a minute:

```powershell
# edit infra/environments/dev.json: oidc.clientId
npm run cdk -- deploy Ccm-dev-Hub -c env=dev --outputs-file cdk-outputs-dev.json
```

**2. Save the client secret in Secrets Manager:**

```powershell
npm run cloud -- secret --env dev
```

- It asks for the secret and doesn't show what you type.
- To pipe the secret in instead: `Get-Content secret.txt | npm run cloud -- secret --env dev`.
- The command keeps the generated `sessionSecret` and changes only `clientSecret`.
- Running functions pick up the new client secret the next time the IdP rejects the old one. You don't need to redeploy.

The secret is never written to the settings file, the repository or the CloudFormation template.

**3. Open `<Url>` and sign in.** The header shows your name, plus "· admin" if you are in an admin group.

### 7.5 Deploy the scanners

```powershell
npm run cdk -- deploy "Ccm-dev-Scanner-*" -c env=dev --concurrency 3
```

- Each scanner stack takes 3–5 minutes, plus the image build or push the first time (§6.1).
- Confirm each scanner's alert subscription email.
- You can also deploy one scanner at a time, for example `npm run cdk -- deploy Ccm-dev-Scanner-eu -c env=dev`.
- The hub already knows every scanner in the settings file. A scanner that isn't deployed yet shows "Not run yet" on the Scans page. Scans for it fail to start, with an error that names its missing SSM parameter.

**Deploy order** is always the hub first, then the scanners:
- The hub's permissions name the scanners' queues and roles in advance, so it can be deployed first.
- Scanners send reports to the hub's queue and write to its bucket, so those must exist before a scanner starts work.

**Later deploys of everything:** `npm run cdk -- deploy --all -c env=dev`. CDK deploys the stacks in parallel when it can; they don't depend on each other at deploy time.

---

## 8. Custom domain

Without `domain`, the dashboard lives at its CloudFront address, `https://dxxxx.cloudfront.net`. That works, but the address changes if the hub stack is ever recreated, and the IdP registration would change with it.

To use a name such as `cookie-monitor.<company domain>`:

1. **Request a certificate in us-east-1**, which CloudFront requires, whatever the hub region:
   ```powershell
   aws acm request-certificate --domain-name cookie-monitor.example.com --validation-method DNS --region us-east-1
   aws acm describe-certificate --certificate-arn <arn> --region us-east-1 --query "Certificate.DomainValidationOptions[0].ResourceRecord"
   ```
   Ask the DNS team to add the CNAME validation record shown. The certificate becomes "Issued" within minutes of that.
2. **Add the domain** to the settings:
   `"domain": { "name": "cookie-monitor.example.com", "certificateArn": "arn:aws:acm:us-east-1:…" }`
3. **Deploy the hub:**
   `npm run cdk -- deploy Ccm-dev-Hub -c env=dev --outputs-file cdk-outputs-dev.json`
4. **Point DNS at CloudFront.** Ask the DNS team for a CNAME from the name to the `CloudFrontDomain` output. In Route 53, use an alias A/AAAA record instead.
5. **Update the IdP application.** The sign-in redirect becomes `https://cookie-monitor.example.com/auth/callback` and the sign-out redirect `https://cookie-monitor.example.com/`. Remove the CloudFront ones once the domain works.

Sign-in checks the browser's `Origin` against the configured address. After a domain change, use the new address; requests that change data through the old CloudFront address are refused.

---

## 9. First data

A new environment has no sites. Either import the site list, or move your local trial data.

### 9.1 Import the site list (usual)

1. Sign in as an admin.
2. Open **Site list** → import.
3. Choose the CSV, check the preview (new, changed, duplicates), and apply it.

The import works the same as it does locally: the same CSV columns, and duplicates are removed by host. After it, **Scan the new sites** queues a scan of the new sites from every location.

### 9.2 Move local trial data to the cloud

To keep the history of a local trial:

```powershell
npm run cloud -- push-data --env dev --data ./data
```

What this does:

1. Copies screenshots (`data/evidence/…`) to `s3://ccm-dev-hub-<account>/evidence/…`, where the cloud dashboard serves them from.
2. Packs the rest of `data/` into one gzipped bundle and uploads it to `control/import/<time>.jsonl.gz`. The bundle holds sites, runs, scans, latest results, health and crawl lists; it leaves out locks and temp files.
3. Calls `ccm-dev-tasks` with `{"task":"import-data"}`, which:
   - writes the files onto the EFS volume;
   - reloads the cached latest results;
   - migrates data from before the US-baseline change (`texas` → `us`, `US-TX` → `US`).

Options:
- `--keep-existing`: don't overwrite files the hub already has (to merge).
- `--skip-evidence`: data only.

The data from a local trial was scanned from your own location, not from the cloud scanners. The next cloud sweep gives each site fresh results from each location.

Run it once, before the first cloud sweep. Running it later overwrites files with the same name, unless you pass `--keep-existing`.

---

## 10. Smoke test

Work through these checks after the first deploy, and after any change to the infrastructure.

1. **Sign-in is required.**
   ```powershell
   curl.exe -s -o NUL -w "%{http_code}`n" <Url>/api/meta
   ```
   It prints `401`. In bash, use `curl -s -o /dev/null -w "%{http_code}\n" <Url>/api/meta`.
2. **Sign-in works.** Open `<Url>` and sign in. The Overview loads, and your name is in the header.
3. **Roles work.**
   - A user in a viewer group can't start scans: the buttons are disabled with "Only admins can start scans".
   - A user in neither group is refused with a message to ask the Privacy team.
4. **The scanners are known.** The Scans page lists the three scanners. Each shows "Not run yet" until its first task runs.
5. **One-site scan.** On a site's page, click **Scan this site**. Within about a minute, a task starts in the `homePass` scanner's cluster; check the ECS console → cluster `ccm-dev-us` → Tasks.
   - The task's log in `/ccm-dev/scanner/us` shows:
     - `Location check passed: Location … matches US`;
     - a line per site;
     - `Scanner us exiting (idle) after 1 job(s).` about a minute after the queue empties.
   - The scan appears on the site's page, with screenshots.
6. **Every location.**
   1. On the Scans page, start a scan of one or two sites from all three locations.
   2. Each scanner shows a green "Location <country>-<region>" line.
   3. The run finishes with results per location.
7. **Alarms.** In CloudWatch → Alarms, the `Ccm-dev-*` alarms are "OK" or "Insufficient data", not "In alarm".
8. **Schedule.** In EventBridge → Scheduler → Schedules, `ccm-dev-sweep` is enabled with the expected next run.

---

## 11. Running scans

### 11.1 Ways to start a scan

| How | Who | What runs |
|---|---|---|
| Schedule (`schedule.sweep`) | automatic | Every active site marked as company-owned in the site list, from every location. Dead sites are left out; offline sites are included. |
| Scans page → scan form | admin | Chosen locations; all active sites, or only sites never scanned there; the page limit; and whether to rediscover pages. |
| Site list → **Scan the new sites** | admin | Sites added by the last import, from every location. |
| A site's page → **Scan this site** | admin | One site, from the `homePass` location, through the priority queue. |
| Unreachable → **Recheck dead sites** | admin | Dead sites, as one scan from the `homePass` location. A site that answers is live again. |
| Unreachable → **Check reachability** | admin | A quick HTTP check of every active site from the hub (no browser), in the background. |
| `npm run cloud -- sweep --env dev [--pass eu] [--new] [--pages 10]` | operator | The same as the schedule, from the command line. |

### 11.2 What happens

1. The hub creates one run per location. Runs started together share a batch.
2. It sends one job per site to each location's queue. Jobs for the same host are queued in order, so a host is never scanned twice at once in one location.
3. It starts up to `maxTasks` Fargate tasks: one per 30 jobs, minus tasks already running.
4. Each task checks that its public IP is in the right location, then takes jobs, scans with `slots` browsers in parallel, and writes results and screenshots to the hub bucket.
5. Ingest applies the reports to the data on EFS: latest results, site health, run progress. The dashboard shows progress as it happens.
6. A task exits after about a minute with an empty queue, so you pay only while scanning.

With the defaults (4 tasks of 3 browsers per location, 10 pages per site), a 500-site sweep takes a few hours per location. The locations run at the same time.

### 11.3 Pause, resume, cancel

On the Scans page, per run:

- **Pause:** scanners stop taking that run's jobs within about 30 seconds and drop the queued ones; scans already in progress finish. **Resume** sends the unfinished jobs again and starts tasks.
- **Cancel:** the same, and the run ends.
- If a scanner's location check fails, the hub pauses that scanner's running runs (§12.4).

Jobs expire 72 hours after they are sent (`JOB_TTL_HOURS`). A run that sat paused longer than that has its old jobs dropped; resuming sends new ones.

---

## 12. Operations and monitoring

### 12.1 Where to look

| What | Where |
|---|---|
| The API and sign-in | CloudWatch Logs, the log group of `ccm-<env>-api` |
| Scheduled sweeps, reachability, imports | the log group of `ccm-<env>-tasks` |
| Reports applied or refused | the log group of `ccm-<env>-ingest`. One JSON line per report: `{"msg":"report", …}`; `"bad report dropped"`; `"report failed, will retry"`. |
| A scanner's work | `/ccm-<env>/scanner/<id>` in the scanner's region: one stream per task, one line per site |
| Running scanner tasks | ECS → cluster `ccm-<env>-<id>` → Tasks |
| Queues | SQS in each region: messages visible and in flight on `-jobs.fifo` and `-now.fifo`; the dead-letter queues |
| Scanner status | the Scans page: last seen, egress location, tasks, jobs |

Function logs are kept for 3 months, scanner logs for 1 month.

### 12.2 Alarms

All alarms email `alertEmail`.

| Alarm | Means | Do |
|---|---|---|
| Hub `ReportsDlqAlarm` | Reports that ingest could not apply 5 times. | Read the ingest log for the error. Fix it (usually by deploying a fix), then move the messages back. See "Redrive" below. |
| Hub `ReportsBacklog` | A report has waited more than 15 minutes. | Ingest is failing or throttled. Check the ingest log and the Lambda concurrency quota. |
| Hub `IngestErrors`, `ApiErrors`, `TasksErrors` | Function errors. | Read the function's log. `TasksErrors` after a scheduled sweep means the sweep did not start. |
| Scanner `DlqAlarm` | A job crashed its task on all 3 tries, for example from out of memory on a very heavy site. The forwarder has already reported it to the hub as failed. | Look at the site. Consider more `memoryMiB` or fewer `slots`. Purge the dead-letter queue after looking. |
| Scanner `MismatchAlarm` | The scanner's public IP is not in its location. Its runs are paused. | See §12.4. |
| Budget | Spend reached 80% of actual, or 100% of forecast. | See §16. |

**Redrive** moves dead-lettered reports back onto the reports queue:

```powershell
$dlq = aws sqs get-queue-url --queue-name ccm-dev-scan-reports-dlq --region us-east-1 --query QueueUrl --output text
$arn = aws sqs get-queue-attributes --queue-url $dlq --attribute-names QueueArn --region us-east-1 --query Attributes.QueueArn --output text
aws sqs start-message-move-task --source-arn $arn --region us-east-1
```

### 12.3 Spot interruptions

Fargate Spot can stop a task with 2 minutes' notice. The worker hands its unfinished jobs back to the queue and exits. The jobs run again on another task, and each try counts toward the 3 allowed.

If Spot has no capacity, the hub starts on-demand tasks instead. To always use on-demand, for example during an audit window, set `"spot": false` on the scanner and deploy that scanner stack.

### 12.4 Location check failed

Every task checks its public IP's location before it takes work, using several geolocation services. The location must match the scanner's pass:
- `us`: the US, outside California;
- `california`: the US state of California;
- `eu`: an EU country.

If it doesn't match, the task:
- logs `Location check FAILED: <service> says <country-region>; this pass needs …`;
- reports a location mismatch to the hub, which pauses that scanner's running runs;
- exits with code 2, which triggers `MismatchAlarm`.

Causes and fixes:
- **A geolocation database moved AWS's IP range.** This happens occasionally, mostly for California: a us-west-1 IP may geolocate to another state.
  - Look at the log line to see which service said what.
  - If only one service disagrees, you can name the services to use with `EGRESS_SERVICES` in the scanner's `environment` (§19.2), then deploy and resume the paused runs.
- **The services could not be reached** ("Could not determine location"). Check the scanner's network; the task needs outbound HTTPS.
- **Don't** set `SKIP_EGRESS_CHECK`. The deployment refuses it, because results from the wrong place would be wrong.

### 12.5 Rescoring after a rules or knowledge-base change

The scoring rules and the cookie and tracker knowledge base (`kb/`) are bundled into both the hub functions and the scanner image.

After a rules change: deploy (§13), then rescore the stored scans without scanning again:

```powershell
npm run cloud -- rescore --env dev
```

New scans use the new rules once the scanner stacks are deployed with the new image.

### 12.6 Moving data out

```powershell
npm run cloud -- pull-data --env dev --out ./data-dev-copy
$env:DATA_DIR = "./data-dev-copy"; npm run dev
```

This copies the hub's data and screenshots to a local folder, which you can browse with the local dashboard. Use it for offline review, for audits, or as a copy before risky changes.

---

## 13. Updates

### 13.1 Code changes

```powershell
git pull
npm ci
npm test
npm run build:cloud
npm run cdk -- diff -c env=dev
npm run cdk -- deploy --all -c env=dev --outputs-file cdk-outputs-dev.json
```

- **Dashboard changes:** the hub stack uploads the new files and invalidates `index.html`. Other files have content-hashed names.
- **Function changes:** new code takes effect on the next request.
- **Scanner image changes:**
  - With §6.1, CDK builds and pushes a new image when the scanner code changes, and updates the task definition.
  - With §6.2, build and push a new tag, update `scannerImage` and `imageVersion`, then deploy the scanner stacks.
  - Running tasks finish with the old image; new tasks use the new one.
- **Order:**
  - Hub–scanner messages carry a protocol version. The hub reads every version listed in `SUPPORTED_VERSIONS` in `scanner/cloud/protocol.ts`; today that is version 1 only. A change that needs a new version adds it there, and is deployed to the hub before the scanners.
  - A message from an unsupported version is dropped and logged as "bad report dropped".
  - See [SCANNERS.md §3.7](SCANNERS.md).

Deploy at a quiet time, or pause running runs first. A deploy doesn't lose work: jobs wait in the queues.

### 13.2 Playwright and Chromium

1. Update `playwright` in `package.json`, then run `npm install`.
2. Change the `FROM mcr.microsoft.com/playwright:vX.Y.Z-noble` tag in `scanner.Dockerfile` to match.
3. Run `npm run test:e2e`.
4. Deploy the scanner stacks.

### 13.3 Adding, moving or removing a scanner

- **Add:** add an entry to `scanners`, then deploy the hub (so it knows the new scanner), then the new scanner stack.
- **Move a location to another region:** don't change `region` on an existing scanner. Add a new scanner with a new `id` and the same `passId`, after removing the old entry, because a location can have only one scanner. Deploy the hub and the new scanner, then destroy the old scanner stack.
- **Remove:** finish or cancel its runs. Remove the entry from `scanners`, deploy the hub, then run `npm run cdk -- destroy Ccm-dev-Scanner-<id> -c env=dev`. Destroy the scanner stack before you delete the settings entry, or keep a copy of the settings file to destroy it with later.

### 13.4 Rotating secrets

- **IdP client secret:** get a new secret from the IdP, then run `npm run cloud -- secret --env dev`. Sign-in uses it from the next attempt. Keep the old secret valid at the IdP until a sign-in has succeeded.
- **Session key:** `npm run cloud -- secret --env dev --rotate-session`.
  - The command still asks for the client secret, so type the current one.
  - Everyone has to sign in again once the functions restart. Running functions keep the old key until Lambda replaces them, usually within hours.
  - For an immediate cut-over, deploy the hub after rotating. A deploy replaces every running function.

---

## 14. Security

- **Sign-in:**
  - The hub uses the OIDC authorization code flow with PKCE and verifies the ID token against the IdP's keys, issuer, audience and nonce.
  - The session is an HMAC-signed cookie, `ccm_session`: HttpOnly, Secure, SameSite=Lax, 8 hours (`SESSION_HOURS`).
  - Every `/api` and `/evidence` request needs a session.
  - Requests that change data need the admin role, and an `Origin` that matches the dashboard's address.
  - In cloud mode, the API refuses to run without sign-in configured.
- **Screenshots** are served through short-lived (5-minute) pre-signed S3 links, after the sign-in check. The bucket is private and has no public access.
- **Least privilege between stacks:**
  - A scanner's task role can read only its own queues and send to the hub's reports queue.
  - In the hub bucket, it can write only under `results/*-<its location>/` and `evidence/*-<its location>/`, and read `control/runs/`.
  - Ingest refuses reports for a scanner unless SQS shows they were sent by that scanner's roles.
  - The hub can start tasks only from the scanner task definitions, and can pass only the scanner roles.
- **Network:**
  - Scanner tasks have no inbound rules.
  - The hub functions sit in private subnets; their only inbound path is through API Gateway and Lambda.
  - All queues and buckets require TLS.
- **Data:**
  - Cookie values are never stored, only their shape and a hash.
  - Network traffic is not recorded (no HAR files).
  - Jobs carry only the site's id, URL and settings, not its owners or organization.
  - Data at rest is encrypted: S3, EFS and SQS with AWS-managed keys.
- **Secrets** live only in Secrets Manager (`ccm-<env>/oidc`). The settings file holds the client id, which is not a secret.
- **Robots and bot controls:** the scanner identifies itself with a marker header (`SCANNER_MARKER_HEADER`) and never solves CAPTCHAs. Ignoring robots.txt applies only to sites marked as company-owned in the site list.

---

## 15. Backup, retention and restore

| Data | Where | Kept | Backup |
|---|---|---|---|
| Sites, runs, scans, latest results, health | EFS | Indefinitely. Files untouched for 30 days move to EFS Infrequent Access, which is cheaper, with no change in behaviour. | AWS Backup daily, kept 35 days (EFS automatic backups) |
| Full scan reports | hub bucket `results/` | Indefinitely | None by default. See below. |
| Screenshots | hub bucket `evidence/` | Indefinitely | None by default. |
| Run control, imports and exports | hub bucket `control/` | Indefinitely. Delete old `control/import/` and `control/export/` bundles when done. | — |
| Logs | CloudWatch | 3 months (functions), 1 month (scanners) | — |

- **Deleting the hub stack keeps** the EFS file system and the hub bucket (`RemovalPolicy.RETAIN`), so data can't be lost by accident. See §17.
- **Copies off AWS:** `npm run cloud -- pull-data` (§12.6) produces a complete local copy that the local dashboard can open.
- **Versioning or replication of the bucket:** if the Privacy team needs either, turn on S3 versioning or cross-region replication for `ccm-<env>-hub-<account>` in the console. Both add storage cost.

**Restore EFS from a backup:**
1. In AWS Backup → Protected resources, choose the file system and a recovery point.
2. Restore it to a new directory on the same file system. AWS restores into `aws-backup-restore_<time>/`.
3. Copy the files back over `/mnt/data`, using a temporary EC2 instance or a Lambda that mounts the volume.

Simpler, if you have a recent `pull-data` copy:
```powershell
npm run cloud -- push-data --env dev --data ./data-dev-copy
```

---

## 16. Costs

These are estimates for planning only, at us-east-1 list prices in late 2026. Check them with the [AWS Pricing Calculator](https://calculator.aws/) and the budget alert.

They assume 500 sites, three locations, a weekly full sweep, 10 pages per site and the default task size.

| Item | Monthly | Notes |
|---|---|---|
| NAT instance (t4g.nano), its disk and its public IPv4 address | ~$7 | `nat: gateway` instead: ~$36 plus $0.045/GB processed |
| Lambda (api, tasks, ingest) | ~$1–5 | Mostly ingest during sweeps, plus dashboard use |
| API Gateway, CloudFront | < $2 | Low traffic; CloudFront is mostly within the free tier |
| EFS | ~$1–3 | A few GB of JSON, growing slowly. Infrequent Access after 30 days. |
| S3: results and screenshots | ~$1–2, rising about $1 a year | Roughly 1–2 GB per sweep across locations |
| Fargate (scanners) | ~$5–15 | Roughly 6–10 task-hours per location per sweep. At about $0.03/hour on Spot arm64 ($0.08 on-demand), that is about $0.20–$0.80 per location per sweep. Public IPv4 addresses add $0.005 per task-hour. |
| SQS, SSM, Scheduler | < $1 | |
| Secrets Manager | $0.40 | |
| CloudWatch logs and alarms | ~$2–4 | 11 alarms (5 hub, 2 per scanner) at $0.10 each, plus log ingestion |
| **Total** | **roughly $20–40** | About $10 of it is the idle floor (NAT, secret, alarms) |

What drives the cost up:
- the NAT gateway;
- more frequent sweeps, more pages, or more sites;
- on-demand tasks instead of Spot;
- keeping many screenshots.

Ad hoc one-site scans cost cents.

---

## 17. Teardown

1. Cancel any running runs from the dashboard.
2. Destroy the scanners, then the hub:
   ```powershell
   npm run cdk -- destroy "Ccm-dev-Scanner-*" -c env=dev
   npm run cdk -- destroy Ccm-dev-Hub -c env=dev
   ```
   These delete everything except the retained data: the EFS file system, the hub bucket and the EFS backups.
3. Keep a copy first, if you want one: `npm run cloud -- pull-data --env dev` (before step 2).
4. To delete the data as well, once the Privacy team agrees:
   - Empty and delete the bucket:
     ```powershell
     aws s3 rb s3://ccm-dev-hub-<account> --force
     ```
     If versioning was turned on, delete the object versions in the console.
   - Delete the EFS file system: EFS console → File systems, the one tagged `app=cookie-compliance-monitor`, `env=dev`.
   - Delete its recovery points in AWS Backup.
   - Delete the secret, if it is still there:
     ```powershell
     aws secretsmanager delete-secret --secret-id ccm-dev/oidc --region us-east-1
     ```
   - If you used §6.2, delete the ECR repositories.
5. Remove the IdP application, and the DNS records if you added any.
6. Optional: delete the CDK bootstrap stacks (`CDKToolkit`) in each region, if nothing else in the account uses them.

---

## 18. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `cdk synth` says "Need to perform AWS calls … no credentials" | No AWS credentials for the AZ lookup (§4.4) | `aws sso login`, and set `AWS_PROFILE` |
| `cdk` says "No settings for "dev"" | Missing settings file | §3 |
| `cdk` says "Deployment settings are not valid" | A mistake in the settings file | Fix the listed fields |
| `cdk` says "dist/… is missing" | Not built | `npm run build:cloud` |
| `cdk deploy` says "… is not bootstrapped" or "SSM parameter /cdk-bootstrap/… not found" | A region is not bootstrapped | §4.3, for every region in the settings |
| Image build fails with `SELF_SIGNED_CERT_IN_CHAIN` | A company TLS-inspecting proxy | §6.2 (build outside the proxy or with its root CA) |
| Image build fails with `exec format error` | Building arm64 on x86 without emulation | Install the arm64 emulator (`docker run --privileged --rm tonistiigi/binfmt --install arm64`), or build in CI on an arm64 runner (§6.2). Docker Desktop includes it. |
| Build stops with "package-lock.json has playwright X" | The Dockerfile `FROM` tag doesn't match the Playwright version | §13.2 |
| The dashboard says "Sign-in is not configured" (503) | The api function can't read the OIDC settings | Check the api function's log for the error (secret not readable, or a missing value) |
| The IdP says "redirect_uri mismatch" | The redirect registered at the IdP isn't `<Url>/auth/callback` exactly | §7.3. Use the address in the browser, including any custom domain. |
| The IdP shows an error about the client, or sign-in fails with "did not return an ID token (invalid_client)" | Client id or secret is wrong | Check `oidc.clientId`, deploy the hub, then run `npm run cloud -- secret` again |
| "Your account is signed in but is not in a group…" | Not in `viewerGroups`, or groups are not in the ID token | Check `groupsClaim` and the IdP's claim setup. To see the claim's contents, decode an ID token from the IdP's token preview. |
| A signed-in user has no admin buttons | Not in `adminGroups`, or `adminGroups` is empty | §3 |
| "Request from another site refused" (403) on changes | The dashboard was opened through another address than `PUBLIC_URL` | Use the configured address (§8) |
| Sign-out shows an IdP error page | Some IdPs want an `id_token_hint` for sign-out | The monitor's session has already ended. Close the tab, or sign out at the IdP. |
| A scan never starts; the run says "Could not start scanner tasks: …" | Fargate quota, a scanner stack not deployed, or no Spot and on-demand capacity | Check the tasks or api log for the ECS error, and §4.2 |
| Tasks start but stop at once | The image can't be pulled, or a setting is missing | ECS → the stopped task → "Stopped reason" and the log stream. Exit code 64: a required setting is missing. |
| Tasks exit with code 2 and the runs pause | Location check failed | §12.4 |
| A scanner shows "Not run yet" after scanning | No task has run yet, or its reports are refused | The ingest log: "bad report dropped" with a sender error means the task role name doesn't match the settings (an `id` changed). Deploy the hub. |
| Results arrive late, or the dashboard lags behind the scanner log | Ingest is throttled | `ReportsBacklog` alarm; the Lambda concurrency quota (§4.2) |
| The dashboard is slow on first load after a quiet period | Lambda cold start in a VPC (1–3 s) | Expected. It is fast after the first request. |
| `npm run cloud -- push-data` times out | A very large data folder | Run it again with `--keep-existing`, or `--skip-evidence` and copy screenshots with `aws s3 sync data/evidence s3://ccm-dev-hub-<account>/evidence` |
| Destroying the hub stack fails on the VPC | ENIs left behind by the functions take a few minutes to release | Wait 10–20 minutes and run destroy again |

---

## 19. Reference

### 19.1 Hub settings (function environment)

These are set by the hub stack:
- `SCANNER_MODE=cloud`, `DATA_DIR=/mnt/data`;
- `HUB_BUCKET`, `SCANNERS` (each scanner's id, location, region, task limits and SSM parameter name);
- `HOME_PASS`, `PUBLIC_URL`;
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM`, `VIEWER_GROUPS`, `ADMIN_GROUPS`, `OIDC_SECRET_ARN`;
- `TASKS_FUNCTION_NAME` (api only), `SCANNER_ROLES` (ingest only).

You can add or override these through `hubEnvironment`:

| Name | Default | Meaning |
|---|---|---|
| `STATUS_MODE` | `all` | `confirmed`: count only confirmed findings in site status by default. |
| `DEAD_AFTER_FAILURES` | 3 | Failures before a site is marked dead… |
| `DEAD_AFTER_DAYS` | 2 | …spread over at least this many days. |
| `OFFLINE_AFTER_FAILURES` | 3 | Failures in a row before a site counts as offline. |
| `JOB_TTL_HOURS` | 72 | Jobs expire this long after they are sent. |
| `DARK_PATTERN_CHECKS` | `true` | Banner design checks. Sent with each job, so set it here, not on the scanners. |
| `LINK_CHECKS` | `true` | Privacy and cookie policy link checks. Sent with each job. |
| `QUICK_CHECK` | `true` | A fast HTTP check before starting a browser, so dead sites are skipped cheaply. Sent with each job. |
| `SESSION_HOURS` | 8 | Sign-in session length. |
| `QUICK_CHECK_TIMEOUT_MS` | 12000 | Reachability check: timeout per site. |
| `QUICK_CHECK_CONCURRENCY` | 16 | Reachability check: sites at once. |
| `INVENTORY_ALWAYS_INCLUDE` | `trimble.com,www.trimble.com` | Hosts always kept by inventory filters. |

### 19.2 Scanner settings (task environment)

These are set by the scanner stack: `SCANNER_ID`, `SCANNER_PASS`, `SCANNER_SLOTS`, `SCANNER_MAX_RECEIVES`, `JOBS_QUEUE_URL`, `NOW_QUEUE_URL`, `REPORTS_QUEUE_URL`, `HUB_BUCKET`, `HUB_REGION`, `IMAGE_VERSION` and `SCAN_CONCURRENCY`.

You can add these through a scanner's `environment`:

| Name | Default | Meaning |
|---|---|---|
| `NAV_TIMEOUT_MS` | 45000 | Page load timeout. |
| `SETTLE_MS` | 3000 | Wait after load before reading cookies and the banner. |
| `MAX_PAGES` | 10 | Pages per site when a scan was started without a page count. |
| `SCANNER_MARKER_HEADER` | `true` | Send the header that identifies the scanner. |
| `EGRESS_SERVICES` | built in | The geolocation services used for the location check, comma-separated. |
| `OT_CDN_HOSTS`, `OT_GEO_HOSTS` | | Extra OneTrust script and geolocation hosts. |
| `TRACKER_HOSTS_EXTRA` | | Extra tracker hosts, comma-separated. |
| `CHROMIUM_EXTRA_ARGS` | | Extra Chromium flags. |
| `SCANNER_IDLE_EXIT_SECONDS` | 60 | How long a task waits on an empty queue before exiting. |
| `SCANNER_WAIT_SECONDS` | 10 | SQS long-poll wait. |
| `SCANNER_VISIBILITY_SECONDS` / `SCANNER_EXTEND_EVERY_SECONDS` | 900 / 120 | How long a job stays hidden from other tasks, and how often a running scan extends that. |
| `SCANNER_RETRY_AFTER_SECONDS` | 60 | Delay before a failed try runs again. |
| `SCANNER_CONTROL_CACHE_SECONDS` | 30 | How often a task rereads a run's pause or cancel state. |

### 19.3 Commands

| Command | Does |
|---|---|
| `npm test` / `npm run test:e2e` / `npm run test:infra` | Unit tests / browser tests / infrastructure synth tests only |
| `npm run build:cloud` | Dashboard and function bundles into `dist/` |
| `npm run cdk -- synth\|diff\|deploy\|destroy [stacks] -c env=<env>` | CDK, with the environment's settings |
| `npm run cloud -- secret --env <env> [--rotate-session]` | Save the IdP client secret, keeping or replacing the session key |
| `npm run cloud -- push-data --env <env> [--data ./data] [--keep-existing] [--skip-evidence]` | Copy local data into the hub |
| `npm run cloud -- pull-data --env <env> [--out <folder>] [--skip-evidence]` | Copy the hub's data and screenshots to a local folder |
| `npm run cloud -- sweep --env <env> [--pass us,eu] [--new] [--pages N]` | Start a sweep now |
| `npm run cloud -- rescore --env <env>` | Rescore every stored scan with the deployed rules |

The `rescore` command calls the ingest function. You can also call the functions directly; in bash, the output goes to `/dev/stdout` instead of `out.json`:

```powershell
aws lambda invoke --function-name ccm-dev-ingest --cli-binary-format raw-in-base64-out --payload '{\"task\":\"rescore\"}' out.json --region us-east-1
aws lambda invoke --function-name ccm-dev-tasks  --cli-binary-format raw-in-base64-out --payload '{\"task\":\"sweep\",\"scope\":\"new\"}' out.json --region us-east-1
```

Tasks the functions accept:

| Function | Payload | Does |
|---|---|---|
| `ccm-<env>-tasks` | `{"task":"sweep","passIds":["eu"],"scope":"all"\|"new","maxPages":10}` | Start a sweep (the schedule sends `{"task":"sweep"}`) |
| `ccm-<env>-tasks` | `{"task":"import-data","key":"control/import/<name>.jsonl.gz","keepExisting":false}` | Import a data bundle (§9.2) |
| `ccm-<env>-tasks` | `{"task":"export-data"}` | Write a data bundle to `control/export/` |
| `ccm-<env>-ingest` | `{"task":"rescore"}` / `{"task":"migrate"}` | Rescore stored scans / run data migrations |

### 19.4 Files

| File | What |
|---|---|
| `infra/app.ts` | CDK entry point: the hub stack and one stack per scanner |
| `infra/config.ts` | Settings: their types, checks and the fixed resource names |
| `infra/hub-stack.ts`, `infra/scanner-stack.ts` | The stacks |
| `infra/environments/example.json` | The settings template |
| `scanner.Dockerfile` | The scanner image |
| `scripts/build-lambdas.mjs` | The function bundles |
| `scripts/cloud.ts` | `npm run cloud` |
| `app.ts` | The API, shared by the local server (`server.ts`) and the api function |
| `scanner/cloud/lambda-api.ts`, `scanner/cloud/lambdas.ts` | Function entry points |
| `scanner/cloud/scanner-main.ts`, `scanner/cloud/worker.ts` | The scanner task |
| `scanner/cloud/auth.ts` | Sign-in |
| `scanner/cloud/hub.ts`, `dispatcher.ts`, `ingest.ts` | Starting scans and applying reports |
| `scanner/cloud/protocol.ts`, `transport.ts`, `aws.ts` | Messages and their AWS transport |
| `scanner/cloud/bundle.ts` | Data bundles for import and export |

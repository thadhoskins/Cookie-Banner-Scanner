# Plan: one application, two modules

This plan brings the OneTrust tool (`thadhoskins/OTCookieScanScheduler`) into this repository,
and reworks the dashboard so the two become one application with two modules. Nothing here is
built yet.

- **Monitor** (this app today): checks Trimble sites from the outside, from the US,
  California and the EU, the way a visitor sees them.
- **OneTrust** (the other app today): manages the OneTrust Cookie Consent configuration
  behind those sites.

They answer two halves of one question: *what do visitors get* and *what is configured*. One
site list, one sign-in and one place to see and fix a site.

---

## 1. The two apps today

| | Monitor (this repo) | OneTrust tool (`OTCookieScanScheduler`) |
|---|---|---|
| Purpose | Scan sites in a real browser per location; score banner, consent, cookies and links against rules; track reachability | Bulk-set OneTrust's own website scans to monthly; check and publish banner scripts (test and production); list unknown cookies with a suggested category |
| Data source | Its own scans, stored on disk (EFS in AWS) | OneTrust's API, live, on every page load. Stores nothing |
| Writes to | Its own store only | **OneTrust production:** scan schedules (replaces existing ones) and script publishes (changes live banners) |
| Stack | Vite + React 19 + Tailwind 4, Express API, Playwright, AWS CDK (Lambda, Fargate, SQS, EFS) | Next.js 16 (App Router route handlers), React 19, hand-written CSS |
| Sign-in | Okta (OIDC), viewer and admin roles | None in the app |
| Secrets | `.env` locally, Secrets Manager in AWS | `ONETRUST_HOST`, `ONETRUST_CLIENT_ID`, `ONETRUST_CLIENT_SECRET` as host secrets |
| Size | Large (about 2,200 lines of UI, plus scanner, cloud and infra) | Small: about 1,600 lines of logic and 22 tests in `src/lib`, 6 thin API routes, 3 screens (about 1,200 lines) |
| Tests | `node --test` via tsx | `node --test` via tsx. **All 22 pass unchanged under this repo's runner** |
| History | — | 21 commits |

The OneTrust tool's logic (`src/lib/*.ts`) uses only `fetch` and plain TypeScript: no Next.js,
no extra packages. That is what makes the merge cheap: the logic moves almost as-is. The
Next.js parts (route handlers, `"use client"` screens, its CSS) are what change.

---

## 2. The target

```
                        Cookie Compliance (one app, one sign-in)
 ┌────────────────────────────────────────────────────────────────────────────┐
 │  Shared platform                                                           │
 │  Site inventory · Okta sign-in and roles · background jobs and activity ·  │
 │  logs and audit · settings and secrets · version · AWS deployment          │
 ├──────────────────────────────────┬─────────────────────────────────────────┤
 │  Module 1: Monitor               │  Module 2: OneTrust                     │
 │  What visitors get               │  What is configured                     │
 │  · compliance scans per location │  · OneTrust website scan schedules      │
 │  · issues, observed cookies      │  · banner script status and publishing  │
 │  · reachability, dead sites      │  · unknown cookies and categorization   │
 └──────────────────────────────────┴─────────────────────────────────────────┘
```

**Rules for the split.**
- Each module owns its own data and API (`/api/monitor/...` stays as today's `/api/...`;
  OneTrust moves to `/api/onetrust/...`). Neither module calls the other's internals.
- They meet in the shared platform: the **site** is the join. A site in the inventory carries
  its OneTrust website id once matched, and both modules hang their data off it.
- Either module can be turned off by configuration (for example, no OneTrust credential:
  the OneTrust module shows a setup page and the rest of the app works).

**Names (decided).** The app is **Cookie Compliance** (today "Cookie Compliance Monitor"). The
modules are **Monitor** and **OneTrust**.

---

## 3. What it takes

### 3.1 Repository

1. **Bring the code in with its history.** `git subtree add --prefix=imports/onetrust-tool
   https://github.com/thadhoskins/OTCookieScanScheduler main` keeps all 21 commits (blame and
   log keep working) and needs no extra tools on Windows. Later commits move the files into
   place and delete what isn't needed.
2. **Archive the old repository** on GitHub once the merged module reaches parity (§6, step 3),
   with a README line that points here.
3. **Layout after the move:**

   ```
   onetrust/                 OneTrust module, server side (from src/lib, unchanged first)
     client.ts               was onetrust.ts: token, websites, scripts, scans, publish
     schedule.ts scripts.ts publish.ts cookies.ts categories.ts hosts.ts
     api.ts                  Express routes (replace the 6 Next.js route handlers)
     jobs.ts                 background loads and writes (§3.3)
     store.ts                snapshot, cache and audit log on disk / EFS
   scanner/                  monitor module, server side (as today)
   src/
     shell/                  app frame, navigation, activity, sign-in
     shared/                 tables, filters, pager, dialogs, badges, dates
     monitor/                today's App.tsx, split by screen
     onetrust/               the three OneTrust screens, rebuilt with shared parts
   tests/onetrust/           the 22 tests, moved as-is, plus API and job tests
   ```

   `scanner/` keeps its name: moving it gains nothing and touches every import. `src/App.tsx`
   (about 1,760 lines) gets split as part of the UI work (§4).
4. **Dependencies:** none added. Next.js is dropped. Its React version matches ours.

### 3.2 Server

- **Routes:** each Next.js route handler becomes an Express route under `/api/onetrust/`. They
  are 15–30 lines each and only parse input, call the logic and return JSON, so this is a
  straight port. `parseScheduleBody` and `parsePublishBody` stay as the input checks.
- **Configuration:** `ONETRUST_HOST`, `ONETRUST_CLIENT_ID` and `ONETRUST_CLIENT_SECRET` in `.env`
  locally. In AWS the client secret goes in Secrets Manager, like the Okta secret, and the host
  and client id in the environment file (`infra/environments/<env>.json`). The tool's host allowlist (`hosts.ts`) stays.
- **Logging:** OneTrust calls go through this app's structured log (`scanner/log.ts`): one event
  per API call with status and time, no tokens or secrets.

### 3.3 Long calls and the cloud: background jobs and a snapshot

This is the one real design change. The OneTrust tool loads everything live and lets a request
run up to 5 minutes (`maxDuration = 300`): script status is 2 calls per website plus scan
deltas, and unknown cookies walk every website's latest scan.

In AWS the dashboard API runs behind API Gateway, which **ends any request after 29 seconds**.
So:

- **Reads become a snapshot.** A background job on the hub's tasks function (the one that
  already runs reachability checks and sweeps) loads OneTrust websites, script status and
  unknown cookies, and saves the result with its time. Screens read the snapshot instantly and
  show "OneTrust data as of 10:42 · Refresh". Refresh starts the job; progress shows in the
  activity panel. An optional daily schedule keeps it fresh.
- **Writes become jobs too.** Scheduling or publishing many websites (5 per request, a few at a
  time) can pass 29 seconds. The screen sends the reviewed list; a job applies it and records
  each website's outcome. The screen shows progress and the result table, as today.
- Locally the same jobs run in the server process, as reachability checks do now.

The job pattern already exists (`scanner/cloud/hub.ts`: `startCheck`, `runCheck`, a job file
with progress, cancel), so this reuses it.

**Network:** the hub's Lambda functions reach the internet through the NAT instance, so they
can call the OneTrust host. Nothing new is needed beyond the secret.

### 3.4 Sign-in, roles and safety

The OneTrust tool can change production banners and has no sign-in of its own. In the merged
app:

- **Viewers** can see OneTrust data. **Writes** (schedule, publish, onboard) need a separate
  **OneTrust admin** Okta group (`ONETRUST_ADMIN_GROUPS`), so scanning admins don't
  automatically get publish rights (decided).
- **Review, then apply** stays. Today the tool's screen enables *Apply* only after a review of
  the same selection, and its server refuses a write without `confirm`. The merged app also
  checks on the server that the applied list matches a reviewed one.
- **Audit trail:** every write records who (Okta user), when, which websites, what was sent,
  and each website's outcome, in an append-only log on EFS, shown on an Activity page.
- **Writes are on from day one** (decided), as in the old tool today. `ONETRUST_WRITES=false`
  stays as an off switch, for an incident or a credential with read scope only.
- **No OneTrust test environment** exists, so the first real write of each kind (schedule,
  publish, onboard) is tried on one or two low-risk sites chosen beforehand, and checked in the
  OneTrust console, before it is used in bulk. The review step shows exactly what will be sent.
- The credential: the tool needs the **COOKIE** scope (it checks). A `COOKIE_READ` credential
  works in read-only mode.

### 3.5 Joining the data

- **Match sites to OneTrust websites** by host name (OneTrust `domainName` against the site's
  host, then the registrable domain). Store the matched `domainId` on the site, with a way to
  set or correct it by hand on the site page; only the OneTrust admin group can (decided).
- **One website can cover several sites** (not known yet, so allowed). A site can match a
  website by its own host or by the OneTrust script its page loads. Websites shared by more
  than one site are listed on the OneTrust screens, so they can be checked and corrected. Scans already record the OneTrust
  `domainScriptId` a page loads; if that is the same id as the API's website id (to verify),
  matching is exact for every site with a working banner.
- **Coverage** falls out of the join. The two directions are §3.6; the third check is
  sites whose page loads a different OneTrust script than the website configured for them.
- **One cookie categorizer.** This app ships the Open Cookie Database (`kb/ocd-cookies.json`,
  about 2,300 known cookies). The tool's catalog has about 10 patterns. Its suggestions should
  use the database too, then its OneTrust "same cookie elsewhere" lookup, then its patterns.
  Better suggestions on the Unknown cookies screen, and the same category names in both
  modules. The full design is in [`COOKIE-CATEGORIZER.md`](COOKIE-CATEGORIZER.md).

### 3.6 Keeping the lists in step, and onboarding sites to OneTrust

**OneTrust → site inventory, automatically.** Every OneTrust refresh (§3.3) pulls all OneTrust
websites. A website that matches an inventory site is linked to it and nothing else changes. A
website that matches none is added as a new site, through the existing importer (merge mode, so
no duplicates):
- counted as a company site, so scanned like the rest (same robots policy);
- tagged **`new`**, with source *OneTrust*, organization from OneTrust's `orgName` and the
  website id already matched;
- listed in the import history like any import, and shown on Site inventory as *added from
  OneTrust*.

It never deletes: a website removed from OneTrust is flagged on its site, not removed. This is
the "OneTrust API import" planned in DESIGN.md §4.2.

**New sites are checked before they are scanned.** A `new` site gets no compliance scan until a
reachability check has found it online. It is checked from the US, every other day:

| Check | Result | Then |
|---|---|---|
| 1st, the day it is added | Online (Live, Redirected or Blocked) | Flagged **ready to scan**: picked up by the next sweep, or by *Scan the flagged sites* |
| | Down | Checked again two days later |
| 2nd, two days later | Online / Down | Flagged ready to scan / checked again two days later |
| 3rd, two days after that | Online / Down | Flagged ready to scan / **dead**: third failure in a row, the current rule |

- It uses the current health rules unchanged: three failures in a row (`DEAD_AFTER_FAILURES`)
  mark a site dead, and an online result resets the count. If that setting changes, the number
  of checks follows it.
- Only confirmed results count. A plain-request answer that a browser hasn't confirmed is
  confirmed by a scanner, as offline sites are today. A check that fails itself (an error, not
  a site answer) doesn't count and is retried at the next run.
- The `new` tag comes off after the site's first compliance scan, or when it is marked dead.
  *Added from OneTrust* stays on the site.
- A dead new site joins the dead list like any other, so the dead-list recheck
  ([`IDEAS.md`](IDEAS.md) §1) can bring it back later.
- **When it runs.** In AWS, a second daily EventBridge schedule next to the sweep runs a task
  that checks the `new` sites whose last check is two or more days old. Each site keeps its own
  every-other-day rhythm, whatever day it was added. In the local app, the same check runs
  from the command line (`check --new-sites`, daily from Windows Task Scheduler). `scan --new` already means
  something else (sites with no scan yet in that location), hence the different name.
- Sites on Overview and in the Sites views: *New, being checked* and *New, ready to scan*.

**Report: confirmed online, not in OneTrust.** A report (a Sites view, an Overview count and a
CSV export) of sites that:
- are online (not offline or dead), with a working page confirmed by their latest compliance
  scan or reachability check (Live or Blocked; Redirected sites are listed apart, since the
  site they send visitors to may be in OneTrust); and
- match no OneTrust website.

Columns: site, organization, owner, when it was last confirmed online, which consent banner the
scanner found on it (none, another vendor's, or a OneTrust script that isn't in this
organization), and an *Onboard* action.

**Onboarding a site to OneTrust, from the app.** From that report, or a site's page, a OneTrust
admin selects sites and goes through *Review → Apply*. The review step sets, per site (all decided as chosen at review):
- the **OneTrust organization**: suggested from the site's organization in our list;
- the **OneTrust scanner region**: East US by default, or North Europe;
- the **banner template** and **geolocation rules** for its first publish.

For each site the app then:

1. creates the website in OneTrust with those settings;
2. starts a OneTrust scan of it now, and sets the monthly schedule;
3. waits for the scan to finish (OneTrust scans can take hours), then lists the cookies it
   found, with suggested categories (Unknown cookies screen);
4. publishes the test script, then production, once someone has categorized the cookies
   (decided: never before);
5. fetches the production script tag for the site owner to install.

Because step 3 can take hours, onboarding is a **tracked state per site**, not one long job:
*requested → website created → OneTrust scan running → scanned, cookies to review → published →
script ready*. A scheduled job moves each site along, and the site page and the Activity panel
show where it is. Every step is in the audit trail (§3.4). Once the owner installs the script, the
next compliance scan confirms the banner on the live site.

**OneTrust API calls to confirm before building.** The tool we're merging already schedules
scans, reads script status and publishes scripts for *existing* websites. Onboarding also needs:

| Need | In the tool today? | To confirm |
|---|---|---|
| Create a website | No | The endpoint, and the fields it requires (organization, region, template) |
| Start a scan now | Partly: a schedule with the next scan date set to now works | Whether an immediate-scan call exists |
| First publish of a new website | Partly: the tool publishes with *empty settings*, reusing the last publish, which a new website doesn't have | Which settings a first publish needs (banner template, geolocation rules, languages) |
| Get the production script tag | No (it reads status, not the tag) | The endpoint that returns the script snippet |
| Pickers for the review step | No | Calls that list organizations, banner templates and geolocation rule groups |

### 3.7 Tests

- Move the 22 tests as-is; add API tests (role checks, input checks, read-only switch) and job
  tests, with a fake OneTrust server, like the fake identity provider in `tests/hub.test.ts`.
- The existing suites (unit, both end-to-end suites, infrastructure) must stay green at every
  step.

---

## 4. Rethinking the interface

### 4.1 What gets in the way today

The monitor grew one tab at a time. Each part works, but they don't flow:

1. **Two site lists.** *Sites* (results) and *Site list* (the imported inventory) look alike,
   and the Unreachable tab is a third list of sites. To act on a site you go to whichever
   list it happens to appear in.
2. **Unreachable is a separate world.** Health (failing, offline, dead), the failed-scan count
   and the reachability check live on their own tab, though they are properties of a site.
3. **Starting work is scattered.** *Scan now* in the header, *Start pass* on Scans, *Start scan*
   in the cloud form, *Scan this site* and *Check reachability* on site pages, and three check
   buttons on Unreachable. Each has its own options.
4. **Progress is scattered.** The run indicator in the header, a progress bar inside the
   Reachability panel, and run logs on the Scans tab.
5. **A crowded header.** Location badge, run indicator, *Scan now*, the *All findings /
   Confirmed only* switch and the rules version all compete with navigation, on every page.
6. **No bulk actions.** You can't pick ten sites and scan them, check them, or mark them dead.
7. **The OneTrust tool** adds three more screens with their own look, their own website list,
   their own dates (always US Central time) and the word "scan" for something different.

### 4.2 The new structure

A left sidebar, grouped by module, replaces the row of tabs:

```
┌───────────────────────┬──────────────────────────────────────────────────────┐
│ Cookie Compliance     │  [Search sites…]        Activity ●2    Start ▾   User │
│                       ├──────────────────────────────────────────────────────┤
│ Overview              │                                                      │
│ Sites                 │                                                      │
│                       │                    (page)                            │
│ MONITOR               │                                                      │
│   Issues              │                                                      │
│   Cookies             │                                                      │
│   Scans               │                                                      │
│   Reachability        │                                                      │
│                       │                                                      │
│ ONETRUST              │                                                      │
│   Scan schedules      │                                                      │
│   Script publishing   │                                                      │
│   Unknown cookies     │                                                      │
│                       │                                                      │
│ ADMIN                 │                                                      │
│   Site inventory      │                                                      │
│   Scanners            │                                                      │
│   Activity and logs   │                                                      │
│   Settings            │                                                      │
├───────────────────────┴──────────────────────────────────────────────────────┤
│ v1.0.0 · build … · rules …                                                   │
└──────────────────────────────────────────────────────────────────────────────┘
```

- **Overview** becomes a *needs attention* page across both modules, each line a count that
  opens the filtered list: non-compliant sites, new issues since the last sweep, sites down or
  newly dead, scripts that need publishing, unknown cookies to categorize, new sites being checked or
  ready to scan, sites online but not in OneTrust, sites being onboarded to OneTrust, websites without a monthly OneTrust scan.
- **Sites** is the one list of sites. Columns from both modules (status per location, health
  and failed scans, OneTrust script status, next OneTrust scan) with a column picker and saved
  views: *All*, *Non-compliant*, *Unreachable* (today's Unreachable tab, as a view),
  *Needs publish*, *Online, not in OneTrust* (the report in §3.6), *Onboarding*, *New*.
- **Admin › Site inventory** is today's *Site list*: import, the import preview, and list
  problems (rows with no usable address, which today sit on the Unreachable tab).
- **Reachability** keeps the check (offline, dead, all, a list) and its results; the list of
  unreachable sites itself is the Sites view.
- **OneTrust** screens are the tool's three tabs, rebuilt with the shared table, filters and
  selection bar, reading the snapshot (§3.3).

### 4.3 The site page is the centre

Everything about one site, from both modules, on one page:

```
 one.example.com                                        [Scan ▾] [Check reachability]
 https://one.example.com/ · Organization · Owner
 US ● Compliant   California ● Non-compliant (2)   EU ● Compliant
 Online · 0 failed scans          OneTrust: production published Dec 2 · 3 cookie changes since → Publish

 [ Findings ] [ Cookies ] [ Banner design ] [ OneTrust ] [ History and health ]
```

- **OneTrust tab:** the matched website (with a link to it in the OneTrust console), its scan
  schedule and last OneTrust scan, test and production script status, cookie changes since
  the last publish, and this site's unknown cookies. Actions: schedule monthly scans, publish
  (OneTrust admins, with the same review step). For a site not in OneTrust: *Onboard to
  OneTrust*, and the onboarding state while it runs (§3.6).
- **Cookies tab** shows what the scanner saw next to how OneTrust categorizes each cookie, and
  flags the gaps: seen by the scanner but unknown or missing in OneTrust.

### 4.4 Ways of working that apply everywhere

- **Select, then act.** Every site table has checkboxes and a selection bar (the OneTrust
  tool's "dock" pattern): *Scan*, *Check reachability*, *Mark dead*, *Schedule OneTrust scans*,
  *Publish scripts*, *Export*. Actions that change something outside the app always go
  *Review → Apply*.
- **One Start menu** (top right) for compliance scans and reachability checks, with the same
  dialog everywhere: locations, which sites (selection, view, all, new), pages per site,
  *Check reachability first*. The location check moves into this dialog and the Scans page,
  out of the header.
- **One Activity panel** for every background job: scans, reachability checks, OneTrust
  refreshes and writes. Progress, *Stop*, the log, diagnostics and the audit record in one
  place. The header shows only a count.
- **Filters in the address.** Every list keeps its filters and sort in the URL, so a link
  (for example in a future Jira ticket) opens exactly that view.
- **The *All findings / Confirmed only* switch** moves out of the header into the filter bar
  of Sites and Issues, where it applies.
- **One look.** Tailwind and the monitor's styles for everything. Dates in the viewer's time
  zone, with the zone shown. Status colours mean the same in both modules.
- **Words.** "Compliance scan" (ours, per location) and "OneTrust scan" (OneTrust's own crawl)
  everywhere, never just "scan" where both could fit. "Website" means a OneTrust website;
  "site" means an inventory entry. A short glossary in Settings › Help.

---

## 5. What stays the same

- The scanner, its rules, scoring and stored data. No rescans and no data migration for the
  monitor.
- The AWS layout (hub, scanners, queues, EFS). The OneTrust module adds a secret, settings and
  jobs on the existing tasks function.
- Okta sign-in and the viewer and admin roles (plus the new OneTrust admin group).
- The API paths the monitor uses today, so scripts and the CLI keep working.

---

## 6. Steps

Each step ends with every test suite green and the app releasable.

| Step | What | Size | Done when |
|---|---|---|---|
| **0. Decide** | Done (§7). Get a COOKIE-scope credential for `app.onetrust.com`; choose the low-risk sites for first writes. | S | Credential in `.env` and Secrets Manager; sites chosen |
| **1. Bring in, server side** (**built in 0.7.0**; the live checks against OneTrust are still to do) | `git subtree add`; move the logic to `onetrust/`; Express routes; settings and secret; snapshot and jobs (§3.3); roles, read-only switch, audit; tests moved and added. No new screens yet: the API is tested on its own. | M | The 22 tests plus new API and job tests pass; refresh works against OneTrust from local and from AWS; a schedule and a publish tried on the chosen low-risk sites |
| **2. New shell** (**built in 0.8.0**) | Sidebar, Start menu, Activity panel, shared table / filters / selection bar; split `App.tsx` by module. The monitor's screens move into the shell with today's behaviour. | L | Every monitor screen works in the new frame; both end-to-end suites pass |
| **3. OneTrust screens** (**built in 0.9.0**; the side-by-side check and archiving the old repository are still to do) | Rebuild the three screens in the shell on the snapshot, with review → apply as jobs. Then archive the old repository (it runs only on your computer, so nothing hosted to take down). | M | Parity with the old tool, checked side by side on the same OneTrust organization |
| **4. Join** (**built in 0.11.0**; checking the report against OneTrust is still to do) | Match sites to websites; OneTrust websites added to the inventory automatically, tagged `new`, with the every-other-day checks; the *online, not in OneTrust* report; OneTrust columns and views on Sites; the site page's OneTrust tab; Overview *needs attention*; one cookie categorizer. | M | A site's page shows both modules; every OneTrust website is in the inventory; the report checks out against OneTrust |
| **5. Onboarding** (**built in 0.11.0**; the first live onboarding on a low-risk site, which confirms the API calls, is still to do) | Confirm the API calls (§3.6); the onboarding states and the scheduled job; *Onboard* on the report and the site page; script tag shown per site. Try it first on one or two chosen low-risk sites (no test environment exists). | M | A site goes from "not in OneTrust" to "script ready" from the app, with every step in the audit trail |
| **6. Streamline the monitor** | Sites becomes the one list (Unreachable as a view, inventory under Admin); bulk actions; filters in the address; header cleanup. | M | No screen is reachable only one way; the old tab paths redirect |

Steps 2 and 3 can swap if the OneTrust screens are wanted sooner: they can ship in the current
tab bar as a fourth group first, then move into the shell. Step 4 includes the automatic import
of OneTrust websites and the *online, not in OneTrust* report. Step 6 can run any time after
step 2. Jira tickets ([`IDEAS.md`](IDEAS.md) §2) come after step 5, so an onboarding ticket can
carry the script tag.

Release numbering: step 1 is 0.7, the new shell 0.8, the OneTrust screens 0.9, and steps 4
and 5 together 0.11. The combined app becomes **1.0** once the live checks of steps 1, 4 and 5
pass.

---

## 7. Decisions

All decided.

1. **Names:** the app is *Cookie Compliance*; the modules are *Monitor* and *OneTrust*.
2. **Who can write to OneTrust:** a separate OneTrust admin Okta group, not every app admin.
3. **Rollout:** writes on from day one; `ONETRUST_WRITES=false` stays as an off switch.
4. **Tenant:** `app.onetrust.com`. There is no test organization or tenant, so first writes are
   tried on one or two low-risk real sites (§3.4).
5. **History:** keep the tool's 21 commits (`git subtree`).
6. **The old tool:** used by one person, run locally. Archive the repository after step 3;
   nothing hosted to switch off.
7. **Order:** new layout first (step 2), then the OneTrust screens in it (step 3).
8. **Matching:** not known whether one website covers several sites, so it is allowed and
   shared websites are listed for checking. The OneTrust admin group corrects matches.
9. **Imported websites:** all OneTrust websites are pulled. Those not already in the inventory
   are added as company sites, tagged `new`, and checked every other day until online (then
   flagged for a compliance scan) or dead after three failures (§3.6).
10. **Onboarding settings:** chosen per site in the review step: OneTrust organization (suggested
    from the site's organization), scanner region (East US by default), banner template and
    geolocation rules.
11. **Publishing a new site:** only after someone has categorized its cookies.
12. **OneTrust licence:** adding websites doesn't change the licence count or cost, so no
    extra approval beyond the review.

---

## 8. Risks

| Risk | Mitigation |
|---|---|
| A wrong schedule or publish changes production banners for many sites, with no test environment | OneTrust admin group, review → apply, audit trail, first writes tried on chosen low-risk sites, the `ONETRUST_WRITES` off switch |
| API Gateway's 29-second limit cuts off long OneTrust calls | Snapshot and background jobs (§3.3) |
| OneTrust rate limits during a full refresh | The tool's limits stay (5 at a time, retry on 429); a refresh is one job at a time |
| Site ↔ website matching is wrong or incomplete | Show the match and how it was made; correct it by hand; coverage report lists the gaps |
| The UI rework breaks working screens | Steps 2 and 5 move screens without changing behaviour first; end-to-end suites guard each step |
| "Scan" means two things | Fixed vocabulary (§4.4) |
| A new site's banner goes live with uncategorized cookies | Publish only after the cookie review (decided, §7 item 11). The banner only reaches visitors once the owner installs the script |
| A OneTrust website that is gone or parked floods the scans | New sites are only checked, not scanned, until confirmed online; three failures mark them dead (§3.6) |
| Scope creep in the redesign | Each step has a "done when"; extras go to [`IDEAS.md`](IDEAS.md) |

# Changelog

The version is in `package.json` and shows in the dashboard's footer, with the build (git
commit) and the rule set. Every log event and diagnostics file records it too.

Numbering follows [semantic versioning](https://semver.org/): while the version is 0.x, a
minor release (0.4 → 0.5) can change behaviour, settings or stored data; a patch release
(0.4.0 → 0.4.1) only fixes things. To release, add a section here, then:

```bash
npm version minor --no-git-tag-version
```

(`patch` or `major` instead of `minor` as fits.) Commit both files with the change.

## 0.11.0 — 2026-12-20

Steps 4 and 5 of the merge plan, and the cookie categorizer: the Monitor and OneTrust now
share one site list, unknown cookies get decided and written back, and a live site missing
from OneTrust can be onboarded from the app. The OneTrust calls new in this release (Update
Cookie, Add Websites to Scan, Get Script for Website) follow OneTrust's API reference but are
still to be tried on the live tenant: use low-risk sites first.

- **Sites opens on Live sites.** Only sites whose latest scan or check found them live, so
  dead, down, redirecting and unchecked sites are out of the way. **Show** has *Not live*,
  *Not offline* (the old default), *Offline and dead* and *All sites*; it is in the address
  (`online=`). An empty Live view offers **Show all sites**.
- **Sites and OneTrust websites are joined.** By host, then the `www.` twin, then the
  registrable domain (a guess only); a manual match on the site page wins. Sites gets a
  **OneTrust** column and filter (*In OneTrust*, *Not in OneTrust*, *Needs a publish*,
  *Unknown cookies*, *Onboarding*, *New from OneTrust*). A site's page has a **OneTrust** panel:
  the matched website, **Correct the match**, and the script tag.
- **OneTrust websites come into the site list.** Each refresh adds the websites that match no
  site, tagged `new` (recorded in **Site inventory › Import history**). New sites are checked
  every other day until found online (tag removed) or dead after 3 failed checks: the new
  `schedule.newSites` schedule in AWS (task `check-new-sites`), `npm run check -- --new-sites`
  locally.
- **Unknown cookies, decided.** One row per cookie across every website it is on, with a
  category from the votes of the knowledge base, the same cookie on other OneTrust websites,
  our scans (who set it, before consent or not) and optionally the model, with the evidence.
  Confirm or change, review, and the category is set in OneTrust for each website (a
  per-website override is possible). Decisions are kept (`data/onetrust/decisions.json`), also
  without OneTrust (**Save without OneTrust**, **Ask the owner**, **Reopen**), feed the
  categorizer, show on Script publishing as a reason to publish, and export as CSV.
  `npm run onetrust -- promote` copies vendor decisions into `kb/overrides.json`.
- **Model suggestions (optional):** Claude Haiku on Amazon Bedrock, a few cookies at a time
  in a background job (**Ask the model**, `npm run onetrust -- suggest`). One more vote,
  always to review. Settings: `onetrust.model` in AWS, `COOKIE_MODEL=bedrock` locally.
- **Scans record who set each cookie** (the script's host, or the page for a header), which
  the categorizer uses.
- **Coverage and onboarding** (new OneTrust page): live sites not in OneTrust with a best-guess
  website, and the other checks (OneTrust websites not in the site list, sites loading another
  site's script); CSV export. **Onboard** creates the website in OneTrust and scans it; each
  refresh then moves it along: *scanning* → *cookies to review* (held until its unknown
  cookies are decided) → *published* → *script ready*, with the script tag to paste. Retries
  up to 5 times, then *failed* with **Retry**. Every step is in the audit log.
- **Overview › Needs attention:** counts with links (not in OneTrust, scripts to publish,
  unknown cookies, onboarding, new sites).
- **Command line:** `npm run onetrust -- refresh|advance|suggest|promote`, and
  `npm run categorize:eval` to score the categorizer against cookies OneTrust has categorized.
- **AWS:** `schedule.newSites` and `onetrust.model` settings; the hub's functions get Bedrock
  access when the model is set; the `onetrust-refresh` task also moves onboarding along.

## 0.10.0 — 2026-12-20

A site that only redirects to another site, with no pages of its own, has nothing to assess,
so it now counts as unreachable.

- **Reachability check:** when the start page ends on another site, the check looks for pages
  the host still serves itself (pages found by earlier scans, then the sitemap; up to three, as
  a compliance scan does). One that loads makes the site **Live**, and it keeps being scanned.
  None makes it **Redirected**, which now counts as a **failure** in site health, like Down.
- **Compliance scans** count the same: a scan that finds the site Redirected (no pages of its
  own) is a failure. So after 3 in a row (the dead rule, `DEAD_AFTER_FAILURES`) the site is
  dead and passes skip it. A later scan or check that finds pages of its own brings it back.
- **Check reachability first** now also skips sites found Redirected with no pages of their
  own. They are stored as **Redirected** (with the redirect finding), not scanned.
- The **Reachability** page lists these sites as *Only redirects to another site*, in the
  **Dead** group. A start page that only adds or drops `www.` is not a redirect away, as before.
- Unchanged: in the cloud the hub's own check is a plain request, which can't see whether a
  host has pages of its own, so it counts nothing; the scanners' checks and scans do count.

## 0.9.0 — 2026-12-19

Step 3 of merging in the OneTrust tool ([`docs/MERGE-PLAN.md`](docs/MERGE-PLAN.md)): the
OneTrust screens, in the new layout, on the snapshot the server keeps.

- **Scan schedules:** every OneTrust website with its status, last scan, next scan and
  interval; *Needs schedule* and *Just set up* flags; search, *Show* and *Organization* filters;
  sortable columns. Choose the scanner, whether to spread first scans over 7 days and an
  optional email, then review the monthly schedule (each website's first scan) and apply it.
- **Script publishing:** test and production status, version and time per website, cookies
  added and removed since the last scan, *Needs publish* with the reason; *Show* and
  *Organization* filters. Review, then publish production (test first by default) or test.
- **Unknown cookies:** each unknown cookie with its website, when it was found, the suggested
  category, confidence and why; *Suggestion* and *Website* filters. Read-only.
- **Refresh from OneTrust** on each page reloads its part of the snapshot (the websites
  always come with it). Each page says when its data is from, and what is missing when
  OneTrust isn't set up.
- **Review, then apply.** *Apply* is off when the selection or options changed since the
  review, when the review is over 60 minutes old, while another OneTrust job runs, when
  `ONETRUST_WRITES=false`, or for anyone outside the OneTrust admin group. After a change the
  page shows each website's result, and the list is loaded again.
- Filters and sort are in the address, as on the Monitor pages. Selection starts empty;
  *Select the N that need…* and *Select all N shown* pick rows in one click.
- Tests: a fake OneTrust over HTTP (`tests/fixtures/onetrust.ts`) and a browser test of the
  three pages (`tests/e2e/onetrust-ui.test.ts`): refresh, filters, a stale review, schedule and
  publish with what OneTrust was sent, unknown cookies, and Apply switched off.

## 0.8.0 — 2026-12-19

Step 2 of merging in the OneTrust tool ([`docs/MERGE-PLAN.md`](docs/MERGE-PLAN.md)): the new
layout. The app is now called **Cookie Compliance**, with two modules, Monitor and OneTrust.
Every Monitor screen works as before inside the new frame.

- **Sidebar** in place of the tabs: Overview, Sites; Monitor (Issues, Cookies, Scans,
  Reachability); OneTrust (Scan schedules, Script publishing, Unknown cookies: placeholders
  that show the module's connection and last refresh until step 3); Admin (Site inventory,
  Scanners, Activity and logs, Settings). The Unreachable tab is now **Reachability** and the
  Site list tab **Site inventory**; old addresses (`#/unreachable`, `#/import`) still open them.
- **Slim header:** find a site, Activity, Start, and the signed-in user. The location badge,
  run indicator, *Scan now* and the *All findings / Confirmed only* switch left the header:
  the switch is on **Settings** (the footer notes when *Confirmed only* is on), the location
  check is in the Start dialog, on Settings and on Scanners.
- **One Start menu** for compliance scans and reachability checks, with one dialog: locations
  (locally the location check and the pass; in the cloud the approved scanners), which sites
  (selected, this site, all, new; for a check also offline, dead or a pasted list), pages per
  site, *Rediscover pages* and *Check reachability first*. It replaces *Scan now*, *Start pass*
  on Scans, *Start scan* in the cloud and the start buttons of the reachability panel, which now
  open the dialog.
- **One Activity panel** for every job: compliance scans, the reachability check and the
  OneTrust job, with progress, Stop, Resume, the log and Diagnostics. The header shows how many
  are running. **Admin › Activity and logs** shows the same in full, plus the server's log
  (local mode) and the OneTrust change log.
- **Selecting rows on Sites:** tick rows, the page, or *Select all N in this view*, then scan or
  check just those sites.
- **Filters and sort are in the address** on Sites, Issues, Cookies, Reachability, Site
  inventory and the log, so filtered views survive a reload and can be bookmarked or shared.
- **Scanners** (Admin) has the scanner panel that was on Scans, and the list of passes.
- The dashboard's code is split from one file into `src/shell/`, `src/shared/`, `src/monitor/`,
  `src/onetrust/` and `src/admin/`.
- **UI tests** (`tests/e2e/ui.test.ts`, part of `npm run test:e2e`) drive the dashboard in a real
  browser: every page, old addresses, filters in the address, the site search, selection, the
  Start dialog, Activity and Settings.
- `DIST_DIR` makes the server serve another build of the dashboard (the UI tests use it).

## 0.7.0 — 2026-12-19

Step 1 of merging in the OneTrust tool ([`docs/MERGE-PLAN.md`](docs/MERGE-PLAN.md)): its server
side. No screens yet (steps 2 and 3).

- **The OneTrust tool is in this repository**, with its history (`git subtree`). Its logic is in
  `onetrust/` and its 22 tests in `tests/onetrust/`. Its three screens stay in
  `imports/onetrust-tool/` as the reference for rebuilding them.
- **API under `/api/onetrust/`**: status, websites, script status, unknown cookies, refresh,
  the current job, schedule scans, publish scripts, and the audit log. See the README.
- **Reads come from a snapshot** that a background refresh job fills (in the hub, the tasks
  function), because OneTrust loads take longer than a web request may (29 s in AWS).
- **Changes are reviewed on the server, then applied by a job.** Apply needs the review's id,
  the same selection and options, the same person, within 60 minutes; a review is used once.
- **Audit log** of every change (`data/onetrust/audit.jsonl`): who, when, what was sent, each
  website's outcome. One OneTrust job at a time. Every OneTrust call is logged (`onetrust.call`).
- **Roles:** in AWS, changing OneTrust needs the new OneTrust admin group
  (`ONETRUST_ADMIN_GROUPS`, `onetrust.adminGroups`), separate from admin. Admins may refresh.
- **Settings:** `ONETRUST_HOST`, `ONETRUST_CLIENT_ID`, `ONETRUST_CLIENT_SECRET` locally; in AWS
  the `onetrust` block of the settings file and a `ccm-<env>/onetrust` secret
  (`npm run cloud -- onetrust-secret`). Writes are on; `ONETRUST_WRITES=false` (or
  `onetrust.writes: false`) switches them off, and then a `COOKIE_READ` credential is enough.
- **Daily refresh** in AWS (`onetrust.refresh`), and `npm run cloud -- onetrust-refresh`.

## 0.6.0 — 2026-12-18

- **Dead after 3 failures in a row, full stop.** The rule no longer also requires the failures
  to span 2+ days, which let sites pile up failures ("5 of 3") without being marked dead.
  `DEAD_AFTER_DAYS` is no longer used. Sites already at or over the limit are marked dead when
  the server starts (and read that way in the cloud).
- **Unreachable tab: a Failed scans column**, sortable: each site's failed scans and checks in a
  row, and how many of its last ones failed. The CSV export has the same numbers.

## 0.5.0 — 2026-12-18

- **One reachability check** replaces the quick check, "Check reachability" and "Recheck".
  For each site: one plain request, then a browser load of the start page. Results: Live,
  Redirected, Blocked (bot wall or sign-in: reachable), Down, or Checker error.
- **On its own, for any list:** the Unreachable tab's *Reachability check* panel checks the
  offline sites, the dead sites, all sites, or a pasted list of addresses (ones not in the site
  list are checked but not recorded). A site's page has *Check reachability*. The results table
  shows the result, detail, status now and what changed; click a count to filter.
- **Before a compliance scan:** a *Check reachability first* box on every scan form (Scan now,
  Start pass, the cloud Start scan), ticked by default. Untick it to save time when you know
  the sites are online. `REACHABILITY_CHECK` sets the default (`QUICK_CHECK` still works).
- Before a scan, the check now also skips sites the browser finds down (404, parked, "no site
  here", timeouts), not only those with no DNS or a refused connection.
- Health: Down counts a failure; Live, Redirected and Blocked bring an offline or dead site
  back (not one marked dead by hand). Results from a plain request alone move nothing.
- Cloud: the hub's check is the plain request; offline sites it can't settle are confirmed by
  a scan from the home scanner.
- CLI: `npm run check -- --offline | --dead | --online | --all | --site a,b | --sites file`,
  with `--no-browser` and `--no-record`.
- API: `POST /api/reachability/check` takes `{ filter, siteIds, list }` (the old `scope` still
  works); `POST /api/sites/:id/check` (and the old `/recheck`); `POST /api/runs` takes
  `reachabilityCheck` (the old `quickCheck` still works).

## 0.4.0 — 2026-12-18

- **Location check:** each geolocation service is tried 3 times; errors name the HTTP status,
  "rate limited" or "timed out". While the public IP is unchanged, a verified location is
  reused for up to an hour, and kept if the services can't be reached. The dashboard no longer
  asks the services every minute. Optional `IPINFO_TOKEN`.
- **Logs:** one structured log for everything (`scanner/log.ts`): levels, event names, run,
  location and site ids, timings, error stacks. Local mode writes daily JSON-lines files under
  `data/logs/`; in AWS each event is a JSON line in CloudWatch. Secrets are redacted and IP
  addresses masked.
- More detail where things go wrong: each service's answer to every location check, each
  site's steps and timings, the step a failure happened in, page errors, browser starts and
  crashes, API errors, and failures counted by cause at the end of a run.
- A crashed browser is started again for the next site, instead of failing every site after it.
- **Troubleshooting tools:** a run's log in the dashboard can show warnings and errors only;
  **Download diagnostics** saves a run's whole story as one file; `npm run logs` and
  `npm run diagnostics`.
- The version is shown in the dashboard footer.

## 0.3.0 — 2026-12-18

- **Okta sign-in:** scopes chosen by authorization server, userinfo fallback for missing
  claims, sign-out with `id_token_hint`. Step-by-step Okta setup in DEPLOYMENT.md §7.3.
- **Scanner self-registration:** scanners register with the hub on deploy; settings-file
  scanners are approved automatically, others by an admin on the Scans page.

## 0.2.0 — 2026-12-18

- **AWS deployment:** the hub (dashboard, API, data) in us-east-1 and stateless scanners
  in each location's region (US baseline, California, EU), with sign-in, viewer and admin
  roles, alarms and a budget. Deployment guide in `docs/DEPLOYMENT.md`.
- Texas dropped from planning; the local Texas reference became the US baseline.

## 0.1.0 — 2026-12-17

- **Local trial:** site import with de-duplication, the browser scan engine (banner, cookies,
  trackers, GPC, OneTrust geolocation override), dark-pattern and link checks, the
  dashboard (Overview, Sites, Issues, Cookies, Unreachable, Scans), the quick check, offline
  and dead sites, redirects, paging.

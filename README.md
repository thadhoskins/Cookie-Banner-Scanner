# Cookie Compliance

One app with two modules. **Monitor** scans Trimble-owned websites in a real browser and reports whether their cookies and
trackers behave correctly for each jurisdiction (EU opt-in, California opt-out, and a
US baseline for comparison). Where OneTrust is the consent platform, it also checks that cookies
behave the way OneTrust is configured. Results go to a local, sortable and filterable
dashboard, with an issue view that shows problems shared by many sites. **OneTrust** brings
in the OneTrust tool's work: scan schedules, script publishing and unknown cookies (see
[`docs/MERGE-PLAN.md`](docs/MERGE-PLAN.md)).

It runs in two ways:

- **Locally** (the M0 trial): on your own machine, with everything stored as JSON under
  `data/` (git-ignored) and no sign-in. This README covers that.
- **On AWS:** a hub in us-east-1 (the dashboard, API and data, behind company sign-in) and a
  scanner in each location's region (US baseline in us-east-1, California in us-west-1, EU
  in eu-central-1). See [Deploy to AWS](#deploy-to-aws).

The design is in [`docs/DESIGN.md`](docs/DESIGN.md). How the hub and scanners talk is in
[`docs/SCANNERS.md`](docs/SCANNERS.md), and how to deploy and run them in
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). Features planned for later are in [`docs/IDEAS.md`](docs/IDEAS.md). The plan to merge in the OneTrust tool is in [`docs/MERGE-PLAN.md`](docs/MERGE-PLAN.md). The design for categorizing unknown cookies is in [`docs/COOKIE-CATEGORIZER.md`](docs/COOKIE-CATEGORIZER.md).

## What it does for each site

1. **S0 – no choice made.** Loads the start page and up to 10 pages on the exact same host
   (configurable), without touching the banner. Records cookies, tracker requests,
   storage keys, privacy and “Do Not Sell or Share” links, plus a screenshot.
2. **S1 – reject / opt-out.** Fresh browser. Clicks reject on the banner, or reject in
   the settings layer (or the opt-out link in California), then reloads to check the
   choice is remembered, and crawls the same pages.
3. **S2 – accept.** Fresh browser. Clicks accept and crawls the same pages. This gives the
   full cookie inventory.
4. **S3 – GPC** (California and the US baseline). Fresh browser with the Global Privacy Control
   signal on.
5. **Banner design** (EU and California, when a banner is shown). Three short extra
   visits that never accept anything: they compare the accept and reject buttons (size,
   fill, font, contrast), check whether the banner blocks the page, read the settings
   switches to see if non-essential categories start switched on, move to another page
   without choosing, and close the banner with its × button. Each time they record
   whether trackers then load.
6. **Links.** At the end of S0 the privacy, cookie-policy, Do Not Sell and banner links
   are opened in the same browser. A link fails on an HTTP error, a "page not found"
   page (soft 404), a host that doesn't resolve, a time-out or a certificate problem. A
   privacy or cookie link that works but leads to a page that doesn't look like a privacy
   or cookie page is flagged for a person to check. In S2 the scanner also looks for a
   way to change the choice after accepting (for example a "Cookie settings" link).
7. **OneTrust sites:** records the geolocation rule served, the active groups, and the
   category of each cookie. It then reloads with OneTrust's geolocation answer forced to
   the pass's jurisdiction and flags any disagreement with the real-location result.

Checks are deterministic rules (see `scanner/checks.ts`). The banner-design and link
checks add: unequal accept and reject buttons, categories switched on in advance,
consent implied by browsing on, closing the banner counting as accepting, a cookie wall
with no reject, no way to change the choice, broken links, and links to an unexpected
page. A site's **Banner & links** tab shows what was measured. Each site gets one status per
jurisdiction: compliant, at risk, non-compliant, not testable (blocked), not live, or
reference (the US baseline, which is not scored).

Cookie values are never stored, only their shape and a hash. The scanner never solves
CAPTCHAs; blocked sites are flagged for admins.

## Setup (once)

You need Node.js 20 or later.

```bash
npm install
```

```bash
npx playwright install chromium
```

To use your installed Google Chrome instead, copy `.env.example` to `.env` and set
`BROWSER_CHANNEL=chrome`.

## Load the site list

Put the trial list in `data/sites/trial.csv`. The `data/` folder is git-ignored, so the
list never goes to GitHub. Use the same columns as the OneTrust export:

```csv
Domain,Organization,Owners
trimble.com,Example Org,Owner Name
www.trimble.com,Example Org,
```

Other recognised columns: `environment`, `seed_paths`, `max_pages`, `reject_selector`,
`accept_selector`, `trimble_owned`. To always drop a site, put its URL in
`data/sites/removed.txt` (one per line).

Preview the import (nothing is saved):

```bash
npm run import -- data/sites/trial.csv --dry-run
```

Save it:

```bash
npm run import -- data/sites/trial.csv
```

To add sites to the list, or update the ones already there, without removing the rest:

```bash
npm run import -- data/sites/new-sites.csv --merge
```

With `--merge`, blank cells keep the current values. Without it, the file replaces the
whole list. Scan results are kept either way.

You can also do this on the dashboard's **Site inventory** page (Admin):

1. Choose or drop a CSV file, or paste the rows.
2. Pick **Add to the list and update listed sites** or **Replace the whole list**.
3. Click **Preview changes**. This lists the sites that would be added, updated (and which
   fields), left unchanged, or removed. Nothing is saved yet.
4. Click **Add and update** or **Replace list** to save.

The page also has a **Template** CSV to start from and a **Current list (CSV)** download.
Domain-inventory exports (the registrar or DNS tab) can be loaded there directly. They
are converted without checking which hosts are live; use `npm run inventory` (below) for
that.

### From the domain inventory

The domain inventory lists registered domains and DNS records, not websites. The
`inventory` command turns it into a site list you can review:

1. In the spreadsheet, open each tab and choose **File → Download → Comma-separated
   values (.csv)**. That downloads the current tab only. Save the files in `data/sites/`,
   which git ignores. You need the registered-domains tab and the DNS-records tab. Keep any
   list of domains held outside the company account (for example "rogue" domains) as a
   third file.
2. Build the list. `--probe` sends one request to each host's home page from this machine
   to find which hosts are live, which redirect, and which don't answer:

   ```bash
   npm run inventory -- "data/sites/domains.csv" "data/sites/dns.csv" --not-owned "data/sites/rogue.csv" --probe
   ```

3. Open `data/sites/inventory.csv`. Each row has `include` (yes or no) and a `reason`.
   Change `include` where you disagree. `inventory-skipped.csv` lists the DNS records that
   aren't websites (mail, verification, internal addresses and so on) and why.
4. Import it: `npm run import -- data/sites/inventory.csv`

What it decides:
- Only active domains are kept. Contact columns (registrant, admin, tech) are never read.
- DNS records are kept only if they could be a website: A, AAAA, CNAME or alias records
  that aren't mail, file transfer, VPN, email-sending, verification or internal-only.
- With `--probe`: a host that redirects to another host isn't scanned; its target is
  scanned instead, and added if it belongs to a listed domain. A target outside the
  inventory is left out, and the reason says so. Hosts that don't resolve, refuse the
  connection, return 404 or 5xx, or don't serve a web page are left out. A host that
  answers 401 or 403 is kept, because it may only need sign-in.
- Domains in `--not-owned` are listed with `trimble_owned = no` and aren't scanned until
  ownership is confirmed.
- `INVENTORY_ALWAYS_INCLUDE` (default `trimble.com,www.trimble.com`) keeps hosts in
  whatever the probe says.

## Run the three passes

Each pass must run from the right location. The scanner checks your public location
before it starts and every 50 sites, and pauses if it is wrong. Between full lookups it only
checks that your public IP hasn't changed, so a stable VPN connection keeps its verified
location even if the geolocation services are slow or rate limited.

Check where you appear to be at any time:

```bash
npm run egress
```

**1. US pass** (normal connection, from anywhere in the US except California):

```bash
npm run scan -- --pass us
```

**2. California pass.** Connect your VPN to a California exit first:

```bash
npm run scan -- --pass california
```

**3. EU pass.** Connect your VPN to an EU exit (Germany) first:

```bash
npm run scan -- --pass eu
```

Useful options:

- `--only trimble-com,www-trimble-com` scans only those sites (use the site id or host).
- `--new` scans only sites with no scan from that pass's location yet, for example ones you
  just added. In the dashboard: **Start › Compliance scan → New sites only**, or the **Scan the
  new sites** button that appears after an import adds sites.
- `--max-pages 5` sets the page cap for this run.
- `--headful` shows the browser window.
- `--fresh-crawl` rediscovers pages instead of reusing the list from the last 7 days.
- `--resume <RUN_ID>` continues a paused or stopped run.

**If a pass keeps pausing with a location problem**, the run's log and pause reason say
which service answered what. `npm run egress` shows the same, plus your public IP.

| The reason says | What it means | What to do |
|---|---|---|
| `Could not determine location (onetrust: …; ipinfo: HTTP 429 (rate limited) …)` | Both services failed, and your public IP changed since the last good check | Usually the VPN reconnected to a new address while the services were rate limited. Wait a few minutes and resume. For ipinfo, a free token raises its limit: set `IPINFO_TOKEN` in `.env`. |
| `ipinfo says GB; this pass needs one of AT/BE/…` | The VPN moved you to a server outside the EU, or the services disagree about your exit | Pick a fixed EU server (Germany) in the VPN instead of "fastest" or automatic, and turn off automatic server switching. |
| `onetrust says US-TX …` | Your traffic left the VPN: it disconnected, or split tunnelling sends this traffic outside it | Reconnect, and make sure the VPN carries all traffic (full tunnel), not only company addresses. |
| `… timed out after 10 s (3 tries)` | The VPN connection is slow or dropping | Try another server, or fewer sites in parallel (`SCAN_CONCURRENCY=2`). |

A 10-page site takes a few minutes per pass (four browser sessions of up to 10 pages each).
By default, three sites run in parallel, with no more than one at a time per host.

You can also start passes from the dashboard: **Start › Compliance scan** shows the location
check, and **Activity** shows the progress and a live log.

## Look at the results

```bash
npm run dev
```

Open the address it prints, normally http://localhost:4300. It listens only on this machine.
If port 4300 is busy, the server uses the next free port and prints which one. To pick a
port yourself, set `PORT` in `.env`.

### The layout

The **sidebar** has every page:

| Section | Pages |
|---|---|
| | **Overview**, **Sites** |
| Monitor | **Issues**, **Cookies**, **Scans**, **Reachability** |
| OneTrust | **Scan schedules**, **Script publishing**, **Unknown cookies**, **Coverage and onboarding** (see [OneTrust module](#onetrust-module)) |
| Admin | **Site inventory** (import the site list), **Scanners**, **Activity and logs**, **Settings** |

The **header** is the same on every page:

- **Find a site:** type part of a name, address or organization and press Enter. Sites opens
  with that search, offline sites included.
- **Activity:** the number of jobs running. Click it for the Activity panel: every
  compliance scan, the reachability check and the OneTrust job, with progress, **Stop**,
  **Resume**, the log and **Diagnostics**. Starting anything opens it.
- **Start:** **Compliance scan…** or **Reachability check…**. Both open one dialog: the
  locations, which sites (the selected sites, all sites, new sites; for a check also offline
  sites, dead sites or a pasted list), pages per site, and **Check reachability first**.
  Pages open the same dialog with the sites filled in: **Scan this site** on a site's page,
  **Scan…** and **Check reachability…** when rows are selected on Sites.
- In the cloud, your name and **Sign out**.

**Filters live in the address.** Every filter, search and sort on Sites, Issues, Cookies,
Reachability and Site inventory is part of the page's address (for example
`#/sites?q=survey&online=all&sort=-last`), so a filtered view survives a reload and can be
bookmarked or sent to someone. **Clear filters** empties them. Old addresses still work:
`#/unreachable` opens Reachability and `#/import` opens Site inventory.

**Selecting sites.** On Sites, tick rows (or the header box for the whole page, or **Select
all N in this view** for every page of the current filters). The bar that appears starts a
scan or a reachability check of just those sites.

**Locally**, the Start dialog shows where this machine's internet traffic appears to come from,
and which pass it matches (US, California or EU). Click **Check location again** after you
connect or disconnect the VPN. The pass that matches is picked; you can pick another, and the
scan checks the location before it starts. The same location check is on **Settings** and
**Scanners**. **In the cloud**, the dialog lists the approved scanners' locations instead, and
only admins can start scans and checks.

- **Overview:** status by jurisdiction, the issues across the most sites, blocked sites, and
  **Needs attention** (live sites not in OneTrust, scripts to publish, unknown cookies,
  onboarding, new sites), each a link to the matching view.
- **Sites:** a sortable, filterable table with one status per jurisdiction. It opens on
  **Live sites** (sites whose latest scan or check found them live; not offline, dead, down,
  redirecting or unchecked). **Show** switches to *Not live*, *Not offline*, *Offline and dead*
  or *All sites*. **OneTrust** narrows to *In OneTrust*, *Not in OneTrust*, *Needs a publish*,
  *Unknown cookies*, *Onboarding* or *New from OneTrust*, and the OneTrust column says where
  each site stands. Click a row to see findings with evidence, each scenario, screenshots,
  cookies and trackers, and its OneTrust panel: the website it matches (with **Correct the
  match**) and its script tag.
- **Issues:** findings grouped by check and subject (for example, one cookie across many
  sites). Use “Export all findings (CSV)” to send results on.

Long lists come in pages: Sites, Site inventory (which also has a search box), Reachability,
Cookies, Scans, a site's history, cookies and trackers, the rows under each issue, the
sites listed for a cookie, and the reachability check results. Above the list (and below
it, when the page is long) are the row count, first / previous / next / last, a page
number box (type a page and press Enter) and **Rows per page**: 25, 50, 100, 250 or All.
Each list remembers its own page size in this browser. The server does the filtering,
sorting and paging, so the browser loads only the rows on the page you're looking at; the
filter menus come with the page. Changing a filter, search or sort goes back to page 1, and
a link to one cookie opens the page it is on. (The API still returns a whole list when the
request has no `page` or `size`, for scripts and exports.) Tables sort names
in natural order, so `site2` comes before `site10`. Inline lists of site links, such as
the sites under an issue, show the first 20 and then **and N more**.

A summary in the terminal:

```bash
npm run report
```

### Cookies

The **Cookies** page lists every cookie seen on the scanned sites, from each site's latest scan
in every location. By default, names that differ only by an ID are shown together: the GA4
cookies `_ga_ABC123` and `_ga_XYZ789` are one entry, `_ga_*`. Choose **Each name** to split them.
The patterns come from the cookie database's wildcard entries (`_ga_*`, `AMCV_*`,
`_hjSession_*`, …); for cookies it doesn't know, ID-like parts of the name (numbers, hashes,
tag IDs such as `G-…` or `UA-…`) become `*`.

Each entry shows the platform, the owner (data controller), the category, a description, the
stated retention and the lifetime actually seen, the domains it was set on, OneTrust's group and
the site's own OneTrust description, and on how many sites it was set before any choice, after
reject and with GPC on. Open an entry to see every site that sets it and every finding about it.
Search by name, platform, owner, description, domain or site, and filter by category, platform,
party, when it was set, findings, organization and location. **Export CSV** downloads the list.

Cookie names in findings (the Issues view and each site's page) link to their entry here. The
Issues view groups cookie findings the same way: **Group cookies by** similar names (default),
platform, or exact name.

Descriptions, owners and retention come from the Open Cookie Database. After pulling this
change, the bundled copy already has them; `npm run kb:update` refreshes it.

### Unreachable sites (the Reachability page)

The **Reachability** page (formerly the Unreachable tab) lists sites the scanner couldn't reach in any location, from each
site's latest scan, plus rows of the imported list that have no usable URL. Each entry has
one or more tags, grouped as:

- **Dead:** name doesn't resolve, start page 404/410, parked domain, no site on the host,
  redirect to a broken page.
- **Offline:** connection failed, timed out, certificate/TLS problem, server error (5xx).
- **Blocked:** bot protection (challenge, CAPTCHA, 403, 429), sign-in required.
- **List problem:** empty URL, invalid URL (kept from the last imports).
- **Other:** redirects to another site, scanner error, *Some locations only* (reachable from
  another location, which may mean geo-blocking), *Inventory check* (found dead by
  `npm run inventory -- --probe`, so the importer left it out of the list).

**Redirects.** Every scan records the start page's redirect chain: each URL and the status it
answered (301, 302 and so on), down to the page it ended at. A start URL that redirects to a
page that fails gets both tags, for example *Only redirects to another site* and *Start page
404/410* plus *Redirect to a broken page*, and the row shows the whole chain. A redirect that
stays on the same host, or only adds or drops `www.`, isn't counted as redirecting away. The
site page shows the chain too. The inventory check reports the same case as "redirects to …,
which returns 404" and no longer adds the broken target as a site to scan.

Search by URL, name, organization, owner or reason. Filter by group (the cards at the
top), tags (any or all of the ones picked), organization, the location that failed,
where the problem was found, and status (dead, failing, active). Sort by any column. **Export CSV** downloads the whole report
(not only the filtered rows). Replacing the list clears the kept list problems; adding and updating
keeps them.

### Redirects to another site

Only pages on a site's own host are assessed for it. When the start URL redirects to
another host:

- **No pages of its own:** the site's status is **Redirected**, and the Sites page shows where
  it goes (→ host, linked when that host is in the list, otherwise marked *not listed*).
  Nothing the target site does counts for it. The target is assessed as its own site. With
  no content of its own there is nothing to assess, so this counts as a **failure** in site
  health: the site is on the Reachability page (*Only redirects to another site*), and after
  3 in a row it is offline and dead, and passes skip it. If it later serves pages of its own,
  the next scan or check brings it back.
- **Pages of its own:** if the host's sitemap, or the pages found by an earlier scan, include
  pages it serves itself (for example a sign-in page), the scan starts again from that page in a fresh browser, so nothing from
  the redirect target is counted, and the site is assessed on its own pages. The Sites page
  notes *start page redirects*. It counts as answering, and keeps being scanned.
- A redirect to a page that fails is **Not live**, noted *broken redirect*.
- A redirect that stays on the same host (for example `/` → `/en/home`) is followed and
  scanned normally.

**Host switch.** When the listed host sends visitors to another host of the same domain
(`example.com` → `www.example.com`, or a subdomain to the main domain), the site also gets a
*host switch* note and an info finding, *Host switch on the same domain*. A cookie banner set
up for one host may not show, or may not keep the visitor's choice, on the other. It isn't
a failure and doesn't change the status. The Issues page lists every site it applies to.

Scans stored before this change are re-scored when the server starts (rules `2026-12-r4`),
so redirect-only sites change from Non-compliant to Redirected without rescanning.

### Reachability check and dead sites

**Reachability check.** One check answers "is this site reachable?" for any list of sites.
For each site it sends one plain request and then loads the start page once in the browser.
The result is one of these:

| Result | Meaning |
|---|---|
| **Live** | The start page loads a real page. |
| **Redirected** | The start page sends visitors to another site, which loads. |
| **Blocked** | The site answered, but bot protection or a sign-in page kept the checker out. It is reachable. |
| **Down** | No working page: the name doesn't resolve, the connection fails or times out, or the page is a 404/410, parked, a hosting "no site here" page, a certificate or server error. |
| **Checker error** | The checker itself failed (for example the browser closed). It says nothing about the site. |

A site whose name doesn't resolve, or that refuses connections over HTTPS and HTTP, is Down
without a browser load. Bot walls and sign-in pages count as reachable.

**Running it on its own.** Use **Start › Reachability check**, or the buttons in the
**Reachability check** panel at the top of the **Reachability** page, which open the same dialog:
- **Check offline sites (N):** every offline site, dead ones included. Use it to see whether
  anything has come back.
- **Check dead sites (N):** only the sites marked dead.
- **Check all sites (N):** every company-owned site in the list.
- **Check a list:** paste addresses or host names, one per line, then click *Start check*.
  Entries that match the site list are recorded like any other check. Entries that don't
  match are checked but not recorded.
- **One site:** click *Check reachability* on the site's page.
- **Selected sites:** tick them on Sites, then *Check reachability…*.

The results table shows each site's result, the detail, its status now (online, offline,
dead) and what changed. Click a result count to see only those sites. *Stop* (here or in
Activity) ends a check early. Click the panel's header to collapse it; collapsed, it shows the last check in one
line, or the progress of one that is running.

**Before a compliance scan.** The Start dialog has a **Check reachability first** box, ticked
by default. Sites
the check finds Down are stored as *Not live: Reachability check: …* and are not scanned;
sites it finds Redirected with no pages of their own are stored as **Redirected** and are not
scanned either. Both carry the *Reachability check* tag here. Every other site gets the full scan. Untick the
box to save time when you know the sites are online; the browser scan then finds any that
are down itself. `REACHABILITY_CHECK=false` makes unticked the default.

**What a check counts.** Down counts a failure in site health, and so does Redirected: the
start page goes to another site and the host has no pages of its own (the check tries the
pages found by earlier scans and the sitemap, up to three), so there is nothing to assess.
Live and Blocked count as answering, which resets the failure count and brings an offline or
dead site back. A site whose start page redirects but that serves pages of its own is Live.
A checker error counts nothing. (In the cloud, the hub sends only the plain request: see the
deployment guide.)

**Failing and dead.** Each site keeps a record of its scans and checks:
- A scan or check that finds the site dead or offline is a **failure**: name doesn't resolve,
  connection refused or failed, timed out, certificate problem, start page 404/410, parked,
  no site on the host, redirect to a broken page, server error (5xx), or a start page that
  only redirects to another site, with no pages of its own.
- Bot protection, sign-in pages, and a start page that redirects while the host still serves
  pages of its own, count as **answering**. A
  scanner error counts as neither.
- Any answer resets the count. So a site that answers from one location and fails from
  another is never marked dead.
- After **3 failures in a row**, the site is marked **dead**, however long that took.
  Set `DEAD_AFTER_FAILURES` to change the number. (`DEAD_AFTER_DAYS` is no longer used.)
  Sites that already had that many failures under the old rule are marked dead when the
  server starts.

A failing site shows *Failing 2 of 3* on the Sites list, the site page and here. The
Reachability page's **Failed scans** column shows each site's failures in a row, and how many
of its last scans and checks failed (up to 40 are kept). Sort by it to see the worst first.

**Offline.** After **3 failures in a row** (`OFFLINE_AFTER_FAILURES`), a site is tagged
**Offline**, whatever the number of days. Dead sites are offline too. **Sites** and **Site
inventory** hide offline sites by default: pick *Offline sites* or *All sites* in their **Show**
filter to see them. An offline site that isn't dead is still scanned, and the first scan or
check that reaches it brings it back online.

A dead site stays in the list with all its history, but passes skip it. You can also mark a site dead by hand from its page (for
example, a site that was retired), with an optional note.

**Bringing a site back.**
- **A reachability check** that finds the site Live, Redirected or Blocked brings it back,
  and the next pass scans it. Check one site from its page, or every offline or dead site
  with **Start › Reachability check**. A parked page or a hosting "no site here" page is still Down.
- **By hand:** *Bring back* on the site page. A site someone marked dead by hand only comes
  back this way. A check that finds it working says so, but leaves it dead.

From the command line:

```bash
npm run check -- --offline
```

```bash
npm run check -- --site www.example.com,s-12
```

```bash
npm run check -- --sites my-list.txt
```

```bash
npm run check -- --list
```

With no options, `npm run check` checks every company-owned site. Choose sites with
`--offline`, `--dead`, `--online` or `--all`, with `--site` (ids, host names or addresses,
comma-separated), or with `--sites <file>` (one address per line, or a CSV with an address
column). `--no-browser` sends only the plain request. `--no-record` checks without recording
anything. `--list` lists the failing and dead sites. `--mark-dead <id or host> --note
"retired"` and `--restore <id or host>` do what the buttons on the site page do.

### How much to trust a finding

Each finding has a confidence level:
- **Confirmed:** seen directly. Any cookie category came from the site's OneTrust, the
  reviewed overrides (`kb/overrides.json`), or the vendor's own domain.
- **Likely:** seen directly, but a cookie's category was inferred from its name.
- **Check by hand:** depends on the scanner recognising a banner, a button or a link,
  which it may have missed.

The cookie database is matched carefully. A generic name such as `token`, `uid`,
`sessionid` or `locale` is classified only when it's set on the vendor's own domain;
otherwise it's unclassified, with a hint naming the vendor that uses that name. Name
prefixes shorter than four characters are not used.

The **All findings / Confirmed only** switch on **Settings** changes what counts toward
status. **All findings**: any high finding makes a site non-compliant, any medium finding
at risk. **Confirmed only**: only confirmed compliance findings count. Findings about
OneTrust setup or the scanner itself, and likely or check-by-hand findings, don't count;
a site with only those shows **Needs review**. Set `STATUS_MODE=confirmed` in `.env` to make
that the default. The Privacy team decides which is used for reporting. While *Confirmed only*
is on, the footer says so.

When the rules change, stored scans are re-scored when the server starts (no rescanning).
To do it yourself: `npm run rescore`. It prints which statuses changed.

## OneTrust module

The OneTrust tool (scan schedules, script publishing, unknown cookies) is merged in as the
app's second module ([`docs/MERGE-PLAN.md`](docs/MERGE-PLAN.md); steps 1 to 5 are built). Its
four pages are in the sidebar under **OneTrust**:

- **Scan schedules:** every OneTrust website, its last and next scan and its interval. Flags:
  *Needs schedule* (no next scan, or not one scan a month) and *Just set up*. Pick websites
  (or *Select the N that need a schedule*), choose the scanner (East US or North Europe),
  whether to spread the first scans over 7 days, and an optional email for results, then
  **Review schedule** and **Schedule N websites**. Scheduling replaces a website's current
  schedule; the banner script stays as it is.
- **Script publishing:** each website's test and production script (status, version, when),
  the cookies its last scan added or removed, and whether it needs a publish (a script not
  published, failed or still publishing, or cookie changes since the last production publish,
  with the reason). Pick websites (or *Select the N that need a publish*), choose production
  (test first, as OneTrust asks) or test, then **Review publish** and **Publish N websites**.
- **Unknown cookies:** cookies OneTrust found but hasn't categorized, one row per cookie
  (name and domain) across every website it is on. Each has a suggested category, its
  confidence and why: the votes of the knowledge base, the same cookie already categorized on
  other OneTrust websites, what our scans saw (which script set it, and whether it appears
  before consent), and optionally the model ([`docs/COOKIE-CATEGORIZER.md`](docs/COOKIE-CATEGORIZER.md)).
  **Show evidence** lists the votes and lets you set a different category per website. Pick
  cookies, check or change the category, then **Review categories** and **Set N cookie
  categories in OneTrust**: one decision applies to every website the cookie is on. **Save
  without OneTrust** keeps the decision here only; **Ask the owner** parks a cookie; **Reopen**
  undoes either. **Export CSV** lists every cookie with its decision, for setting by hand where
  OneTrust gives no cookie id. **Ask the model** (when set up) asks Claude about the cookies
  the other sources leave unsure; its answer is one more vote, always to review.
- **Coverage and onboarding:** live sites that are not in OneTrust, each with its best guess
  at a matching website, and the other checks (OneTrust websites not in the site list, sites
  whose page loads another site's script). Pick sites, choose the OneTrust organization and
  options, then **Review onboarding** and **Onboard N sites**. Each site then goes through
  *created*, *scanning*, *cookies to review* (held until its unknown cookies are decided),
  *published* and *script ready*, moved along by each refresh (or **Move along now**). The
  table shows each site's state and, when ready, the script tag to paste into the site.

Each page's filters and sort are in the address, so a filtered view can be bookmarked or
shared. **Refresh from OneTrust** (top right of each page) reloads that page's data; the page
says when its data is from. A change shows its review first (what will be sent, good for 60
minutes); **Apply** is off when the selection or options have changed since, when another
OneTrust job is running, when changes are switched off, or when you aren't a OneTrust admin.
Afterwards the page shows each website's result, and the list is loaded again. **Activity**
shows a running OneTrust job, **Activity and logs** lists every change made to OneTrust from
here, and **Settings** shows whether changes are switched on and whether you may make them.

**Set up.** Put the OneTrust client credential in `.env` (see `.env.example`), then restart the
server. These are the names the old tool used:

```
ONETRUST_HOST=app.onetrust.com
ONETRUST_CLIENT_ID=...
ONETRUST_CLIENT_SECRET=...
```

**How it works.**
- **Reads come from a snapshot.** A *refresh* loads every website, its test and production
  script status, and the cookies still Unknown, from OneTrust, and saves them in
  `data/onetrust/snapshot.json` with the time. It takes a while (two script calls per website
  plus cookie lookups), so it runs in the background. The lists read the snapshot at once.
- **Changes are reviewed, then applied.** Send a schedule or publish with `"dryRun": true`: the
  answer shows exactly what would be sent and a `reviewId`. Send it again with
  `"dryRun": false, "confirm": true` and that `reviewId` to apply it. The server applies only
  what was reviewed: same websites, same options, same person, within 60 minutes, once. A
  schedule keeps the reviewed dates.
- **Every change is in the audit log**, `data/onetrust/audit.jsonl`: who, when, the websites and
  options, and each website's outcome.
- **One OneTrust job at a time** (refresh or change). Each OneTrust call is in the log
  (`npm run logs -- --event onetrust.call`), without tokens.
- `ONETRUST_WRITES=false` switches off every change.
- **Sites and websites are matched** by host, then the `www.` twin, then the registrable
  domain (a domain-only match is a guess, not "in OneTrust"); a manual match on the site page
  wins. Each refresh adds OneTrust websites that match no site to the site list, tagged
  `new` (see **Site inventory › Import history**). New sites are checked every other day until
  one is found online (the tag is then removed) or fails 3 checks (dead).

**From the terminal** (with `.env` set; no server needed):

| Command | Does |
|---|---|
| `npm run onetrust -- refresh` | Reload the snapshot and add unmatched websites to the site list |
| `npm run onetrust -- advance` | Move onboarding sites along |
| `npm run onetrust -- suggest` | Ask the model about unsure cookies (needs `COOKIE_MODEL=bedrock`) |
| `npm run onetrust -- promote` | Copy vendor cookie decisions into `kb/overrides.json`, to commit |
| `npm run check -- --new-sites` | The every-other-day check of new sites that are due |
| `npm run categorize:eval` | Score the categorizer against cookies OneTrust already has categorized |

**The API**, for scripts (PowerShell, with the server running):

```powershell
Invoke-RestMethod http://localhost:4300/api/onetrust/status
```

```powershell
Invoke-RestMethod -Method Post http://localhost:4300/api/onetrust/refresh -ContentType application/json -Body '{}'
```

```powershell
Invoke-RestMethod http://localhost:4300/api/onetrust/job
```

When the job's `state` is `done`, the data is in `/api/onetrust/websites`, `/api/onetrust/scripts`
and `/api/onetrust/unknown-cookies` (these also open in the browser). A monthly scan schedule
for one website, reviewed and then applied (use one of the low-risk sites chosen for first writes):

```powershell
$api = "http://localhost:4300/api/onetrust"
$body = @{ domains = @(@{ domainId = "<website id from /websites>"; domainName = "<its name>" }); geoLocation = "eastus"; stagger = $false; emailRecipient = ""; dryRun = $true; confirm = $false }
$review = Invoke-RestMethod -Method Post "$api/schedule" -ContentType application/json -Body ($body | ConvertTo-Json -Depth 5)
$review.requests
```

```powershell
$body.dryRun = $false; $body.confirm = $true; $body.reviewId = $review.reviewId
Invoke-RestMethod -Method Post "$api/schedule" -ContentType application/json -Body ($body | ConvertTo-Json -Depth 5)
Invoke-RestMethod "$api/job"
```

Publishing works the same way at `$api/scripts/publish`, with
`@{ domains = @(...); scriptType = "production"; publishTestFirst = $true; dryRun = $true; confirm = $false }`.
`Invoke-RestMethod "$api/audit"` lists the changes made.

| Route | Does |
|---|---|
| `GET /api/onetrust/status` | Configured or what is missing, the host, writes on or off, what you may do, snapshot times, the current job |
| `GET /api/onetrust/websites` · `/scripts` · `/unknown-cookies` | The snapshot's websites, script status, unknown cookies with a suggested category |
| `POST /api/onetrust/refresh` | Reload the snapshot; `{"parts": ["websites"]}` for only some of `websites`, `scripts`, `cookies` |
| `GET /api/onetrust/job` | The current or last job: progress, outcomes, errors |
| `POST /api/onetrust/schedule` | Monthly OneTrust scans: review (`dryRun`), then apply (`confirm` + `reviewId`) |
| `POST /api/onetrust/scripts/publish` | Publish test or production scripts: review, then apply |
| `POST /api/onetrust/cookies/categorize` | Set cookie categories in OneTrust: review, then apply (`items: [{key, categoryId, overrides?}]`) |
| `POST /api/onetrust/cookies/decisions` · `/cookies/reopen` | Record decisions or "ask the owner" without OneTrust; reopen them |
| `GET /api/onetrust/cookies/export.csv` · `/cookies/promotions` | Every unknown cookie with its decision; vendor decisions ready for the knowledge base |
| `POST /api/onetrust/cookies/suggest` | Ask the model about the open, unsure cookies (background job) |
| `GET /api/onetrust/coverage` · `/coverage.csv` | Live sites not in OneTrust, and the other checks |
| `POST /api/onetrust/links` | Correct a site's match: `{siteId, domainId}`, `{siteId, domainId: null}` (no website) or `{siteId, clear: true}` |
| `POST /api/onetrust/onboard` | Onboard sites: review, then apply |
| `GET /api/onetrust/onboarding` · `POST /onboarding/advance` · `POST /onboarding/<siteId>/retry` | Onboarding states; move along now; retry a failed site |
| `GET /api/onetrust/audit` | Changes made to OneTrust, newest first |

In the AWS deployment, changing OneTrust needs the OneTrust admin Okta group (not the admin
role), and the secret is in Secrets Manager ([`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) §7.7).

## Logs and troubleshooting

Everything the scanner and the dashboard do is logged as structured events in
`data/logs/<date>.jsonl` (one JSON object per line, kept 30 days). Each event has a level,
an event name, the run, location and site it belongs to, how long it took and, for errors,
the stack. Secrets are never logged, and IP addresses are masked.

- **In the dashboard:** a run's log on the **Scans** page marks warnings and errors, and can
  show only those. **Download diagnostics** (also on each past run) saves everything about
  the run as one JSON file: its log, every event, each location check with what each service
  said, failures counted by cause, and the versions and settings in use. It is safe to send
  to whoever is helping you troubleshoot.
- **From the command line:**

  ```bash
  npm run logs -- --level warn                  # problems in the last 24 hours
  npm run logs -- --run <run id>                # one run, start to finish
  npm run logs -- --site www.trimble.com --hours 168
  npm run logs -- --event location              # every location check
  npm run diagnostics                           # the latest run's diagnostics file
  ```

- **More detail:** set `LOG_LEVEL=debug` in `.env` to log every scan step with its time.
  Leave it at `info` normally.

What to look for:

| Event | Tells you |
|---|---|
| `location.check` | What each geolocation service answered, its HTTP status, tries and time, and whether the IP changed |
| `site.failed` | The step the site was in, a short cause (`Timeout`, `net::ERR_NAME_NOT_RESOLVED`, …), and the stack |
| `site.done` | Status, findings, pages, page errors and the slowest steps |
| `browser.crash` | The browser died (often memory). The next site starts a new one. |
| `run.done` | Totals, and failures counted by cause |

## Version

The dashboard's footer shows the version, the build (git commit) and the rule set, for
example `v0.4.0 · build 720a5b2 · rules 2026-12-r4`. Every log event and diagnostics file
records them too. [`CHANGELOG.md`](CHANGELOG.md) lists what each version changed and how to
release a new one.

## After pulling changes

Restart the server after every `git pull`: press Ctrl+C in its window, then run `npm run dev`
again (with `npm start`, run `npm run build` first). The page picks up new code by itself,
but the server keeps running the old code until it restarts. A new tab then fails with a
message that says so. Run `npm install` too if `package.json` changed.

## Tests

```bash
npm test
```

```bash
npm run test:e2e
```

The end-to-end tests start local fake websites (no banner; a good banner; a banner that
ignores reject; a fake OneTrust site with EU, California and default rules; a bot
challenge; a not-found page) and scan them with real Chromium. Browser tests then drive the
dashboard, and the OneTrust pages against a fake OneTrust (refresh, filters, review then
apply). They need no internet.

## Configuration

See `.env.example`. Common settings: `MAX_PAGES`, `SCAN_CONCURRENCY`, `SETTLE_MS`,
`BROWSER_CHANNEL` and `HEADFUL`.
`DARK_PATTERN_CHECKS=false` skips the three banner-design visits, and `LINK_CHECKS=false`
skips opening links, for a faster scan. `REACHABILITY_CHECK=false` unticks *Check
reachability first* by default (the old name, `QUICK_CHECK`, still works). `DEAD_AFTER_FAILURES` (default 3) sets when a site
is marked dead, and `OFFLINE_AFTER_FAILURES` (default 3) when it is tagged offline.

The cookie knowledge base is the Open Cookie Database (`kb/ocd-cookies.json`,
Apache-2.0), plus Privacy-owned overrides in `kb/overrides.json`. The tracker list is in
`kb/trackers.json`. Refresh the database with `npm run kb:update`.

## Deploy to AWS

[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) is the complete guide: account preparation, the
settings file, sign-in with Okta, scanner registration and approval, the scanner image, deploy order, smoke test,
operations, updates, costs, teardown and troubleshooting. In short:

```bash
cp infra/environments/example.json infra/environments/dev.json   # then edit it
npm ci && npm test && npm run build:cloud
npm run cdk -- bootstrap aws://<account>/us-east-1 aws://<account>/us-west-1 aws://<account>/eu-central-1 -c env=dev
npm run cdk -- deploy Ccm-dev-Hub -c env=dev          # then register <Url>/auth/callback with the IdP
npm run cloud -- secret --env dev                     # the IdP client secret
npm run cdk -- deploy "Ccm-dev-Scanner-*" -c env=dev
```

Data from a local trial can be moved in with `npm run cloud -- push-data --env dev`.

## Not in this milestone

There is no model-assisted review yet (the vendor is still to be decided), no import of OneTrust
websites into the site list and no link between a site and its OneTrust website (step 4 of the
merge plan), and no removal of
findings by the Privacy team. Sign-in exists only in the AWS
deployment.
See `docs/DESIGN.md` §10.

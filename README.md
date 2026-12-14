# Cookie Compliance Monitor

Scans Trimble-owned websites in a real browser and reports whether their cookies and
trackers behave correctly for each jurisdiction (EU opt-in, California opt-out, and a
Texas/US reference). Where OneTrust is the consent platform, it also checks that cookies
behave the way OneTrust is configured. Results go to a local, sortable and filterable
dashboard, with an issue view that shows problems shared by many sites.

This is the **M0 local trial**. It runs on your own machine, stores everything as JSON
under `data/` (git-ignored), and has no sign-in. The design is in
[`docs/DESIGN.md`](docs/DESIGN.md).

## What it does for each site

1. **S0 – no choice made.** Loads the start page and up to 10 pages on the exact same host
   (configurable), without touching the banner. Records cookies, tracker requests,
   storage keys, privacy and “Do Not Sell or Share” links, plus a screenshot.
2. **S1 – reject / opt-out.** Fresh browser. Clicks reject on the banner, or reject in
   the settings layer (or the opt-out link in California), then reloads to check the
   choice is remembered, and crawls the same pages.
3. **S2 – accept.** Fresh browser. Clicks accept and crawls the same pages. This gives the
   full cookie inventory.
4. **S3 – GPC** (California and Texas). Fresh browser with the Global Privacy Control
   signal on.
5. **OneTrust sites:** records the geolocation rule served, the active groups, and the
   category of each cookie. It then reloads with OneTrust's geolocation answer forced to
   the pass's jurisdiction and flags any disagreement with the real-location result.

Checks are deterministic rules (see `scanner/checks.ts`). Each site gets one status per
jurisdiction: compliant, at risk, non-compliant, not testable (blocked), not live, or
reference (Texas, by default).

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

You can also load the list from the dashboard's **Site list** page.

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
before it starts and every 50 sites, and pauses if it is wrong.

Check where you appear to be at any time:

```bash
npm run egress
```

**1. Texas pass** (normal connection):

```bash
npm run scan -- --pass texas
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
- `--max-pages 5` sets the page cap for this run.
- `--headful` shows the browser window.
- `--fresh-crawl` rediscovers pages instead of reusing the list from the last 7 days.
- `--resume <RUN_ID>` continues a paused or stopped run.

A 10-page site takes a few minutes per pass (four browser sessions of up to 10 pages each).
By default, three sites run in parallel, with no more than one at a time per host.

You can also start passes from the dashboard's **Scans** page, which shows the location
check, progress and a live log.

## Look at the results

```bash
npm run dev
```

Open the address it prints, normally http://localhost:4300. It listens only on this machine.
If port 4300 is busy, the server uses the next free port and prints which one. To pick a
port yourself, set `PORT` in `.env`.

The header shows **Scanning from** with the location this machine's internet traffic
appears to come from, and which pass it matches (Texas, California or EU). Click it to
check again after you connect or disconnect the VPN. **Scan now** in the header, and
**Scan this site** on a site's page, start a pass from this machine. Start is disabled
when the location matches no pass. These controls are for local trials only: they go
away when regional scanners take over, and setting `SCANNER_MODE=cloud` hides them now.

- **Overview:** status by jurisdiction, the issues across the most sites, and blocked sites.
- **Sites:** a sortable, filterable table with one status per jurisdiction. Click a row
  to see findings with evidence, each scenario, screenshots, cookies and trackers.
- **Issues:** findings grouped by check and subject (for example, one cookie across many
  sites). Use “Export all findings (CSV)” to send results on.

A summary in the terminal:

```bash
npm run report
```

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

The **All findings / Confirmed only** switch in the header changes what counts toward
status. **All findings**: any high finding makes a site non-compliant, any medium finding
at risk. **Confirmed only**: only confirmed compliance findings count. Findings about
OneTrust setup or the scanner itself, and likely or check-by-hand findings, don't count;
a site with only those shows **Needs review**. Set `STATUS_MODE=confirmed` in `.env` to make
that the default. The Privacy team decides which is used for reporting.

When the rules change, stored scans are re-scored when the server starts (no rescanning).
To do it yourself: `npm run rescore`. It prints which statuses changed.

## Tests

```bash
npm test
```

```bash
npm run test:e2e
```

The end-to-end tests start local fake websites (no banner; a good banner; a banner that
ignores reject; a fake OneTrust site with EU, California and default rules; a bot
challenge; a not-found page) and scan them with real Chromium. They need no internet.

## Configuration

See `.env.example`. Common settings: `MAX_PAGES`, `SCAN_CONCURRENCY`, `SETTLE_MS`,
`BROWSER_CHANNEL`, `HEADFUL`, and `JURISDICTION_US_TX_REGIME=opt-out` to score Texas.

The cookie knowledge base is the Open Cookie Database (`kb/ocd-cookies.json`,
Apache-2.0), plus Privacy-owned overrides in `kb/overrides.json`. The tracker list is in
`kb/trackers.json`. Refresh the database with `npm run kb:update`.

## Not in this milestone

There is no model-assisted review yet (the vendor is still to be decided), no sign-in,
no OneTrust API import, no removal of findings by the Privacy team, and no database.
See `docs/DESIGN.md` §10.

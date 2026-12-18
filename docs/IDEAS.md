# Future ideas

Features to build later. Nothing here is scheduled. Each entry says what it is, what already
exists to build on, and the questions to answer before starting. The larger planned phases are
in [`DESIGN.md`](DESIGN.md) ("Phase 2+").

## 1. Scheduled recheck of the dead list

**What.** Run the reachability check on every dead site on a schedule (for example weekly),
so sites that come back online return to the scan list without anyone clicking a button.

**What exists.**
- The reachability check runs on the dead list already: *Check dead sites* on the Unreachable
  tab, `POST /api/reachability/check` with `{ "filter": "dead" }`, and
  `npm run check -- --dead`. A site it finds Live, Redirected or Blocked is brought back.
- In the cloud, the hub's check confirms offline sites with a scan from the home (US)
  scanner, so a scheduled run there costs one small scan run.
- The hub already runs scheduled sweeps (EventBridge Scheduler); a second schedule can start the check.

**To decide.**
- How often, and at what time. Weekly is cheap; daily brings sites back sooner.
- Whether to also check the offline sites that aren't dead yet.
- Whether a site that comes back gets a full compliance scan straight away, or waits for the
  next sweep.
- Who hears about it: a line in the dashboard, or a notification (see idea 2).

## 2. Jira tickets for non-compliant sites

**What.** When a scan finds a site non-compliant, open a Jira ticket for it automatically.

- **People:** the site's owner, plus others in marketing (for example a marketing group or
  named watchers).
- **Content:** the findings, each with a link to it in the dashboard, plus links to:
  - the site's page in the dashboard;
  - the site's OneTrust instance (its domain or script in OneTrust);
  - the site itself.

**What exists.**
- Each scan has its findings, severities and status per location (US, California, EU), and the
  dashboard has a page per site and per issue to link to.
- The site list carries owner names and organization from the import.
- Scans record the OneTrust domain script id they found on the page (`domainScriptId`).
- Secrets Manager holds credentials in the AWS deployment, so a Jira API token can go there.

**To decide.**
- **Jira:** Cloud or Data Center; which project and issue type; required fields.
- **When to open a ticket:** only when a site *becomes* non-compliant, or for every scan that
  finds it so; which severities and locations count; whether confirmed findings only.
- **One ticket per site, or per site and location.** Later scans should update the open
  ticket (new or fixed findings), not open another one.
- **Closing:** close or comment on the ticket when a later scan finds the site compliant, or
  leave that to people.
- **People:** how a site owner maps to a Jira user (email, or a Jira account id), and who in
  marketing is added (a fixed group, or per organization). What happens when a site has no
  owner.
- **OneTrust link:** the address format of the OneTrust console for a domain, and where it
  comes from (worked out from the scan, or a column in the site list).
- **Dashboard links:** the dashboard's public address (the hub URL behind sign-in).
- **Testing:** a test project in Jira, so tickets can be checked before they reach owners.

Related: the owner workflow and notifications in [`DESIGN.md`](DESIGN.md) (§6.5a and
"Phase 2+"). Tickets could later replace or feed that workflow.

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

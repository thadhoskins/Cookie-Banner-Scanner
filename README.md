# Cookie Consent tools

Three tabs:

1. **Scan schedules** — sets every website in OneTrust Cookie Consent to one scan per month. The Cookie Consent app has no bulk monthly schedule, so this app calls `POST /api/cmp/v1/webscans/domains/schedule` with `intervalType` `MONTH` and `timeInterval` `1`.
2. **Script publish** — loads each website’s script publish status and date (`GET /api/cmp/v1/domains/{domainId}/script-details`), then cookie deltas for every completed scan after that publish (`.../scans/{scanId}/scandelta`). Each delta is vs the previous scan only, so counts are summed across post-publish scans. New cookies do not appear in the banner until publish; **Needs publish** when the script is unpublished or those aggregated adds/removes are non-zero. Select sites, **Review publish**, then **Publish scripts** via `PUT /api/cmp/v1/domains/publish`. Production publish can publish test first (OneTrust requires a recent test publish). Last publish settings are reused (empty body).
3. **Unknown cookies** — lists cookies still in Unknown / NEW, suggests a OneTrust category (`C0001`–`C0005`) from similar reviewed cookies in your tenant and a known-cookie catalog, and shows discovery time plus the reason for the suggestion. Suggestions are advisory; apply them in OneTrust Categorizations after review.

## Secrets

Add these as app secrets. Do not put them in a file.

| Name | Value |
| --- | --- |
| `ONETRUST_HOST` | App hostname, such as `app.onetrust.com`, `app-eu.onetrust.com`, `app-uk.onetrust.com`, `app-de.onetrust.com`, or `app-apac.onetrust.com` |
| `ONETRUST_CLIENT_ID` | Client credential from Global Settings |
| `ONETRUST_CLIENT_SECRET` | Client credential secret |

Create the credential in the organization that owns the websites and include the **COOKIE** scope. `COOKIE_READ` can list websites and cannot schedule scans.

## Run

```bash
npm install
npm test
npm run dev
```

Load websites, review the monthly schedule, then schedule the scans. Spreading the first run is on by default and evenly distributes selected sites across the next 7 days. Schedules are sent in batches of at most 5 domains (OneTrust’s per-request limit). Use the list filter to show only sites that still need a schedule, or only sites just set up in this session (for manual batches). Scanner region is East US or North Europe.

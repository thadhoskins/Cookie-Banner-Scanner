# Cookie scan schedules

Sets every website in OneTrust Cookie Consent to one scan per month. The Cookie Consent app has no bulk monthly schedule, so this app calls `POST /api/cmp/v1/webscans/domains/schedule` with `intervalType` `MONTH` and `timeInterval` `1`.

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

Load websites, review the monthly schedule, then schedule the scans. Spreading the first run is on by default so the sites do not all scan on the same day. Scanner region is East US or North Europe.

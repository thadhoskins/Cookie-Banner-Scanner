# Cookie Compliance Monitor — Design (Draft v0.2)

Status: **Draft for review.** Open questions are collected in §12; items marked
**[ASSUMPTION]** are defaults I picked so the design could move forward and
should be confirmed or overridden.

**Decisions so far (v0.2):**

| Topic | Decision |
|---|---|
| Scale | **500+ sites.** Scanners scale out horizontally; sweeps are scheduled in tiers (§5.6). |
| OneTrust | **About 10% of sites** use OneTrust. The engine must work without OneTrust: OneTrust verification is an extra layer, not the core (§5.3a). OneTrust sites arrive **in the import**; API credentials are available if needed. The tool **deduplicates** across sources (§4.3). |
| Geo | **Both methods.** Real regional servers are the main method, since the OneTrust location override only helps the 10% of sites on OneTrust (§5.2). |
| AI | **Gemini is removed.** A model assists where it helps, but results must be **repeatable and consistent**, so model outputs are stored once and reused, never regenerated per scan (§6.6). |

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

## 3. Architecture

```
            ┌──────────────────────────────────────────────────────────┐
            │                      Web app (React)                     │
            │  Portfolio · Sites · Site detail · Issues · Cookies ·    │
            │  Runs · Settings (jurisdictions, checks, exceptions)     │
            └───────────────▲──────────────────────────────────────────┘
                            │ REST/JSON
            ┌───────────────┴──────────────────────────────────────────┐
            │                    API (Express, TS)                     │
            │  sites CRUD + CSV import · runs · results · issues ·     │
            │  exports · auth (SSO)                                    │
            └──────┬────────────────────────────┬──────────────────────┘
                   │ enqueue jobs                │ read/write
            ┌──────▼──────────┐          ┌──────▼──────────────────────┐
            │   Job queue     │          │  Postgres                   │
            │ (pg-boss on PG) │          │  sites, runs, observations, │
            └──────┬──────────┘          │  findings, issues, catalog  │
                   │                     └─────────────────────────────┘
       ┌───────────┼──────────────┐      ┌─────────────────────────────┐
       ▼           ▼              ▼      │ Object storage              │
  ┌─────────┐ ┌─────────┐   ┌─────────┐  │ screenshots, HAR, DOM snaps │
  │ Worker  │ │ Worker  │ … │ Worker  │──▶                             │
  │ EU egr. │ │ US-CA   │   │ generic │  └─────────────────────────────┘
  └─────────┘ └─────────┘   └─────────┘
   Playwright/Chromium scan workers (one job = site × jurisdiction)
```

- **Scan workers** are separate processes (containers) from the API so scans
  can scale out and run in different regions.
- **Queue:** `pg-boss` (on Postgres) avoids adding Redis for an internal tool.
  **[ASSUMPTION]**
- **Storage:** Postgres for structured data; object storage (GCS/S3) for
  evidence. SQLite plus the local disk is fine for local dev.
- **Hosting [ASSUMPTION]:** GCP Cloud Run (the app came from AI Studio and
  already targets Cloud Run). Workers run as Cloud Run Jobs in
  `europe-west3` (Frankfurt) and `us-west2` (Los Angeles), which gives real
  EU and California egress IPs without third-party proxies (see §5.2).

---

## 4. Site inventory

### 4.1 Import

CSV/XLSX upload (and later an API sync). Proposed columns:

| Column | Required | Notes |
|---|---|---|
| `url` | ✔ | Canonical start URL. Normalized; duplicates rejected. |
| `name` | | Display name; defaults to hostname. |
| `business_unit` | | For filtering/rollups. |
| `owner_email` | | Who fixes issues. |
| `jurisdictions` | | e.g. `EU;US-CA`. Defaults to the global default set. |
| `cmp_expected` | | `onetrust`, `none`, `other`. Lets us flag "expected OneTrust, found none". |
| `onetrust_domain_id` | | The `data-domain-script` GUID. Auto-discovered if blank. |
| `extra_paths` | | Additional pages to scan, e.g. `/contact;/store`. |
| `tags` | | Free-form. |
| `active` | | Paused sites keep history but aren't scanned. |

Import shows a **preview with diff** (new / changed / removed) before
committing. The import is an upsert keyed on normalized URL.

### 4.2 OneTrust sites

About 10% of sites are in OneTrust. They arrive **as part of the import**: a
OneTrust domain export, or rows with `onetrust_domain_id` filled in. API
credentials are available but **not needed for v1**. The scanner reads each
OneTrust site's published configuration from the page itself (§5.3b). The
API can be added later to pull cookie categories directly, or to detect
sites added to OneTrust but missing from the list.

### 4.3 Deduplication

There will be several imports (the main site list, the OneTrust export, later
re-uploads), and they will overlap. Sites are deduplicated in three passes:

1. **Normalization at import:** lowercase host, strip the default port,
   trailing slash, `index.html` and tracking query params. `http` and
   `https` count as the same site.
2. **`www.` folding:** `www.example.com` and `example.com` are treated as one
   candidate pair.
3. **Redirect resolution:** before a site is first scanned, a lightweight
   check follows redirects. Entries that land on the same final origin are
   merged, with the other URLs kept as **aliases** (e.g.
   `trimble.com/geospatial` → `geospatial.trimble.com`).

Merges are **proposed, not silent**. The import preview shows "these 3 rows
look like 1 site" and an admin confirms. Each field records its **source**
(which import set it), so a later import from one source doesn't overwrite
data from another. Conflicts, e.g. two different BU values, are flagged for
review.

**Shared configurations:** several distinct sites may use one OneTrust
domain-script, or one Google Tag Manager container. They stay separate sites,
but the shared ID is stored so the Issues view can group by it (§6.5).

---

## 5. Scan engine

### 5.1 One job = one site × one jurisdiction

For each job the worker runs a set of **scenarios**. Each scenario uses a
**fresh, isolated browser context** (no shared cookies):

| Scenario | What it does | What it proves |
|---|---|---|
| `S0 first-load` | Load, wait for network idle + settle time, no interaction. | What's set **before consent**. |
| `S1 reject` | Load, click "Reject All" (or open preferences → reject all → save), then reload and visit the extra pages. | Non-essential cookies/trackers are **blocked after opt-out**, and the choice persists. |
| `S2 accept` | Load, click "Accept All", reload, then visit the extra pages. | Baseline inventory. Catches cookies OneTrust doesn't know about. |
| `S3 gpc` | Load with `Sec-GPC: 1` header and `navigator.globalPrivacyControl = true`. | California (and other US states) require honoring opt-out preference signals. |

Which scenarios run is set **per jurisdiction** (e.g. EU: S0/S1/S2;
US-CA: S0/S1/S2/S3).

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
   California region (Cloud Run `us-west2` = Los Angeles). This is the most
   realistic: it also exercises CDN/server-side geo logic and tag-manager geo
   triggers. **Caveat:** we have to check that cloud IPs geolocate correctly
   in OneTrust's database. Other states/countries need a region or a proxy
   per jurisdiction.
2. **OneTrust geo override** — intercept OneTrust's geolocation lookup
   (`geolocation.onetrust.com/...`) with Playwright request routing and
   return the target country/state. This is cheap, deterministic, and covers
   any jurisdiction from one worker, but it **only tests OneTrust's
   decision**, not server-side geo behavior.

**Decision: both.** Since only ~10% of sites use OneTrust, the override
can't serve as the main method. Other CMPs and custom banners use their own
geo lookups, or server-side geo. So:

- **Real regional egress is the default for every site.** Workers run in an
  EU region and in California, plus one region per extra jurisdiction (or a
  geo proxy where no cloud region fits, e.g. a US state without one).
- **The OneTrust override is added for OneTrust sites.** It covers
  jurisdictions that have no egress location, and checks the egress results.
  If the two disagree for a site (real CA egress gets the global template,
  but the override gets the CPRA template), that is a finding in itself: the
  IP is misgeolocated, or the rule is misconfigured. Also set `Accept-Language`, timezone and
locale to match the jurisdiction. The exact OneTrust endpoints and response
shapes need to be **confirmed in a spike** (Phase 1, first task).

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
     controls. They're **stored on the site** and reused on every later
     scan, so discovery runs once per banner version, not once per scan.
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
`noai`/`noindex`-style meta tags, and AI-crawler opt-outs**. Separately:

- **WAF/bot management** (Akamai, Cloudflare, etc.) may block headless
  Chromium no matter what `robots.txt` says. That's an active block, not a
  signal. The clean fix is an **allowlist** for the scanner's egress IPs, or
  a secret header the WAF accepts. Evading bot detection is a poor substitute
  and should be the fallback. (See Q7.)
- **Identify scanner traffic** with a UA suffix and a header, e.g.
  `X-Trimble-Compliance-Scan: 1`, so web analytics can **filter it out**.
  Otherwise each scan inflates traffic numbers across the portfolio.
- **Consent-log pollution:** each "Accept"/"Reject" click may be recorded as
  a consent receipt in OneTrust if consent logging is on. Check with the
  OneTrust admins whether that matters.

### 5.6 Throughput at 500+ sites

**Estimate:** about 4 scenarios × ~20–30 s per scenario, plus extra pages,
comes to **~2–3 browser-minutes per site × jurisdiction**. 500 sites × 2
jurisdictions ≈ **35–50 browser-hours** per full sweep. Each new
jurisdiction adds about half that again.

**Design:**

- **Workers scale horizontally:** Cloud Run Jobs, N tasks per region, each
  running ~3–4 browser contexts. At 40 concurrent contexts per region, a
  2-jurisdiction sweep of 500 sites finishes in about **1–1.5 hours**.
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
- **Cost check:** at these volumes compute is modest (tens of vCPU-hours per
  week). Evidence storage (HARs, screenshots) is the cost to watch, so
  retention rules (§9) matter.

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
Colorado/Connecticut/Texas/Oregon…), add an entry and a check set. No code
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
| `GEO_METHOD_DISAGREE` | OneTrust | Medium | Real-egress and override scans got different OneTrust rules for the same jurisdiction. |
| `SCAN_BLOCKED` / `SCAN_ERROR` | all | Info | Couldn't complete. Shown as a separate "unknown" state, never as compliant. |

**Possible later checks:** banner dark patterns (reject button styled less
prominently than accept), cookie banner accessibility, and cookies set by
embedded third-party iframes.

### 6.3 Ownership

Privacy/Legal should own **which checks apply to which jurisdiction and at
what severity**. The tool provides the evidence. Checks are data (catalog
table plus code-implemented evaluators) and can be switched on or off per
jurisdiction without a deploy.

### 6.4 Status, not a fake-precise score

Each **site × jurisdiction** gets one status:

- **Non-compliant**: any open Critical.
- **At risk**: any open High.
- **Compliant**: only Medium/Low or none.
- **Unknown**: scan failed or was blocked.

A numeric score (weighted by severity) can be shown for sorting, but
**status** is what goes in the report. The model never sets status (§6.6).

### 6.5 Issues: site-level and portfolio-level

- A **Finding** is one check failing in one scan
  (`scan × check × subject`, where the subject is e.g. a cookie name or tracker
  domain).
- An **Issue** is a finding deduplicated across scans, keyed by
  `site × jurisdiction × check × subject`. It has `first_seen`, `last_seen`
  and `status`: `open` → `fixed` (auto-closed when a rescan no longer finds it)
  / `accepted-risk` (exception with reason, approver and expiry) /
  `false-positive`.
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
| **Assess the banner design** (dark patterns, e.g. reject less prominent than accept, or pre-ticked boxes) | Screenshot + extracted button styles | `{finding_ids[], evidence}` against a fixed rubric | Cached by banner fingerprint and screenshot hash. Findings show as **"model-assessed"**, and High+ ones need human confirmation before they count toward status. |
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
5. **The model never decides status.** It only supplies classifications and
   selectors, which deterministic checks then use.

**Volume:** after the first sweep, model calls happen only for *new* cookies
and *changed* banners. That's probably a few hundred calls a week across 500+
sites. The initial backfill (thousands of cookies) can use the **Message
Batches API** at roughly half the cost.

**Vendor [ASSUMPTION]:** Claude (`claude-opus-5-5`) via the Anthropic
TypeScript SDK, behind a small `ModelProvider` interface, so the vendor can be
swapped if Trimble's approved-vendor list requires it. It supports
structured outputs, image input (screenshots), and batch processing. Q8
asks about the vendor and data-handling approval.

---

## 7. Data model (core tables)

```
site(id, url, name, business_unit, owner_email, tags[], cmp_expected,
     onetrust_domain_id, extra_paths[], jurisdictions[], active, created_at)

jurisdiction(id, name, geo_json, regime, scenarios[], enabled)
check_def(id, title, description, remediation, regulation_refs[], default_severity)
jurisdiction_check(jurisdiction_id, check_id, severity, enabled)

scan_run(id, trigger[manual|schedule|api], requested_by, started_at, finished_at, scope_json)
site_scan(id, run_id, site_id, jurisdiction_id, geo_method[egress|override],
          status[ok|blocked|error], cmp_detected, cmp_version,
          ot_config_snapshot_id, started_at, duration_ms, error)
scenario_result(id, site_scan_id, scenario, final_url, banner_shown, consent_state_json,
                screenshot_key, har_key)
observed_cookie(scenario_result_id, name, domain, path, expires_at, secure, http_only,
                same_site, party, setter, kb_category, ot_category)
observed_request(scenario_result_id, url_host, url_path, type, tracker_vendor, consent_params_json)
ot_config_snapshot(id, domain_id, fetched_at, hash, raw_json)

finding(id, site_scan_id, check_id, subject, severity, evidence_json)
issue(id, site_id, jurisdiction_id, check_id, subject, status, severity,
      first_seen_scan_id, last_seen_scan_id, exception_reason, exception_by, exception_expires)

cookie_kb(id, pattern, is_regex, vendor, category, description,
          source[ocd|trimble|model|human], confidence, model_call_id, reviewed_by)

site_alias(site_id, url, source)                       -- dedup (§4.3)
site_field_source(site_id, field, source_import_id)    -- per-field provenance
import_batch(id, filename, source_kind[sites|onetrust|other], uploaded_by, at, summary_json)
banner_profile(site_id, jurisdiction_id, fingerprint, reject_sel, accept_sel, prefs_sel,
               source[cmp|human|model], model_call_id, verified_at)
model_call(id, task, prompt_version, model_id, input_hash, output_json, confidence, created_at)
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
6. **Runs**: queue/progress, failures and blocked sites, rerun.
7. **Settings** (admin): site import, jurisdictions, check catalog and
   severities, cookie KB, exceptions, schedules.

**Report output:** a per-site or per-BU PDF/CSV snapshot "as of" a date, for
sending to site owners or attaching to audit evidence.

---

## 9. Operations, security, retention

- **Auth:** SSO (Trimble IdP) with roles **viewer**, **site owner** (sees and
  annotates their own sites), and **admin** (imports, settings, exceptions).
  (Q9)
- **Scheduling:** a full sweep on a schedule (e.g. weekly), on-demand rescans
  of a site, a BU or the sites affected by an issue, and an automatic
  re-verify when someone marks an issue fixed.
- **Notifications:** new Critical issues or regressions go to the owner,
  plus a digest to the privacy team (email / Teams / Slack, Q10).
- **Retention:** structured results kept N years (audit trail); HAR files and
  screenshots kept N days. HARs from anonymous sessions shouldn't contain
  personal data, but they can contain tokens, so keep them access-controlled.
- **Secrets:** the OneTrust API client and the DB are in a secret manager; no
  keys in the repo.

---

## 10. Delivery plan

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Spike (≈1 wk)** | Playwright scan of ~10 representative sites: 2–3 on OneTrust, the rest a mix of other CMPs and no CMP, from EU and CA egress. Confirm the OneTrust config fetch and geo override, check that cloud IPs geolocate correctly, and find out which sites block headless browsers. Run a sample of the real import through dedup. | Evidence that scenario capture works without OneTrust, that the OneTrust comparison works, and a list of blockers. |
| **1. Engine + storage** | Postgres schema, multi-source import with dedup, jurisdiction config, scenario runner, CMP detection with known-CMP click paths, first ~10 checks, evidence storage, CLI to scan a site. **Remove Gemini and the simulated scoring.** | Scanning a site produces deterministic findings stored in the DB. |
| **2. Batch + issues + model assist** | Queue, regional workers, per-origin politeness, tiered scheduling, issue dedup/lifecycle, portfolio grouping. Cookie KB seeded from OCD. Model-assisted cookie classification and banner-control discovery, with caching, review queue and a labeled test set. | A full 500+ site sweep completes unattended in a set time; rescanning unchanged sites gives identical results; issues open and close across runs. |
| **3. Dashboard** | Portfolio, Sites, Site detail, Issues, Cookies, Runs. Exports. | The privacy team can answer "which sites need help" and "which issues span sites" without help. |
| **4. Hardening** | SSO/roles, exceptions workflow, notifications, regional workers, PDF reports, extra jurisdictions, OneTrust API sync. | Production on Cloud Run with alerts. |

---

## 11. Risks

- **Bot protection** blocks the scanner on some properties. Mitigation:
  allowlisting, and reporting those sites as `SCAN_BLOCKED` (never as
  compliant).
- **Banner interaction is brittle** on custom or non-OneTrust CMPs.
  Mitigation: OneTrust's stable IDs (`#onetrust-reject-all-handler`,
  `#onetrust-accept-btn-handler`) cover most sites, with a configurable
  per-site selector override for the rest.
- **Flaky results** (timing-dependent tags). Mitigation: settle time, and a
  confirm-on-rescan rule before an issue goes Critical.
- **False authority.** The report states technical findings. Legal
  interpretation stays with Privacy/Legal.

---

## 12. Open questions

**Answered in v0.2:** scale (500+), OneTrust share (~10%, delivered in the
import, credentials available), geo method (both), AI (no Gemini; assist
only, repeatable).

**Scope and scale**
1. Of the 500+ sites, are most separate domains or subdomains of
   `trimble.com`? Subdomains share cookies on `.trimble.com`, which makes it
   harder to attribute a cookie to one site.
2. Homepage only, a few key pages per site, or a shallow crawl
   (e.g. 10 pages)? A crawl multiplies the 500+ figure. Are any login-gated
   areas in scope?
3. **Confirm the import interpretation:** "include them in the import" means
   the OneTrust sites come in as rows of the import (e.g. a OneTrust domain
   export), *not* that API credentials go in the import file. Credentials
   belong in a secret manager. What does the source list look like today:
   one spreadsheet, several, a CMDB export?
3a. For the ~90% not on OneTrust: should they be on OneTrust? If so,
    "non-OneTrust CMP" or "no CMP" could itself be a tracked finding
    (`CMP_NOT_STANDARD`), which makes migration progress visible.
4. Which "other jurisdictions" are likely next: UK, Switzerland, Canada
   (Quebec), Brazil, other US states with opt-out signal laws?
5. Should "EU" be one representative country, or do we need country-level
   differences (e.g. France/CNIL, Germany)?

**Policy**
6. Who owns the check definitions and severities: Privacy, Legal, or Web
   team? Is there an existing Trimble cookie policy or standard to encode?
7. Can the web/security team **allowlist the scanner** in the WAF/bot
   manager, and can analytics filter a scanner header?
8. Is Claude (Anthropic API) an approved vendor at Trimble, or must model
   calls go through a specific platform (AWS Bedrock, Google Vertex, Azure
   Foundry) for data-handling reasons? The design keeps the vendor
   swappable either way. What gets sent is cookie metadata, banner DOM
   fragments and screenshots of public pages; no personal data.
8a. Should model-assessed banner findings (dark patterns) count toward
    status after human confirmation, or stay advisory only?

**Operations**
9. Who uses the dashboard, and what's the SSO provider (Entra ID / Okta /
   Google)?
10. Do issues need a workflow (assign, accept risk, export to Jira/ServiceNow)
    or just reporting? Notifications by email, Teams, or Slack?
11. Scan frequency: weekly sweep? Nightly for high-traffic sites?
12. Hosting: is GCP Cloud Run acceptable (the current target), or does it need
    to run in Trimble's AWS/Azure?
13. Retention requirements for scan evidence?

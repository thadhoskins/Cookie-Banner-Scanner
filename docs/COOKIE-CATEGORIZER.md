# Categorizing unknown cookies: design

Status: **proposal**, not built. It extends the "one cookie categorizer" item of
[`MERGE-PLAN.md`](MERGE-PLAN.md) §3.5 (step 4) and serves the rule that a new site is
published only once its cookies are categorized (§7 item 11).

## 1. The problem

OneTrust's scans find cookies it can't place. They sit in the **Unknown** category until
someone files them under Strictly Necessary (C0001), Performance (C0002), Functional (C0003),
Targeting (C0004) or Social Media (C0005). Today the **Unknown cookies** page suggests a
category from four weak sources: the same cookie name categorized elsewhere in OneTrust, about
ten built-in name patterns, OneTrust's description text, and words in the name. Most rows end
as *Needs a manual review*, and each one is reviewed website by website.

What makes this hard:
- **Many cookies are first-party but set by a vendor's script** (for example an analytics ID
  stored under the site's own domain). The name alone often doesn't say who set it.
- **The same cookie shows up on many Trimble websites.** Reviewing it per website repeats the
  work and lets the answers drift apart.
- **The risks aren't equal.** Filing a tracking cookie as Strictly Necessary means it loads
  before consent: a compliance failure. Filing a necessary cookie as Functional only means it
  waits for consent, which may break a feature, and is easy to notice and fix.

## 2. Goal

For every unknown cookie, propose a category **with the evidence behind it** and a confidence
that has been measured, not guessed. The OneTrust admin group confirms in bulk where the
evidence is strong and reviews by hand where it isn't. Every decision is remembered, so the
same cookie is never asked about twice, and both modules (the Monitor's checks and the
OneTrust screens) use the same answer.

Not a goal: deciding without a person. Every category still gets confirmed by someone in the
OneTrust admin group; the categorizer makes that fast and consistent.

## 3. Evidence, strongest first

Each source gives zero or more **votes**: a category, a weight and a one-line reason that
the screen shows. Sources 1 to 5 use data we already have; 6 and 7 need new capture.

| # | Source | What it says | Strength |
|---|---|---|---|
| 1 | **Our own decisions** | This name (and domain pattern) was already decided by the OneTrust admin group | Decides, unless a newer source contradicts it |
| 2 | **OneTrust, same cookie elsewhere** | The same name, ideally the same host or vendor domain, is categorized on other Trimble websites | Strong when they all agree; a **conflict** to show when they don't |
| 3 | **Privacy overrides** (`kb/overrides.json`) | The Privacy team's own list | Strong |
| 4 | **Open Cookie Database** (`kb/ocd-cookies.json`, 2,302 entries) | Vendor, purpose and category for known names and prefixes; matched with the vendor's domain where it names one, and ignored for generic names (`session`, `token`, `id`… as `kb.ts` already does) | Strong with a domain match, medium by name, none for generic names |
| 5 | **Vendor by domain** (`kb/trackers.json`) | A third-party cookie on a known ad or analytics domain | Strong for third-party cookies |
| 6 | **Who set it** (new capture, §4) | The script or response that created the cookie, matched to a vendor | Strong: the best signal for first-party cookies set by vendor scripts |
| 7 | **How it behaves** (from Monitor scans) | Lifetime, attributes, value shape, and when it appears (before any choice, after reject, after accept) | Weak alone; useful to break ties and to catch contradictions |
| 8 | OneTrust's description and name words | The current `suggestFromDescription` and `suggestFromNamePattern` | Weak |
| 9 | *Optional:* a language model, for what is left | A suggestion with its reasoning, from the name, domain, attributes and setter (never the value) | Weak; always marked *needs review* |

**Mapping categories.** The Open Cookie Database and our knowledge base say *necessary,
functional, analytics, marketing, personalization*. Mapped to OneTrust: necessary → C0001,
analytics → C0002, functional and personalization → C0003, marketing → C0004, and C0005 when
the vendor is a social network. One caution, to confirm with the measurement in §6: the
database files many session, load-balancer and security cookies as *functional* that OneTrust
would call Strictly Necessary. Name words like `session`, `csrf`, `xsrf` or `alb`, together
with the behaviour in source 7, decide between C0001 and C0003 for those.

**Behaviour signals (source 7)**, all from data scans already record, with no cookie values:
- Session cookie, `HttpOnly`, `Secure`, first-party, set by the site's own server: leans
  Strictly Necessary (session, load balancer, security).
- Lifetime of a year or more, a long random value, set by a third-party script: leans
  Performance or Targeting.
- A short value from a small set (`en-US`, `true`, `dark`): leans Functional.
- Set before any choice on a site whose banner otherwise blocks correctly: the site treats it
  as necessary. That is a hint only, since it may also be a leak.
- Appears only after *Accept*: confirms it isn't necessary.

## 4. New capture: who set each cookie

The scanner records each cookie's name, domain, lifetime and attributes, but not what created
it. Two additions in `scanner/capture.ts`, both in the browser the scan already runs:

1. **Set-Cookie responses:** note the response URL for each cookie a response sets. Its host
   gives the vendor through `kb/trackers.json`.
2. **Script writes:** an init script wraps the `document.cookie` setter (and `cookieStore.set`
   where present) and records the script URL from the call stack. Only the URL and cookie name
   are kept; the value stays as shape and hash, as today.

Stored on each observed cookie as `setBy: { kind: "response" | "script", host, vendor? }`.
This also improves the Monitor: findings can name the script that set a tracker before
consent.

## 5. Combining the votes

- **One decision per cookie, not per website.** Rows are grouped by cookie name and vendor
  domain (or the site's own domain for first-party cookies) across every OneTrust website. The
  screen shows "used on N websites". One confirmation applies to all of them, and a site can
  still be overridden where it truly differs.
- **Score:** add the weighted votes per category. Confidence is **high** when the top category
  wins clearly and the sources that disagree are weak, **medium** when it wins but by less, and
  **low** otherwise. Every row lists the votes behind it.
- **Lean to the safe side.** Strictly Necessary needs at least one strong source that says so
  and no medium or stronger source against it. When C0001 and another category are close, the
  other category is suggested and the row is flagged *check: may be necessary*.
- **Conflicts are shown, not hidden:** for example, Targeting on 9 websites and Strictly
  Necessary on 1, or the database saying analytics while OneTrust elsewhere says necessary.
  These go to the top of the list.

## 6. Measuring it before trusting it

The Trimble OneTrust organization already holds many categorized cookies: the same filter
call that finds the unknown ones returns them all. That is the test set.

- `npm run categorize:eval` hides each categorized cookie's category, runs the categorizer
  without source 2 for that cookie (otherwise the answer leaks in), and compares.
- It reports agreement per source and per confidence level, and lists every cookie it would
  have filed as Strictly Necessary that OneTrust has elsewhere (the costly mistake).
- The weights in §5 are set from this report. **High** should mean at least 95% agreement and
  no wrong Strictly Necessary. Run it again whenever a source or weight changes.

## 7. On the Unknown cookies page

- Grouped rows: cookie, vendor, used on N websites, suggested category, confidence, a
  one-line reason, and the evidence when expanded.
- Filters for confidence, conflicts, *check: may be necessary*, website and vendor. A per-website
  count of unknown cookies left, which feeds the "publish only once categorized" rule.
- **Bulk confirm:** select the high-confidence rows, review, confirm. Change any row's category
  first if needed. The same review → apply flow and the same OneTrust admin rule as the other
  OneTrust changes, with every decision in the audit log.
- **Needs the site's owner:** cookies with no usable evidence (typically a Trimble product's
  own cookie) can be marked *ask the owner*, exported with the website and what was seen, and
  closed when the answer comes back.

## 8. Where decisions go

- **Kept in the app:** `data/onetrust/cookie-decisions.json`, with the cookie name, domain
  pattern, category, who decided, when, and the evidence at the time. Source 1 reads it.
- **Into OneTrust:** first as an export the OneTrust admins apply in OneTrust (a list by website
  and category). Writing the category back through the API is a later step, **once we have
  confirmed OneTrust has an API call for it** (to verify, as with the onboarding calls in
  MERGE-PLAN §3.6). It would run as a reviewed job like schedules and publishes.
- **Into the knowledge base:** a decision can be promoted to `kb/overrides.json` (the Privacy
  team's list), so the Monitor's `MISCATEGORIZED_COOKIE` check and its cookie pages use the same
  answer. Only vendor cookies are promoted; Trimble product cookie names stay in `data/`.

## 9. Build order

| Step | What | Size |
|---|---|---|
| **A. One categorizer** | Move suggestions to a shared module that uses sources 2–5 and 8 with votes, reasons and the safe-side rule; the Unknown cookies page shows evidence and conflicts. `categorize:eval` and the first measurement. | M |
| **B. One decision per cookie** | Group across websites, decision memory (source 1), bulk confirm with review and audit, export for OneTrust, *ask the owner*. | M |
| **C. Who set it** | Setter capture (§4) and behaviour signals (source 7); a scan of the websites that still have unknown cookies feeds them in. Needs the site ↔ OneTrust website join (MERGE-PLAN step 4). | M |
| **D. Write back** | Set categories in OneTrust through its API, if one exists. | S–M |
| **E. Optional model** | A model's suggestion for what is left, if the vendor question (IDEAS.md) is settled. | S |

Step A alone should cut *Needs a manual review* sharply, because the database (2,302 entries)
replaces about ten patterns. The measurement in A shows how far, before anyone relies on it.

## 10. Open questions

1. Does the OneTrust API let us set a cookie's category, or only read it? (Decides step D.)
2. Should one confirmation apply to every website with the same cookie automatically, or be
   offered per website? (The proposal: automatically, with a per-website override.)
3. Which decisions can be promoted into `kb/overrides.json`, which is in the repository, and
   which must stay in `data/`?
4. Is a model-assisted suggestion wanted at all, and with which vendor?

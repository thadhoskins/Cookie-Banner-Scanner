# Categorizing unknown cookies: design

Status: **built in 0.11.0** (§9 steps A to E). Still to check against the live tenant: the
Update Cookie call that writes a category back (§8), and Bedrock access to the model for the
app's role (§11). It extends the "one cookie categorizer" item of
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
- **Into OneTrust, through its API (decided: set it when the API allows).** OneTrust's API
  reference lists an *Update Cookie* call that takes a cookie category id (such as `C0001`) and
  a *Bulk Edit Cookies* call. Confirmed decisions are written with them as a reviewed job, like
  schedules and publishes: OneTrust admin group only, `ONETRUST_WRITES=false` switches it off,
  each cookie's result in the audit log. Still to verify against the live API before the first
  write, on a low-risk website (there is no test environment): the exact request, the scope the
  credential needs, whether a category is set per cookie for the whole organization or per
  website, and how partial failures come back (the reference notes a 200 can still list changes
  that weren't made, so each result is checked). OneTrust asks for the script to be published
  again when a website gets a cookie in a category it didn't use before: those websites go to
  **Script publishing** flagged *needs publish*. Until the write is verified, the same decisions
  can be exported as a list for the admins to apply in OneTrust.
- **Into the knowledge base:** a decision can be promoted to `kb/overrides.json` (the Privacy
  team's list), so the Monitor's `MISCATEGORIZED_COOKIE` check and its cookie pages use the same
  answer. Only vendor cookies are promoted; Trimble product cookie names stay in `data/`.

## 9. Build order

| Step | What | Size |
|---|---|---|
| **A. One categorizer** | Move suggestions to a shared module that uses sources 2–5 and 8 with votes, reasons and the safe-side rule; the Unknown cookies page shows evidence and conflicts. `categorize:eval` and the first measurement. | M |
| **B. One decision per cookie** | Group across websites, decision memory (source 1), bulk confirm with review and audit, export for OneTrust, *ask the owner*. | M |
| **C. Who set it** | Setter capture (§4) and behaviour signals (source 7); a scan of the websites that still have unknown cookies feeds them in. Needs the site ↔ OneTrust website join (MERGE-PLAN step 4). | M |
| **D. Write back** | Set categories in OneTrust with Update Cookie / Bulk Edit Cookies (§8), after checking the calls on a low-risk website. Flag websites that need a publish. | S–M |
| **E. Optional model** | A model's suggestion for what is left (§11). | S |

Step A alone should cut *Needs a manual review* sharply, because the database (2,302 entries)
replaces about ten patterns. The measurement in A shows how far, before anyone relies on it.

## 10. Decisions

1. **Writing to OneTrust:** set the category through OneTrust's API where it allows it (§8);
   the export stays as the fallback.
2. **One confirmation applies to every website** with the same cookie, with a per-website
   override.
3. **Vendor cookies** confirmed by the OneTrust admin group are promoted to `kb/overrides.json`;
   **Trimble product cookie names** stay in `data/` only.
4. **A model's suggestion: Claude on Amazon Bedrock** (option B in §11), in Trimble's AWS
   account, starting with **Claude Haiku 5.5** (Bedrock model id `anthropic.claude-haiku-5-5`).
   Sent as **plain requests a few at a time**, in a background OneTrust job (no S3 bucket):
   Anthropic's Message Batches API is not offered on Bedrock, and at Haiku's price Bedrock's
   own batch jobs would save only cents (§11). The request code is kept separate so Bedrock
   batch jobs can replace it later without other changes.

## 11. Options for a model's suggestion

Only for the cookies the other sources leave at low confidence or with no suggestion. What a
model would be sent, per cookie: its name, host and domain, lifetime and flags, value *shape*
(never the value), who set it (§4), the vendor if known, OneTrust's description, and the votes
the other sources gave. No visitor data. Trimble product cookie names would leave the app,
which matters for options C and D. What it returns: a category, a confidence, and its reasons,
shown as one more vote, always marked *model suggestion, needs review*, and never enough on its
own for Strictly Necessary. The §6 measurement runs on the model's answers too, so its accuracy
is known before anyone relies on it, and two models can be compared on the same cookies.

| Option | Where it runs | Setup | Data leaves | Cost (rough) | Fits |
|---|---|---|---|---|---|
| **A. No model** | Nowhere | None | No | None | If steps A–C leave few cookies unexplained |
| **B. Claude on Amazon Bedrock**, in Trimble's AWS account | The hub already runs in AWS | Bedrock model access in the account, IAM permission for the hub's role; no new secret | To Bedrock in Trimble's AWS account, under its AWS terms | Bedrock's own prices (separate from Anthropic's) | The AWS deployment; needs Trimble's approval for Bedrock |
| **C. Claude API**, from Anthropic directly | Locally and in AWS | An API key in `.env` locally and Secrets Manager in AWS | To Anthropic | See below | The quickest start, locally |
| **D. Trimble's approved AI service**, if there is one | Whatever IT provides | IT's gateway and credentials | To that service | IT's prices | If company policy requires it |
| **E. A local model** (for example Ollama) | Your computer only | Install the model | No | None | Local runs only; weaker answers, and not in the AWS hub |

**Model and cost for B and C.** A suggestion is a short classification: roughly 600 tokens in
and 150 out per cookie. For 2,000 cookies, at Anthropic's API prices (Bedrock prices differ),
before thinking tokens:
- **Claude Opus 5.5** (`claude-opus-5-5`, $4 / $20 per million tokens in / out): about $11.
- **Claude Sonnet 5.5** (`claude-sonnet-5-5`, $2 / $10): about $5.
- **Claude Haiku 5.5** (`claude-haiku-5-5`, $0.10 / $0.50): well under $1.

Run as a batch (not urgent), the Claude API costs half that. After the first run, only new
unknown cookies are sent, so later runs cost little. The §6 measurement decides between models:
start with Opus 5.5 and compare a cheaper one on the same test set.

**Batching on Bedrock.** Anthropic's Message Batches API (one call, half price) is available on
the Claude API and on Claude Platform on AWS, not on Amazon Bedrock. On Bedrock the choices are:
- **Bedrock batch inference:** the hub writes the requests to a file in an S3 bucket, starts a
  Bedrock batch job, and reads the answers from S3 when it finishes (minutes to hours). Needs a
  bucket and a role Bedrock uses to read and write it; whether Bedrock runs Claude Haiku 5.5 in
  batch jobs, and at what discount, is to confirm in the account.
- **Plain requests, a few at a time**, as a background OneTrust job. No bucket. With Haiku the
  whole first run costs about a dollar or less, so the batch discount saves cents.
- **Claude Platform on AWS** (Anthropic-operated, AWS IAM and AWS billing) has Message Batches,
  but the data goes to Anthropic rather than staying in Bedrock.

**Recommendation:** B if Trimble already allows Bedrock in its AWS accounts, since the data stays
in Trimble's account and the hub needs no new secret; otherwise C. Either way, build steps A–C
first and measure what is still unexplained before switching a model on.

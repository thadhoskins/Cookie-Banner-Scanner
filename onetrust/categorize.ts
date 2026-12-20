// One cookie categorizer for both modules (docs/COOKIE-CATEGORIZER.md §3, §5).
//
// Every source of evidence gives zero or more votes: a OneTrust category, a strength and a
// one-line reason. The votes are added per category; the strongest category wins, with three
// rules on top:
// - Our own decisions decide (source 1).
// - Lean to the safe side: Strictly Necessary (C0001) needs a strong source that says so and no
//   medium or stronger source against it; otherwise the next category is suggested and the row
//   is flagged "check: may be necessary".
// - Conflicts are shown: OneTrust elsewhere disagreeing with itself, or two strong sources that
//   disagree.
// Server-side only: it reads the knowledge base files through scanner/kb.ts.
import { getDomain } from "tldts";
import { classifyCookie, classifyRequest, cookieDetails } from "../scanner/kb";
import type { Category } from "../scanner/types";
import {
  COOKIE_CATEGORIES,
  resolveCategoryLabel,
  suggestFromDescription,
  suggestFromKnownCatalog,
  suggestFromNamePattern,
  type CookieCategoryId,
  type CookieCategoryName,
} from "./categories";

export type VoteSource =
  | "decision" | "onetrust" | "override" | "catalog" | "ocd" | "tracker" | "setter" | "behaviour" | "description" | "name" | "model";
export type Strength = "strong" | "medium" | "weak";
export type Confidence = "high" | "medium" | "low";

export interface Vote {
  source: VoteSource;
  categoryId: CookieCategoryId;
  strength: Strength;
  weight: number;
  reason: string;
  /** A vote against this category (for example: only set after Accept, so not necessary). */
  against?: boolean;
}

/** Who set a cookie, from the scanner (scanner/capture.ts). */
export interface SetBy { kind: "response" | "script" | "inline"; host: string; vendor?: string }

/** What Monitor scans saw of a cookie with this name on this domain. */
export interface Observed {
  sites: number;
  /** Longest lifetime seen, in days; null when it was always a session cookie. */
  expiresDays: number | null;
  httpOnly: boolean;
  secure: boolean;
  party: "first" | "third";
  valueShape?: string;
  /** Present before any choice (S0). */
  beforeChoice: boolean;
  /** Set or changed only after Accept, never before a choice or after Reject. */
  onlyAfterAccept: boolean;
  setBy?: SetBy;
}

export interface CookieEvidence {
  name: string;
  /** The cookie's domain as OneTrust or the browser reports it (".example.com"). */
  host: string;
  /** The OneTrust website it was found on (its domain name). */
  websiteDomain?: string;
  description?: string | null;
  purpose?: string | null;
  /** The same cookie name, already categorized on other OneTrust websites. */
  elsewhere?: { categoryId: string; domainName?: string; host?: string }[];
  decision?: { categoryId: string; by: string; at: string };
  observed?: Observed;
  model?: { categoryId: string; confidence: Confidence; reason: string };
}

export interface Categorization {
  categoryId: CookieCategoryId | null;
  categoryName: CookieCategoryName | null;
  confidence: Confidence | null;
  /** Set by a decision of the OneTrust admin group. */
  decided: boolean;
  reason: string;
  /** The source of the strongest vote for the suggested category. */
  source: VoteSource | null;
  votes: Vote[];
  conflict?: string;
  /** Strictly Necessary was close or likely, but the evidence wasn't strong enough to suggest it. */
  mayBeNecessary: boolean;
  /** Only a model's suggestion supports it. */
  needsReview: boolean;
}

export const STRENGTH_WEIGHT: Record<Strength, number> = { strong: 6, medium: 3, weak: 1 };
const RANK: Record<Strength, number> = { strong: 2, medium: 1, weak: 0 };
const nameOf = (id: CookieCategoryId) => COOKIE_CATEGORIES.find((c) => c.id === id)!.name;
const isCategoryId = (v: string): v is CookieCategoryId => COOKIE_CATEGORIES.some((c) => c.id === v);
const toId = (v: string | null | undefined): CookieCategoryId | null => {
  if (!v) return null;
  const t = v.trim().toUpperCase();
  return isCategoryId(t) ? t : resolveCategoryLabel(v)?.id ?? null;
};

const SOCIAL = /linkedin|twitter|^x$|pinterest|reddit|youtube|tiktok|snapchat|instagram/i;
/** Names that make a database "functional" cookie a Strictly Necessary one in OneTrust's terms. */
const NECESSARY_WORDS = /sess|csrf|xsrf|alb|^lb|load.?balanc|secur|captcha|^__cf|cf_bm|incap|visid|nlbi|^ak_bm|bm_sz|requestverification|antiforgery/i;

/** The OneTrust category for a knowledge-base category. */
export function oneTrustCategoryFor(category: Category, platform?: string): CookieCategoryId | null {
  switch (category) {
    case "necessary": return "C0001";
    case "analytics": return "C0002";
    case "functional": case "personalization": return "C0003";
    case "marketing": return platform && SOCIAL.test(platform) ? "C0005" : "C0004";
    default: return null;
  }
}

/** The knowledge-base category for a OneTrust category (for the Monitor's checks). */
export function categoryForOneTrustId(id: string): Category {
  switch (id) {
    case "C0001": return "necessary";
    case "C0002": return "analytics";
    case "C0003": return "functional";
    case "C0004": case "C0005": return "marketing";
    default: return "unknown";
  }
}

const bare = (h: string) => h.trim().replace(/^\./, "").split(":")[0].toLowerCase();
const regDomain = (h: string) => { const b = bare(h); return b ? getDomain(b) ?? b : ""; };

/** First-party: the cookie's domain is the website's own registrable domain (or not known). */
export function isFirstParty(host: string, websiteDomain?: string): boolean {
  if (!host || !websiteDomain) return true;
  return regDomain(host) === regDomain(websiteDomain);
}

function vote(source: VoteSource, categoryId: CookieCategoryId, strength: Strength, reason: string, against = false): Vote {
  return { source, categoryId, strength, weight: STRENGTH_WEIGHT[strength], reason, ...(against ? { against } : {}) };
}

/** Every vote the evidence gives. Pure apart from reading the knowledge base. */
export function collectVotes(e: CookieEvidence, opts: { skip?: VoteSource[] } = {}): Vote[] {
  const skip = new Set(opts.skip ?? []);
  const votes: Vote[] = [];
  const add = (v: Vote | null) => { if (v && !skip.has(v.source)) votes.push(v); };
  const firstParty = isFirstParty(e.host, e.websiteDomain);

  // 2. OneTrust, same cookie elsewhere.
  if (!skip.has("onetrust") && e.elsewhere?.length) {
    const counts = new Map<CookieCategoryId, string[]>();
    for (const x of e.elsewhere) {
      const id = toId(x.categoryId);
      if (id) counts.set(id, [...(counts.get(id) ?? []), x.domainName || x.host || "another website"]);
    }
    const total = [...counts.values()].reduce((n, l) => n + l.length, 0);
    for (const [id, where] of counts) {
      const share = where.length / total;
      const strength: Strength = share >= 0.8 ? "strong" : "medium";
      const list = [...new Set(where)].slice(0, 3).join(", ") + (where.length > 3 ? ` and ${where.length - 3} more` : "");
      votes.push({ ...vote("onetrust", id, strength, `Categorized as ${nameOf(id)} in OneTrust on ${where.length} other website${where.length === 1 ? "" : "s"} (${list})`), weight: STRENGTH_WEIGHT[strength] * share });
    }
  }

  // 3–4. The Privacy team's overrides and the Open Cookie Database.
  const kb = classifyCookie(e.name, e.host, { decisions: false });
  const details = cookieDetails(e.name, e.host);
  const platform = kb.platform ? ` (${kb.platform})` : "";
  if (kb.match === "reviewed") {
    const id = oneTrustCategoryFor(kb.category, kb.platform);
    if (id) add(vote("override", id, "strong", `On the Privacy team's list as ${kb.category}${platform}${details?.reviewNote ? `: ${details.reviewNote}` : ""}`));
  } else if (kb.match === "domain" || kb.match === "name" || kb.match === "generic") {
    let id = oneTrustCategoryFor(kb.category, kb.platform);
    const strength: Strength = kb.match === "domain" ? "strong" : kb.match === "name" ? "medium" : "weak";
    const how = kb.match === "domain" ? "on the vendor's own domain" : kb.match === "name" ? "by name" : "by a generic name only";
    if (id === "C0003" && NECESSARY_WORDS.test(e.name)) {
      id = "C0001";
      add(vote("ocd", id, kb.match === "domain" ? "medium" : "weak", `Open Cookie Database${platform} says functional ${how}; a session, security or load-balancer cookie is Strictly Necessary in OneTrust`));
    } else if (id) {
      add(vote("ocd", id, strength, `Open Cookie Database${platform}: ${kb.category}, matched ${how}${details?.description ? `. "${details.description.slice(0, 120)}"` : ""}`));
    }
  }

  // Built-in patterns from the OneTrust tool (consent, session and well-known vendor cookies).
  const cat = suggestFromKnownCatalog(e.name);
  if (cat) add(vote("catalog", cat.categoryId, "strong", cat.reason));

  // 5. Vendor by domain, for third-party cookies.
  if (!firstParty && e.host) {
    const t = classifyRequest(`https://${bare(e.host)}/`);
    const id = t ? oneTrustCategoryFor(t.category, t.vendor) : null;
    if (t && id) add(vote("tracker", id, t.loader ? "medium" : "strong", `Third-party cookie on ${t.vendor}'s domain (${bare(e.host)})`));
  }

  // 6. Who set it.
  const s = e.observed?.setBy;
  if (s?.host) {
    const t = classifyRequest(`https://${bare(s.host)}/`);
    const id = t ? oneTrustCategoryFor(t.category, t.vendor) : null;
    if (t && id) add(vote("setter", id, t.loader ? "medium" : "strong", `Set by ${t.vendor}'s ${s.kind === "response" ? "server" : "script"} (${bare(s.host)})`));
  }

  // 7. How it behaves.
  const o = e.observed;
  if (o) {
    const ownServer = o.setBy?.kind === "response" && isFirstParty(o.setBy.host, e.websiteDomain);
    if (o.expiresDays === null && o.httpOnly && o.secure && o.party === "first" && (ownServer || !o.setBy)) {
      add(vote("behaviour", "C0001", "weak", "Session cookie, HttpOnly and Secure, from the site's own server: looks like a session, load-balancer or security cookie"));
    }
    const len = Number(/len=(\d+)/.exec(o.valueShape ?? "")?.[1] ?? 0);
    if ((o.expiresDays ?? 0) >= 365 && len >= 16) {
      add(vote("behaviour", o.party === "third" ? "C0004" : "C0002", "weak", `Lives ${Math.round((o.expiresDays ?? 0) / 365)} year(s) or more with a long random value: looks like an identifier`));
    }
    if (len > 0 && len <= 8 && /^len=\d+ \[(a-z|A-Z|a-z A-Z|0-9)?( -)?\]$/.test(o.valueShape ?? "")) {
      add(vote("behaviour", "C0003", "weak", `Short value (${o.valueShape}): looks like a stored setting`));
    }
    if (o.onlyAfterAccept) add(vote("behaviour", "C0001", "medium", "Appears only after Accept: the sites treat it as needing consent", true));
    else if (o.beforeChoice && !votes.some((v) => v.categoryId !== "C0001" && RANK[v.strength] >= 1)) {
      add(vote("behaviour", "C0001", "weak", "Set before any choice: the sites treat it as necessary (it may also be a leak)"));
    }
  }

  // 8. OneTrust's description and words in the name.
  for (const text of [e.description, e.purpose]) {
    const d = suggestFromDescription(text);
    if (d) { add(vote("description", d.categoryId, "weak", d.reason)); break; }
  }
  const n = suggestFromNamePattern(e.name);
  if (n) add(vote("name", n.categoryId, "weak", n.reason));

  // 9. A model's suggestion.
  if (e.model) {
    const id = toId(e.model.categoryId);
    if (id) add(vote("model", id, "weak", `Model suggestion (${e.model.confidence}), needs review: ${e.model.reason}`));
  }
  return votes;
}

/** Add the votes up and apply the rules. */
export function decide(votes: Vote[], decision?: CookieEvidence["decision"]): Categorization {
  const empty: Categorization = { categoryId: null, categoryName: null, confidence: null, decided: false, reason: "No evidence: no known name, vendor or similar cookie. Ask the site's owner.", source: null, votes, mayBeNecessary: false, needsReview: false };
  const strongOther = (id: string) => votes.filter((v) => !v.against && v.categoryId !== id && v.strength === "strong");
  const conflictOf = (): string | undefined => {
    const ot = new Set(votes.filter((v) => v.source === "onetrust").map((v) => v.categoryId));
    if (ot.size > 1) return `OneTrust elsewhere disagrees: ${votes.filter((v) => v.source === "onetrust").map((v) => v.reason.replace(/^Categorized as /, "").replace(/ in OneTrust on /, " on ").replace(/ \(.*$/, "")).join("; ")}`;
    const strong = votes.filter((v) => !v.against && v.strength === "strong");
    const cats = new Set(strong.map((v) => v.categoryId));
    if (cats.size > 1) return `Strong sources disagree: ${strong.map((v) => `${v.source} says ${nameOf(v.categoryId)}`).join(", ")}`;
    return undefined;
  };

  const did = decision ? toId(decision.categoryId) : null;
  if (did) {
    const against = strongOther(did);
    return {
      categoryId: did, categoryName: nameOf(did), confidence: "high", decided: true, source: "decision", votes, mayBeNecessary: false, needsReview: false,
      reason: `Decided by ${decision!.by} on ${decision!.at.slice(0, 10)}`,
      conflict: against.length ? `The decision says ${nameOf(did)}; ${against.map((v) => `${v.source} says ${nameOf(v.categoryId)}`).join(", ")}` : undefined,
    };
  }

  const score = new Map<CookieCategoryId, number>();
  for (const v of votes) score.set(v.categoryId, (score.get(v.categoryId) ?? 0) + (v.against ? -v.weight : v.weight));
  const ranked = [...score.entries()].filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return { ...empty, conflict: conflictOf() };
  const total = ranked.reduce((n, [, s]) => n + s, 0);

  let [top, topScore] = ranked[0];
  let mayBeNecessary = false;
  let safeSide = false;
  if (top === "C0001") {
    const strongFor = votes.some((v) => !v.against && v.categoryId === "C0001" && v.strength === "strong");
    const opposed = votes.some((v) => (v.against && v.categoryId === "C0001") || (!v.against && v.categoryId !== "C0001" && RANK[v.strength] >= 1));
    if (opposed || !strongFor) {
      const next = ranked.find(([id]) => id !== "C0001");
      if (opposed && next) { [top, topScore] = next; mayBeNecessary = true; safeSide = true; }
      else safeSide = !strongFor;
    }
  } else {
    const nec = score.get("C0001") ?? 0;
    if (nec > 0 && nec >= topScore * 0.7) mayBeNecessary = true;
  }

  const forTop = votes.filter((v) => !v.against && v.categoryId === top).sort((a, b) => b.weight - a.weight);
  const best = forTop[0];
  const share = topScore / total;
  const hasStrong = forTop.some((v) => v.strength === "strong");
  let confidence: Confidence = hasStrong && share >= 0.75 && !strongOther(top).length ? "high" : share >= 0.6 && topScore >= 3 ? "medium" : "low";
  if (safeSide && confidence === "high") confidence = "medium";
  if (top === "C0001" && safeSide) confidence = "low";
  const modelOnly = forTop.every((v) => v.source === "model");
  if (modelOnly) confidence = "low";
  return {
    categoryId: top, categoryName: nameOf(top), confidence, decided: false, source: best?.source ?? null, votes,
    reason: best?.reason ?? "", conflict: conflictOf(), mayBeNecessary, needsReview: modelOnly,
  };
}

export function categorize(e: CookieEvidence, opts: { skip?: VoteSource[] } = {}): Categorization {
  return decide(collectVotes(e, opts), opts.skip?.includes("decision") ? undefined : e.decision);
}

// ---------------------------------------------------------------- measurement (§6)

export interface EvalCookie { name: string; host: string; websiteDomain?: string; description?: string | null; categoryId: string }
interface Tally { n: number; agree: number }
export interface EvalReport {
  total: number;
  suggested: number;
  agree: number;
  byConfidence: Record<Confidence, Tally>;
  /** The source behind each suggestion. */
  bySource: Partial<Record<VoteSource, Tally>>;
  /** Suggested Strictly Necessary where OneTrust has another category: the costly mistake. */
  wrongNecessary: { name: string; host: string; actual: string; reason: string }[];
  /** Suggested something else where OneTrust has Strictly Necessary. */
  missedNecessary: number;
  /** high should mean at least 95% agreement and no wrong Strictly Necessary. */
  highOk: boolean;
}

/**
 * Hide each categorized cookie's category, run the categorizer without OneTrust's own answer for
 * it (source 2) and without decisions, and compare.
 */
export function evaluate(cookies: EvalCookie[], opts: { model?: (c: EvalCookie) => CookieEvidence["model"] } = {}): EvalReport {
  const r: EvalReport = {
    total: 0, suggested: 0, agree: 0, byConfidence: { high: { n: 0, agree: 0 }, medium: { n: 0, agree: 0 }, low: { n: 0, agree: 0 } },
    bySource: {}, wrongNecessary: [], missedNecessary: 0, highOk: true,
  };
  for (const c of cookies) {
    const actual = toId(c.categoryId);
    if (!actual) continue;
    r.total++;
    const got = categorize({ name: c.name, host: c.host, websiteDomain: c.websiteDomain, description: c.description, model: opts.model?.(c) }, { skip: ["onetrust", "decision"] });
    if (!got.categoryId || !got.confidence) continue;
    r.suggested++;
    const ok = got.categoryId === actual;
    if (ok) r.agree++;
    r.byConfidence[got.confidence].n++;
    if (ok) r.byConfidence[got.confidence].agree++;
    if (got.source) {
      const t = (r.bySource[got.source] ??= { n: 0, agree: 0 });
      t.n++;
      if (ok) t.agree++;
    }
    if (got.categoryId === "C0001" && actual !== "C0001") r.wrongNecessary.push({ name: c.name, host: c.host, actual: nameOf(actual), reason: got.reason });
    if (actual === "C0001" && got.categoryId !== "C0001") r.missedNecessary++;
  }
  const h = r.byConfidence.high;
  r.highOk = (h.n === 0 || h.agree / h.n >= 0.95) && !r.wrongNecessary.length;
  return r;
}

export function formatEval(r: EvalReport): string {
  const pct = (t: Tally) => (t.n ? `${Math.round((t.agree / t.n) * 100)}% of ${t.n}` : "none");
  const lines = [
    `Categorized cookies tested: ${r.total}. Suggested a category for ${r.suggested}; agreed with OneTrust on ${r.agree} (${r.suggested ? Math.round((r.agree / r.suggested) * 100) : 0}%).`,
    `By confidence: high ${pct(r.byConfidence.high)}, medium ${pct(r.byConfidence.medium)}, low ${pct(r.byConfidence.low)}.`,
    `By source: ${Object.entries(r.bySource).map(([s, t]) => `${s} ${pct(t!)}`).join(", ") || "none"}.`,
    `Would have filed as Strictly Necessary wrongly: ${r.wrongNecessary.length}. Missed Strictly Necessary: ${r.missedNecessary}.`,
    ...r.wrongNecessary.slice(0, 50).map((w) => `  ${w.name} on ${w.host}: OneTrust says ${w.actual}; suggested Strictly Necessary because ${w.reason}`),
    r.highOk ? "High confidence meets the bar (95% agreement, no wrong Strictly Necessary)." : "High confidence does NOT meet the bar (95% agreement, no wrong Strictly Necessary): adjust the weights before relying on it.",
  ];
  return lines.join("\n");
}

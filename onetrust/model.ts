// A model's suggestion for the cookies the other sources leave unexplained
// (docs/COOKIE-CATEGORIZER.md §10 item 4, §11): Claude on Amazon Bedrock, Claude Haiku 5.5 to
// start, sent as plain requests a few at a time in a background OneTrust job.
//
// - Only open cookies with low or no confidence are sent. Each request carries the cookie's name,
//   domain, lifetime and flags, value shape (never the value), who set it, the vendor if known,
//   OneTrust's description and the other sources' votes. No visitor data.
// - The answer is one more weak vote, always shown as "model suggestion, needs review", and never
//   enough on its own for Strictly Necessary.
// - Off unless COOKIE_MODEL=bedrock. The hub's role needs Bedrock access to the model; locally the
//   AWS credential chain is used (a profile, or AWS_* variables). No new secret.
// - The request code (requestSuggestion) is kept apart from the job, so Bedrock batch jobs can
//   replace it later without other changes.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "../scanner/config";
import { COOKIE_CATEGORIES } from "./categories";
import type { Confidence } from "./categorize";
import type { CookieGroup } from "./decisions";

export const DEFAULT_MODEL = "anthropic.claude-haiku-5-5";
/** Requests in flight at once. */
export const MODEL_CONCURRENCY = 3;
/** At most this many cookies per job. */
export const MODEL_MAX_ITEMS = 500;

type Env = Record<string, string | undefined>;
export function modelSettings(env: Env = process.env): { enabled: boolean; model: string; region?: string } {
  return {
    enabled: (env.COOKIE_MODEL ?? "").trim().toLowerCase() === "bedrock",
    model: env.COOKIE_MODEL_ID?.trim() || DEFAULT_MODEL,
    region: env.COOKIE_MODEL_REGION?.trim() || env.AWS_REGION || env.AWS_DEFAULT_REGION || undefined,
  };
}

export interface ModelItem {
  key: string;
  name: string;
  domain: string;
  hosts: string[];
  websites: string[];
  vendor?: string;
  description?: string | null;
  lifetimeDays?: number | null;
  httpOnly?: boolean;
  secure?: boolean;
  party?: "first" | "third";
  valueShape?: string;
  setBy?: { kind: string; host: string; vendor?: string };
  votes: { source: string; category: string; strength: string; reason: string }[];
}

export interface ModelAnswer { categoryId: string; confidence: Confidence; reason: string }
export interface StoredSuggestion extends ModelAnswer { model: string; at: string }

const file = () => path.join(SETTINGS.dataDir, "onetrust", "model-suggestions.json");
export function loadSuggestions(): Record<string, StoredSuggestion> {
  try { return JSON.parse(fs.readFileSync(file(), "utf8")); } catch { return {}; }
}
function saveSuggestions(all: Record<string, StoredSuggestion>) {
  const p = file();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
  fs.renameSync(tmp, p);
}

/** The cookies worth asking about: open, not asked before, and low or no confidence. */
export function itemsToAsk(groups: CookieGroup[], asked: Record<string, StoredSuggestion> = loadSuggestions(), observed?: (g: CookieGroup) => Partial<ModelItem>): ModelItem[] {
  return groups
    .filter((g) => g.status === "open" && !asked[g.key] && (!g.categorization.confidence || g.categorization.confidence === "low"))
    .slice(0, MODEL_MAX_ITEMS)
    .map((g) => ({
      key: g.key, name: g.name, domain: g.domain, hosts: g.hosts.slice(0, 5), websites: [...new Set(g.websites.map((w) => w.domainName))].slice(0, 5),
      vendor: g.vendor, description: g.description?.slice(0, 500) ?? null,
      votes: g.categorization.votes.filter((v) => v.source !== "model").map((v) => ({ source: v.source, category: v.categoryId, strength: v.strength, reason: v.reason.slice(0, 200) })),
      ...(observed?.(g) ?? {}),
    }));
}

const SYSTEM = [
  "You categorize website cookies for OneTrust Cookie Consent. The categories are:",
  ...COOKIE_CATEGORIES.map((c) => `- ${c.id} ${c.name}`),
  "Strictly Necessary means the site cannot work without it (session, security, load balancing, the consent choice itself). It loads before consent, so filing a tracking cookie there is a compliance failure: choose it only when the evidence clearly shows the cookie is essential.",
  "Performance is analytics and measurement. Functional remembers choices and settings or supports features. Targeting is advertising and cross-site tracking. Social Media is set by social networks' embeds and share buttons.",
  "You get the cookie's name, domain, lifetime and flags, the shape of its value (never the value), who set it, the vendor if known, OneTrust's description, and what other sources said.",
  "Answer with the category, your confidence (high, medium or low) and a reason of one or two sentences that cites the evidence. When the evidence is thin, say low.",
].join("\n");

export const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    categoryId: { type: "string", enum: COOKIE_CATEGORIES.map((c) => c.id) },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    reason: { type: "string" },
  },
  required: ["categoryId", "confidence", "reason"],
  additionalProperties: false,
} as const;

/** The user message for one cookie. */
export function promptFor(x: ModelItem): string {
  const { key: _k, ...facts } = x;
  return `Categorize this cookie.\n\n${JSON.stringify(facts, null, 1)}`;
}

/** A function that asks the model about one cookie (replaceable in tests, or by a batch job later). */
export type ModelCall = (item: ModelItem) => Promise<ModelAnswer | null>;

/** One plain request to Claude on Amazon Bedrock. */
export async function requestSuggestion(item: ModelItem, settings = modelSettings()): Promise<ModelAnswer | null> {
  const [{ AnthropicBedrockMantle }, { jsonSchemaOutputFormat }] = await Promise.all([import("@anthropic-ai/bedrock-sdk"), import("@anthropic-ai/sdk/helpers/json-schema")]);
  const client = (clientCache ??= new AnthropicBedrockMantle({ awsRegion: settings.region }));
  const msg = await client.messages.parse({
    model: settings.model,
    max_tokens: 1024,
    system: SYSTEM,
    messages: [{ role: "user", content: promptFor(item) }],
    output_config: { effort: "low", format: jsonSchemaOutputFormat(ANSWER_SCHEMA) },
  });
  if (msg.stop_reason === "refusal" || !msg.parsed_output) return null;
  const a = msg.parsed_output as ModelAnswer;
  return { categoryId: a.categoryId, confidence: a.confidence, reason: String(a.reason).slice(0, 500) };
}
let clientCache: InstanceType<typeof import("@anthropic-ai/bedrock-sdk").AnthropicBedrockMantle> | null = null;

let caller: ModelCall = (item) => requestSuggestion(item);
/** Tests replace the model. */
export function setModelCall(c: ModelCall) { caller = c; }

/** Ask about each item, a few at a time; keep every answer. Returns the counts. */
export async function suggestAll(items: ModelItem[], opts: { model?: string; onProgress?: (done: number, total: number) => void; now?: () => string } = {}): Promise<{ asked: number; answered: number; failed: { key: string; error: string }[] }> {
  const model = opts.model ?? modelSettings().model;
  const failed: { key: string; error: string }[] = [];
  let answered = 0;
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        const a = await caller(item);
        if (a && COOKIE_CATEGORIES.some((c) => c.id === a.categoryId)) {
          const all = loadSuggestions();
          all[item.key] = { ...a, model, at: opts.now?.() ?? new Date().toISOString() };
          saveSuggestions(all);
          answered++;
        } else failed.push({ key: item.key, error: "No usable answer (refused or empty)." });
      } catch (e: any) {
        failed.push({ key: item.key, error: String(e?.message ?? e).slice(0, 200) });
      }
      opts.onProgress?.(++done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MODEL_CONCURRENCY, items.length || 1) }, worker));
  return { asked: items.length, answered, failed };
}

/** The stored answers in the categorizer's shape. */
export function suggestionsForCategorizer(all = loadSuggestions()): Record<string, ModelAnswer> {
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, { categoryId: v.categoryId, confidence: v.confidence, reason: v.reason }]));
}

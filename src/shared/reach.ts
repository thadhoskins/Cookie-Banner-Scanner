import { type Health } from "./types";
export type Verdict = "live" | "redirected" | "blocked" | "down" | "error";
export interface CheckRow { siteId: string; url: string; host: string; name?: string; inList: boolean; at: string; ms: number; verdict: Verdict; tags: string[]; detail: string; status?: number; finalUrl?: string; confirmed: boolean; state?: Health["state"]; online?: boolean; failures?: number; change?: string }
export interface CheckJob { id: string; label: string; state: "running" | "done" | "failed" | "cancelled"; startedAt: string; finishedAt?: string; total: number; rows: CheckRow[]; error?: string; runIds?: string[]; confirming?: number; unknown?: string[] }
export interface CheckCounts { all: number; online: number; offline: number; dead: number }
export const VERDICT: Record<Verdict, { label: string; cls: string; help: string }> = {
  live: { label: "Live", cls: "text-[#006c10]", help: "The start page loads a real page." },
  redirected: { label: "Redirected", cls: "text-[#a12324]", help: "The start page sends visitors to another site, and the host has no pages of its own: nothing to assess. Counts as a failure, like down. A site whose start page redirects but that serves pages of its own is Live." },
  blocked: { label: "Blocked", cls: "text-[#7a5200]", help: "The site answered, but bot protection or a sign-in page kept the checker out. It is reachable." },
  down: { label: "Down", cls: "text-[#a12324]", help: "No working page: the name doesn't resolve, the connection fails or times out, or the page is gone, parked or an error." },
  error: { label: "Checker error", cls: "text-[#7a5200]", help: "The checker itself failed. This says nothing about the site; check it again." },
};
export const VERDICT_ORDER: Verdict[] = ["live", "redirected", "blocked", "down", "error"];
export const healthNow = (r: CheckRow) => !r.inList ? "Not in the list" : r.state === "dead" ? "Dead" : r.online === false ? `Offline (${r.failures} failures)` : r.state === "failing" ? `Online, ${r.failures} failure${r.failures === 1 ? "" : "s"}` : r.state ? "Online" : "";

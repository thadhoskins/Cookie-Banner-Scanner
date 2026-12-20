// Is a site live: did its latest scan or reachability check find a working page of its own?
//
//   live        the latest scan loaded the site (any result but "not live" and "redirected", so a
//               bot wall or sign-in page counts: the site answered), or, with no scan, the latest
//               check found it online
//   redirected  it only redirects to another site and has no pages of its own
//   down        offline or dead, or the latest scan or check found nothing there
//   unknown     never scanned or checked
// Used by the Sites tab's default "Live" view and by the "online, not in OneTrust" report.
import { isOffline, type HealthEvent } from "./health";

export type Liveness = "live" | "redirected" | "down" | "unknown";
export const LIVENESS_LABEL: Record<Liveness, string> = { live: "Live", redirected: "Only redirects", down: "Down", unknown: "Not checked yet" };

type HealthLike = { state: string; failures: number; events?: Pick<HealthEvent, "at" | "outcome" | "tags" | "source">[] };

export function liveness(results: { status: string; finishedAt: string }[], h?: HealthLike, offlineAfter?: number): Liveness {
  if (h && isOffline(h, offlineAfter)) return "down";
  const latestScan = [...results].sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))[0];
  const lastEvent = [...(h?.events ?? [])].reverse().find((e) => e.outcome !== "neutral" && e.source !== "manual");
  // The newer of the two decides.
  if (lastEvent && (!latestScan || lastEvent.at > latestScan.finishedAt)) {
    if (lastEvent.outcome === "ok") return "live";
    return lastEvent.tags.includes("redirects-away") ? "redirected" : "down";
  }
  if (latestScan) return latestScan.status === "not-live" ? "down" : latestScan.status === "redirected" ? "redirected" : "live";
  return "unknown";
}

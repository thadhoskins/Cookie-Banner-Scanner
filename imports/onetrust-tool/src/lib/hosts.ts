const PRODUCTION_HOSTS = new Set([
  "app.onetrust.com",
  "app-eu.onetrust.com",
  "app-de.onetrust.com",
  "app-uk.onetrust.com",
  "app-apac.onetrust.com",
  "trial.onetrust.com",
  "uat.onetrust.com",
]);

/** Local OneTrust stand-in for tests. Never implied by a production secret. */
const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d{2,5})?$/;

export function parseOneTrustHost(raw: string | undefined): string | null {
  if (!raw) return null;
  const host = raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (host.length === 0 || host.includes("/") || host.includes("@") || host.includes("\\")) return null;
  if (PRODUCTION_HOSTS.has(host)) return host;
  if (process.env.ALLOW_LOCAL_ONETRUST === "1" && LOCAL_HOST.test(host)) return host;
  return null;
}

export const PRODUCTION_ONETRUST_HOSTS = [...PRODUCTION_HOSTS];

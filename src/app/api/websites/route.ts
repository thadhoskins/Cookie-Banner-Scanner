import { listWebsites, OneTrustError, readConfig } from "@/lib/onetrust";

export const dynamic = "force-dynamic";

export async function GET() {
  const config = readConfig();
  if (!config.ok) {
    return Response.json({ error: config.error, missing: config.missing }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  try {
    const websites = await listWebsites(config.value);
    return Response.json({ websites }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof OneTrustError ? error.status : 502;
    const message = error instanceof Error ? error.message : "Could not list websites.";
    return Response.json({ error: message }, { status: status === 400 ? 502 : status, headers: { "cache-control": "no-store" } });
  }
}

import { listUnknownCookies, OneTrustError, readConfig } from "@/lib/onetrust";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET() {
  const config = readConfig();
  if (!config.ok) {
    return Response.json(
      { error: config.error, missing: config.missing },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  try {
    const cookies = await listUnknownCookies(config.value, fetch);
    return Response.json({ cookies }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof OneTrustError ? error.status : 502;
    const message = error instanceof Error ? error.message : "Could not load unknown cookies.";
    return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
  }
}

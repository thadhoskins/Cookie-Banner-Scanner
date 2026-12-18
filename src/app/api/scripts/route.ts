import { listWebsiteScripts, OneTrustError, readConfig } from "@/lib/onetrust";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const config = readConfig();
  if (!config.ok) {
    return Response.json(
      { error: config.error, missing: config.missing },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  const scriptType = new URL(request.url).searchParams.get("scriptType");
  const type = scriptType === "test" ? "test" : "production";

  try {
    const scripts = await listWebsiteScripts(config.value, fetch, type);
    return Response.json({ scripts }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof OneTrustError ? error.status : 502;
    const message = error instanceof Error ? error.message : "Could not load script publish status.";
    return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
  }
}

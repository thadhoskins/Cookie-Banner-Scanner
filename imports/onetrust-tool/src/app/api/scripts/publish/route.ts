import { OneTrustError, publishScripts, readConfig } from "@/lib/onetrust";
import { parsePublishBody } from "@/lib/publish";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400 });
  }
  const parsed = parsePublishBody(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

  const config = readConfig();
  if (!config.ok) {
    return Response.json({ error: config.error, missing: config.missing }, { status: 503, headers: { "cache-control": "no-store" } });
  }

  try {
    const result = await publishScripts(config.value, parsed.value);
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof OneTrustError && error.status >= 400 && error.status < 500 ? error.status : 502;
    const message = error instanceof Error ? error.message : "Could not publish scripts.";
    return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
  }
}

import { OneTrustError, readConfig, scheduleWebsites } from "@/lib/onetrust";
import { parseScheduleBody } from "@/lib/schedule";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400 });
  }
  const parsed = parseScheduleBody(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

  const config = readConfig();
  if (!config.ok) {
    return Response.json({ error: config.error, missing: config.missing }, { status: 503, headers: { "cache-control": "no-store" } });
  }

  try {
    const result = await scheduleWebsites(config.value, parsed.value);
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof OneTrustError && error.status >= 400 && error.status < 500 ? error.status : 502;
    const message = error instanceof Error ? error.message : "Could not schedule scans.";
    return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
  }
}

import { readConfig } from "@/lib/onetrust";

export const dynamic = "force-dynamic";

export function GET() {
  const config = readConfig();
  if (!config.ok) {
    return Response.json(
      { configured: false, missing: config.missing, error: config.error },
      { headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json(
    { configured: true, host: config.value.host, missing: [] },
    { headers: { "cache-control": "no-store" } },
  );
}

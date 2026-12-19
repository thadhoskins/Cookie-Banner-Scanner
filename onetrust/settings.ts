// OneTrust settings for the merged app (docs/MERGE-PLAN.md §3.2, §3.4).
//   ONETRUST_HOST            the OneTrust app host, e.g. app.onetrust.com (hosts.ts lists the allowed ones)
//   ONETRUST_CLIENT_ID       the client credential's id (OneTrust Global Settings › Client Credentials)
//   ONETRUST_CLIENT_SECRET   its secret, locally (.env). In AWS it is in Secrets Manager instead:
//   ONETRUST_SECRET_ARN      a secret {"clientSecret": "..."}; read when needed, kept for 5 minutes
//   ONETRUST_WRITES          "false" switches off every change to OneTrust (schedule, publish); default on
//   ONETRUST_ADMIN_GROUPS    the Okta groups that may change OneTrust (scanner/cloud/auth.ts)
import { readConfig, type OneTrustConfig } from "./client";

export type ConfigResult = { ok: true; value: OneTrustConfig } | { ok: false; error: string; missing: string[] };

type Env = Record<string, string | undefined>;

/** Changes to OneTrust are allowed unless ONETRUST_WRITES is "false" (or "0", "off", "no"). */
export const writesEnabled = (env: Env = process.env) => !/^(false|0|off|no)$/i.test((env.ONETRUST_WRITES ?? "").trim());

let cached: { arn: string; secret: string; at: number } | null = null;
let secretReader: (arn: string) => Promise<string> = async (arn) => {
  const { SecretsManagerClient, GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");
  const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: arn }));
  try { return String(JSON.parse(out.SecretString ?? "{}").clientSecret ?? "").trim(); } catch { return ""; }
};
/** Tests replace the Secrets Manager read. */
export function setSecretReader(r: (arn: string) => Promise<string>) { secretReader = r; cached = null; }

/** A secret still holding the deploy-time placeholder counts as not set. */
const PLACEHOLDER = /^(SET-ME|)$/;

/** The OneTrust settings, with the client secret from Secrets Manager when ONETRUST_SECRET_ARN is set. */
export async function oneTrustConfig(env: Env = process.env): Promise<ConfigResult> {
  let secret = env.ONETRUST_CLIENT_SECRET?.trim() ?? "";
  const arn = env.ONETRUST_SECRET_ARN?.trim();
  if (!secret && arn) {
    if (cached?.arn === arn && Date.now() - cached.at < 5 * 60_000) secret = cached.secret;
    else {
      try { secret = await secretReader(arn); } catch (e: any) {
        return { ok: false, error: `Could not read the OneTrust secret from Secrets Manager: ${String(e?.message ?? e).slice(0, 200)}`, missing: [] };
      }
      if (PLACEHOLDER.test(secret)) secret = "";
      if (secret) cached = { arn, secret, at: Date.now() };
    }
  }
  const r = readConfig({ ...env, ONETRUST_CLIENT_SECRET: secret });
  if ("missing" in r) {
    // Name the place the secret goes: the AWS secret, or the .env setting.
    const missing = r.missing.map((m) => (m === "ONETRUST_CLIENT_SECRET" && arn ? "clientSecret in the OneTrust secret (ONETRUST_SECRET_ARN)" : m));
    return { ok: false, error: r.error, missing };
  }
  return { ok: true, value: { ...r.value, readOnly: !writesEnabled(env) } };
}

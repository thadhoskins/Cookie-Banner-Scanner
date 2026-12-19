// Operator commands for a deployed environment (docs/DEPLOYMENT.md). They use your AWS
// credentials (AWS_PROFILE or the default chain) and the settings in infra/environments/<env>.json.
//
//   npm run cloud -- secret     --env dev [--rotate-session]       set the IdP client secret
//   npm run cloud -- onetrust-secret  --env dev                    set the OneTrust client credential's secret
//   npm run cloud -- onetrust-refresh --env dev                    reload the OneTrust data now
//   npm run cloud -- push-data  --env dev [--data ./data] [--keep-existing] [--skip-evidence]
//   npm run cloud -- pull-data  --env dev [--out ./data-export] [--skip-evidence]
//   npm run cloud -- sweep      --env dev [--pass eu] [--new] [--pages 10]
//   npm run cloud -- rescore    --env dev
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { loadConfig, names } from "../infra/config";
import { packData, unpackData } from "../scanner/cloud/bundle";

export function parseArgs(argv: string[]) {
  const [cmd, ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) continue;
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) { flags.set(a.slice(2), next); i++; } else flags.set(a.slice(2), true);
  }
  return { cmd, flags };
}
const usageText = () => fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//   ")).map((l) => l.slice(5)).join("\n");
class UsageError extends Error {}

let lambda: LambdaClient, s3: S3Client;
async function invoke(fn: string, payload: unknown): Promise<any> {
  const r = await lambda.send(new InvokeCommand({ FunctionName: fn, Payload: Buffer.from(JSON.stringify(payload)) }));
  const text = r.Payload ? Buffer.from(r.Payload).toString("utf8") : "";
  if (r.FunctionError) throw new Error(`${fn} failed: ${text}`);
  return text ? JSON.parse(text) : null;
}

/** A line from the terminal without echoing it, or the first line of piped input. */
async function secretLine(prompt: string): Promise<string> {
  if (!stdin.isTTY) {
    let all = "";
    for await (const c of stdin) all += c;
    return all.split(/\r?\n/)[0].trim();
  }
  stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  return new Promise((resolve, reject) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") { stdin.setRawMode(false); stdin.pause(); stdin.off("data", onData); stdout.write("\n"); return resolve(value.trim()); }
        if (ch === "\u0003") { stdin.setRawMode(false); return reject(new Error("Cancelled")); }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1); else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const CONTENT_TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".json": "application/json" };
function* files(root: string, rel = ""): Generator<string> {
  const here = path.join(root, rel);
  if (!fs.existsSync(here)) return;
  for (const e of fs.readdirSync(here, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) yield* files(root, r); else if (e.isFile()) yield r;
  }
}
async function pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export async function run(argv: string[], opts: { envDir?: string; log?: (s: string) => void; readSecret?: () => Promise<string> } = {}) {
  const { cmd, flags } = parseArgs(argv);
  const str = (k: string) => (typeof flags.get(k) === "string" ? (flags.get(k) as string) : undefined);
  if (!cmd || !str("env")) throw new UsageError(usageText());
  const console = { log: opts.log ?? ((x: string) => process.stdout.write(`${x}\n`)) };
  const config = loadConfig(str("env")!, opts.envDir);
  const n = names(config);
  const region = config.hubRegion;
  lambda = new LambdaClient({ region });
  s3 = new S3Client({ region });

  if (cmd === "secret") {
    const sm = new SecretsManagerClient({ region });
    const cur = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: n.oidcSecret }))).SecretString ?? "{}");
    const clientSecret = await (opts.readSecret ?? (() => secretLine("IdP client secret (input hidden): ")))();
    if (!clientSecret) throw new Error("No secret given; nothing changed");
    const next = { ...cur, clientSecret, ...(flags.has("rotate-session") || !cur.sessionSecret ? { sessionSecret: randomBytes(36).toString("base64url") } : {}) };
    await sm.send(new PutSecretValueCommand({ SecretId: n.oidcSecret, SecretString: JSON.stringify(next) }));
    console.log(`Saved in ${n.oidcSecret}.${flags.has("rotate-session") ? " The session key was replaced: everyone must sign in again once the functions restart." : ""}`);
    console.log("Running functions read the new client secret on the next sign-in. A new session key takes effect when they restart (the next deploy, or within about an hour).");
    return;
  }

  if (cmd === "onetrust-secret") {
    if (!config.onetrust) throw new Error(`The OneTrust module is not set up for ${config.env}: add "onetrust" to infra/environments/${config.env}.json and deploy the hub (docs/DEPLOYMENT.md §7.7)`);
    const sm = new SecretsManagerClient({ region });
    const clientSecret = await (opts.readSecret ?? (() => secretLine("OneTrust client secret (input hidden): ")))();
    if (!clientSecret) throw new Error("No secret given; nothing changed");
    await sm.send(new PutSecretValueCommand({ SecretId: n.oneTrustSecret, SecretString: JSON.stringify({ clientSecret }) }));
    console.log(`Saved in ${n.oneTrustSecret}. Running functions use it within 5 minutes; no deploy needed.`);
    return;
  }

  if (cmd === "onetrust-refresh") {
    const out = await invoke(n.tasksFunction, { task: "onetrust-refresh" });
    console.log(out?.skipped ? `Skipped: another OneTrust job is running (${out.skipped}).` : `OneTrust refresh ${out?.state ?? "?"}${out?.errors?.length ? `; not loaded: ${out.errors.map((e: any) => `${e.part} (${e.error})`).join("; ")}` : ""}.`);
    return;
  }

  if (cmd === "push-data") {
    const dataDir = path.resolve(str("data") ?? "data");
    if (!fs.existsSync(dataDir)) throw new Error(`${dataDir} does not exist`);
    if (!flags.has("skip-evidence")) {
      const shots = [...files(path.join(dataDir, "evidence"))];
      let done = 0;
      await pool(shots, 8, async (rel) => {
        await s3.send(new PutObjectCommand({ Bucket: n.hubBucket, Key: `evidence/${rel}`, Body: fs.readFileSync(path.join(dataDir, "evidence", ...rel.split("/"))), ContentType: CONTENT_TYPES[path.extname(rel).toLowerCase()] ?? "application/octet-stream" }));
        if (++done % 200 === 0) console.log(`  screenshots: ${done}/${shots.length}`);
      });
      console.log(`Screenshots copied: ${shots.length}`);
    }
    const { bundle, summary } = packData(dataDir);
    const key = `control/import/${stamp()}.jsonl.gz`;
    await s3.send(new PutObjectCommand({ Bucket: n.hubBucket, Key: key, Body: bundle, ContentType: "application/gzip" }));
    console.log(`Bundle uploaded: s3://${n.hubBucket}/${key} (${summary.files} files, ${(summary.bytes / 1e6).toFixed(1)} MB before compression)`);
    const out = await invoke(n.tasksFunction, { task: "import-data", key, keepExisting: flags.has("keep-existing") });
    console.log(`Imported into the hub: ${out.files} files written, ${out.skipped} skipped. Migrated: ${JSON.stringify(out.migrated)}`);
    return;
  }

  if (cmd === "pull-data") {
    const outDir = path.resolve(str("out") ?? `data-export-${config.env}-${stamp()}`);
    const ex = await invoke(n.tasksFunction, { task: "export-data" });
    const r = await s3.send(new GetObjectCommand({ Bucket: n.hubBucket, Key: ex.key }));
    const got = unpackData(Buffer.from(await r.Body!.transformToByteArray()), outDir);
    console.log(`Data: ${got.files} files → ${outDir}`);
    if (!flags.has("skip-evidence")) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: n.hubBucket, Prefix: "evidence/", ContinuationToken: token }));
        for (const o of page.Contents ?? []) if (o.Key && !o.Key.endsWith("/")) keys.push(o.Key);
        token = page.NextContinuationToken;
      } while (token);
      await pool(keys, 8, async (key) => {
        const rel = key.split("/").filter((p) => p && p !== "." && p !== "..");
        const file = path.join(outDir, ...rel);
        const o = await s3.send(new GetObjectCommand({ Bucket: n.hubBucket, Key: key }));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.from(await o.Body!.transformToByteArray()));
      });
      console.log(`Screenshots: ${keys.length}`);
    }
    console.log(`To browse it locally: DATA_DIR=${outDir} npm run dev`);
    return;
  }

  if (cmd === "sweep") {
    const passIds = str("pass")?.split(",");
    const out = await invoke(n.tasksFunction, { task: "sweep", ...(passIds ? { passIds } : {}), scope: flags.has("new") ? "new" : "all", ...(str("pages") ? { maxPages: Number(str("pages")) } : {}) });
    console.log(`Runs started: ${out.runs.join(", ") || "none (no active sites?)"}`);
    return;
  }

  if (cmd === "rescore") {
    console.log(JSON.stringify(await invoke(n.ingestFunction, { task: "rescore" })));
    return;
  }
  throw new UsageError(usageText());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).catch((e) => { console.error(e?.message ?? e); process.exit(e instanceof UsageError ? 64 : 1); });
}

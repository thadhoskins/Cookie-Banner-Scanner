// The operator commands (scripts/cloud.ts) against mocked AWS clients.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { mockClient } from "aws-sdk-client-mock";
import { packData, unpackData } from "../scanner/cloud/bundle";
import { run } from "../scripts/cloud";

const envDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-envs-"));
fs.writeFileSync(path.join(envDir, "t1.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync("infra/environments/example.json", "utf8")), env: "t1" }));
const lambda = mockClient(LambdaClient), s3 = mockClient(S3Client), sm = mockClient(SecretsManagerClient);
const logs: string[] = [];
const opts = { envDir, log: (s: string) => { logs.push(s); } };
const payload = (o: unknown) => ({ Payload: new Uint8Array(Buffer.from(JSON.stringify(o))) as any });
const body = (b: Buffer) => ({ Body: { transformToByteArray: async () => new Uint8Array(b) } as any });
const w = (root: string, rel: string, data: string) => { const f = path.join(root, ...rel.split("/")); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };

test("without a command or environment: usage", async () => {
  await assert.rejects(run([], opts), /push-data/);
  await assert.rejects(run(["sweep"], opts), /push-data/);
});

test("onetrust-secret: saves the OneTrust secret, only where the module is set up", async () => {
  sm.reset();
  let saved: any;
  sm.on(PutSecretValueCommand).callsFake((i) => { saved = i; return {}; });
  await run(["onetrust-secret", "--env", "t1"], { ...opts, readSecret: async () => "from-onetrust" });
  assert.equal(saved.SecretId, "ccm-t1/onetrust");
  assert.deepEqual(JSON.parse(saved.SecretString), { clientSecret: "from-onetrust" });
  await assert.rejects(run(["onetrust-secret", "--env", "t1"], { ...opts, readSecret: async () => "" }), /nothing changed/);
  const { onetrust: _o, ...without } = JSON.parse(fs.readFileSync(path.join(envDir, "t1.json"), "utf8"));
  fs.writeFileSync(path.join(envDir, "t2.json"), JSON.stringify({ ...without, env: "t2" }));
  await assert.rejects(run(["onetrust-secret", "--env", "t2"], { ...opts, readSecret: async () => "x" }), /not set up/);
});

test("onetrust-refresh: runs the refresh in the tasks function", async () => {
  lambda.reset();
  lambda.on(InvokeCommand, { FunctionName: "ccm-t1-tasks" }).resolves(payload({ state: "done", errors: [] }));
  logs.length = 0;
  await run(["onetrust-refresh", "--env", "t1"], opts);
  assert.deepEqual(JSON.parse(Buffer.from(lambda.commandCalls(InvokeCommand)[0].args[0].input.Payload as Uint8Array).toString()), { task: "onetrust-refresh" });
  assert.match(logs.join("\n"), /OneTrust refresh done/);
});

test("secret: keeps the session key unless asked to replace it", async () => {
  sm.reset();
  let saved: any;
  sm.on(GetSecretValueCommand, { SecretId: "ccm-t1/oidc" }).resolves({ SecretString: JSON.stringify({ clientSecret: "SET-ME", sessionSecret: "k".repeat(48) }) });
  sm.on(PutSecretValueCommand).callsFake((i) => { saved = JSON.parse(i.SecretString); return {}; });
  await run(["secret", "--env", "t1"], { ...opts, readSecret: async () => "from-idp" });
  assert.deepEqual(saved, { clientSecret: "from-idp", sessionSecret: "k".repeat(48) });
  await run(["secret", "--env", "t1", "--rotate-session"], { ...opts, readSecret: async () => "from-idp" });
  assert.notEqual(saved.sessionSecret, "k".repeat(48));
  assert.ok(saved.sessionSecret.length >= 32);
  await assert.rejects(run(["secret", "--env", "t1"], { ...opts, readSecret: async () => "" }), /nothing changed/);
});

test("push-data: screenshots to S3, the rest as a bundle the Tasks function imports", async () => {
  s3.reset(); lambda.reset();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-push-"));
  w(data, "runs/r1-us.json", "{}");
  w(data, "evidence/r1-us/a/S0.jpg", "jpeg");
  const puts: { Key: string; ContentType?: string; Body: any }[] = [];
  s3.on(PutObjectCommand).callsFake((i) => { puts.push(i); return {}; });
  let invoked: any;
  lambda.on(InvokeCommand).callsFake((i) => { invoked = { fn: i.FunctionName, p: JSON.parse(Buffer.from(i.Payload).toString()) }; return payload({ files: 1, skipped: 0, migrated: {} }); });
  await run(["push-data", "--env", "t1", "--data", data, "--keep-existing"], opts);
  assert.equal(puts.length, 2, "one screenshot and one bundle");
  const shot = puts.find((p) => p.Key === "evidence/r1-us/a/S0.jpg");
  assert.equal(shot?.ContentType, "image/jpeg");
  const bundleKey = puts.find((p) => p.Key.startsWith("control/import/"))!.Key;
  assert.match(bundleKey, /^control\/import\/\d{8}T\d{6}Z\.jsonl\.gz$/);
  assert.deepEqual(invoked, { fn: "ccm-t1-tasks", p: { task: "import-data", key: bundleKey, keepExisting: true } });
});

test("pull-data: the exported bundle and the screenshots, into a local data directory", async () => {
  s3.reset(); lambda.reset();
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-hubdata-"));
  w(src, "runs/r2-eu.json", "{\"id\":\"r2-eu\"}");
  lambda.on(InvokeCommand).resolves(payload({ key: "control/export/x.jsonl.gz", files: 1, bytes: 10 }));
  s3.on(GetObjectCommand, { Key: "control/export/x.jsonl.gz" }).resolves(body(packData(src).bundle));
  s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "evidence/r2-eu/a/S0.jpg" }, { Key: "evidence/../../escape.jpg" }] });
  s3.on(GetObjectCommand, { Key: "evidence/r2-eu/a/S0.jpg" }).resolves(body(Buffer.from("jpeg")));
  s3.on(GetObjectCommand, { Key: "evidence/../../escape.jpg" }).resolves(body(Buffer.from("x")));
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ccm-pull-")), "copy");
  await run(["pull-data", "--env", "t1", "--out", out], opts);
  assert.equal(fs.readFileSync(path.join(out, "runs", "r2-eu.json"), "utf8"), "{\"id\":\"r2-eu\"}");
  assert.equal(fs.readFileSync(path.join(out, "evidence", "r2-eu", "a", "S0.jpg"), "utf8"), "jpeg");
  assert.ok(!fs.existsSync(path.join(path.dirname(out), "escape.jpg")), "keys can't write outside the copy");
  assert.ok(unpackData(packData(out).bundle, fs.mkdtempSync(path.join(os.tmpdir(), "ccm-x-"))).files >= 1);
});

test("sweep and rescore invoke the right functions", async () => {
  lambda.reset();
  const calls: any[] = [];
  lambda.on(InvokeCommand).callsFake((i) => { calls.push({ fn: i.FunctionName, p: JSON.parse(Buffer.from(i.Payload).toString()) }); return payload({ runs: ["r-eu"] }); });
  await run(["sweep", "--env", "t1", "--pass", "eu", "--new", "--pages", "5"], opts);
  await run(["rescore", "--env", "t1"], opts);
  assert.deepEqual(calls, [
    { fn: "ccm-t1-tasks", p: { task: "sweep", passIds: ["eu"], scope: "new", maxPages: 5 } },
    { fn: "ccm-t1-ingest", p: { task: "rescore" } },
  ]);
  lambda.on(InvokeCommand).resolves({ FunctionError: "Unhandled", ...payload({ errorMessage: "boom" }) });
  await assert.rejects(run(["rescore", "--env", "t1"], opts), /boom/);
});

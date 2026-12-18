// Moving data in and out of the cloud hub: bundles, and the Tasks function's import/export.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";

const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-bundle-hub-"));
Object.assign(process.env, {
  DATA_DIR: hubDir, SCANNER_MODE: "cloud", ALLOW_NO_AUTH: "1", HUB_BUCKET: "hub", AWS_REGION: "us-east-1",
  SCANNERS: JSON.stringify([{ id: "us", passId: "us", region: "us-east-1", parameter: "/ccm-test/scanners/us" }]),
});
const { packData, unpackData, bundled } = await import("../scanner/cloud/bundle");
const { handler } = await import("../scanner/cloud/lambda-api");
const { loadLatest, loadRun } = await import("../scanner/store");

const w = (root: string, rel: string, body: unknown) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
};

test("what goes in a bundle", () => {
  assert.ok(bundled("runs/r1-us.json"));
  assert.ok(bundled("sites/sites.json"));
  assert.ok(!bundled("evidence/r1-us/a/S0.jpg"), "screenshots go to S3 directly");
  assert.ok(!bundled("locks/runs.lock/x"));
  assert.ok(!bundled("latest/.generation"));
  assert.ok(!bundled("runs/r1-us.json.0b9c.tmp"));
});

test("pack and unpack keep every file, and nothing escapes the data directory", () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-bundle-src-"));
  w(src, "runs/r1-us.json", { id: "r1-us" });
  w(src, "scans/r1-us/a.json", { siteId: "a" });
  w(src, "evidence/r1-us/a/S0.jpg", "jpeg");
  w(src, "latest/.generation", "1");
  const { bundle, summary } = packData(src);
  assert.equal(summary.files, 2);

  const dst = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-bundle-dst-"));
  w(dst, "runs/r1-us.json", { id: "kept" });
  assert.equal(unpackData(bundle, dst, { keepExisting: true }).skipped, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dst, "runs", "r1-us.json"), "utf8")).id, "kept");
  const r = unpackData(bundle, dst);
  assert.equal(r.files, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dst, "runs", "r1-us.json"), "utf8")).id, "r1-us");
  assert.ok(!fs.existsSync(path.join(dst, "evidence")));

  for (const p of ["../outside.json", "/etc/x", "a/../../x", "a\\..\\x"]) {
    const evil = gzipSync(JSON.stringify({ p, b: Buffer.from("x").toString("base64") }));
    assert.throws(() => unpackData(evil, dst), /Bad path/, p);
  }
});

test("the Tasks function imports a bundle from the hub bucket, migrates it, and exports", async () => {
  const s3 = mockClient(S3Client);
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-bundle-local-"));
  // A local trial from before the US-baseline change.
  w(src, "runs/20261201T000000Z-texas.json", { id: "20261201T000000Z-texas", passId: "texas", jurisdiction: "US-TX", startedAt: "2026-12-01T00:00:00Z", siteIds: ["a"], done: 1, state: "done" });
  w(src, "latest/US-TX/a.json", { runId: "20261201T000000Z-texas", siteId: "a", jurisdiction: "US-TX", passId: "texas", finishedAt: "2026-12-01T00:10:00Z", findings: [] });
  const { bundle } = packData(src);
  // The hub had already started (and written its own migration marker) before the import.
  w(hubDir, ".migrated-us-baseline", "x");
  assert.equal(loadLatest().length, 0);

  s3.on(GetObjectCommand, { Bucket: "hub", Key: "control/import/trial.jsonl.gz" }).resolves({ Body: { transformToByteArray: async () => new Uint8Array(bundle) } as any });
  const out = await handler({ task: "import-data", key: "control/import/trial.jsonl.gz" }, {});
  assert.equal(out.files, 2);
  assert.equal(out.migrated.latest, 1);
  assert.equal(loadRun("20261201T000000Z-texas")?.passId, "us");
  assert.deepEqual(loadLatest().map((s) => [s.siteId, s.jurisdiction]), [["a", "US"]], "the cached latest scans were reloaded");

  await assert.rejects(handler({ task: "import-data", key: "results/x.jsonl.gz" }, {}), /control\/import/);

  let put: { key?: string; body?: Buffer } = {};
  s3.on(PutObjectCommand).callsFake((i) => { put = { key: i.Key, body: i.Body }; return {}; });
  const ex = await handler({ task: "export-data" }, {});
  assert.match(ex.key, /^control\/export\/\d{8}T\d{6}Z\.jsonl\.gz$/);
  assert.equal(put.key, ex.key);
  const back = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-bundle-back-"));
  unpackData(put.body!, back);
  assert.ok(fs.existsSync(path.join(back, "latest", "US", "a.json")));
  s3.restore();
});

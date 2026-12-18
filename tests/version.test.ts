// The version: one source (package.json), a changelog entry for it, and shown by the API.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-version-"));
process.env.APP_BUILD = "abc1234";
const { APP_VERSION, buildId, versionLabel } = await import("../scanner/version");
const { app } = await import("../app");

test("the version comes from package.json, is semantic, and has a changelog entry", () => {
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.equal(APP_VERSION, pkg.version);
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+$/);
  assert.match(fs.readFileSync("CHANGELOG.md", "utf8"), new RegExp(`^## ${APP_VERSION.replace(/\./g, "\\.")} — \\d{4}-\\d{2}-\\d{2}$`, "m"));
  assert.equal(buildId(), "abc1234");
  assert.equal(versionLabel(), `${APP_VERSION} (abc1234)`);
});

test("the dashboard gets the version and build from /api/meta", async () => {
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const meta = await (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/meta`)).json();
    assert.deepEqual(meta.version, { app: APP_VERSION, build: "abc1234" });
  } finally { srv.close(); }
});

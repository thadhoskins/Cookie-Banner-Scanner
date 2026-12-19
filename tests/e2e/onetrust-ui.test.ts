// The OneTrust pages in a real browser, against a fake OneTrust over HTTP (tests/fixtures/onetrust.ts):
// refresh from the page, the lists and their filters in the URL, review then apply a schedule and a
// publish (and what the fake was sent), the unknown cookies, and Apply switched off with
// ONETRUST_WRITES=false. Local mode: no sign-in, so this user may refresh and change OneTrust.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { ONE, startFakeOneTrust, THREE, type FakeOneTrust } from "../fixtures/onetrust";

const ot: FakeOneTrust = await startFakeOneTrust();
const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-otui-dist-"));
const dirs: string[] = [];
const servers: ChildProcess[] = [];
let browser: Browser;
let page: Page;
let base = "";

const freePort = () => new Promise<number>((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });

/** The real server, as a process, pointed at the fake OneTrust. */
async function startServer(extra: Record<string, string> = {}): Promise<string> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-otui-"));
  dirs.push(dataDir);
  const port = await freePort();
  const server = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    env: {
      ...process.env, PORT: String(port), NODE_ENV: "production", DIST_DIR: distDir, DATA_DIR: dataDir,
      ALLOW_LOCAL_ONETRUST: "1", ONETRUST_HOST: ot.host, ONETRUST_CLIENT_ID: "fake-client", ONETRUST_CLIENT_SECRET: "fake-secret",
      ONETRUST_WRITES: "", EGRESS_SERVICES: "", IP_ECHO_URL: "", ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  servers.push(server);
  return new Promise<string>((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 30_000);
    const read = (b: Buffer) => { out += b; const m = out.match(/Cookie Compliance: (http:\/\/[^\s]+)/); if (m) { clearTimeout(t); resolve(m[1].replace("localhost", "127.0.0.1")); } };
    server.stdout!.on("data", read); server.stderr!.on("data", read);
    server.on("exit", (c) => reject(new Error(`server exited (${c}):\n${out}`)));
  });
}

before(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/vite/bin/vite.js"), "build", "--outDir", distDir, "--emptyOutDir", "--logLevel", "error"], { stdio: "inherit" });
  base = await startServer();
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  (page as any).errors = errors;
});

after(async () => {
  await browser?.close();
  for (const s of servers) s.kill();
  await ot.close();
  fs.rmSync(distDir, { recursive: true, force: true });
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const main = () => page.getByRole("main");
const hash = () => page.evaluate(() => decodeURIComponent(location.hash));
const rows = (id: string) => main().getByTestId(id);
async function waitRows(id: string, n: number) {
  await page.waitForFunction(([id, n]) => document.querySelectorAll(`[data-testid="${id}"]`).length === n, [id, n] as const, { timeout: 15_000 });
}
async function refresh() {
  await main().getByRole("button", { name: "Refresh from OneTrust" }).click();
}
const sent = (method: string, p: string) => ot.calls.filter((c) => c.method === method && c.path === p);

test("Scan schedules: refresh, filters in the URL, review then apply", async () => {
  await page.goto(base + "/#/onetrust/schedules");
  const status = main().getByTestId("onetrust-status");
  await status.getByText(`Connected to ${ot.host}`).waitFor();
  assert.match(await status.innerText(), /Not loaded from OneTrust yet/);

  await refresh();
  await waitRows("website-row", 3);
  assert.match(await status.innerText(), /Data from .* \(3 websites\)/);
  assert.match(await main().getByTestId("schedule-summary").innerText(), /3 websites · 2 have a next scan · 2 need a monthly schedule/);

  // Filters live in the URL.
  await main().getByRole("combobox", { name: /^Show/ }).selectOption("needs");
  await waitRows("website-row", 2);
  assert.match(await hash(), /show=needs/);
  await main().getByRole("combobox", { name: /^Organization/ }).selectOption("Org B");
  await waitRows("website-row", 0);
  assert.match(await hash(), /org=Org\+B/);
  await main().getByRole("button", { name: "Clear filters" }).click();
  await main().getByRole("searchbox").fill("three");
  await waitRows("website-row", 1);
  assert.match(await rows("website-row").innerText(), /three\.example\.com[\s\S]*Needs schedule[\s\S]*Every 1 week/);
  await main().getByRole("button", { name: "Clear filters" }).click();
  await waitRows("website-row", 3);

  // A review only applies to what was reviewed.
  await main().getByLabel("Select two.example.com").check();
  await main().getByRole("button", { name: "Review schedule" }).click();
  const review = main().getByRole("region", { name: "Monthly schedule" });
  await review.waitFor();
  assert.equal(await review.getByTestId("review-row").count(), 1);
  await main().getByRole("combobox", { name: /^Scanner/ }).selectOption("northeurope");
  assert.match(await review.getByTestId("apply-blocked").innerText(), /changed since this review/);
  assert.ok(await review.getByRole("button", { name: /^Schedule/ }).isDisabled());
  await review.getByRole("button", { name: "Cancel" }).click();
  await main().getByRole("button", { name: "Clear selection" }).click();

  // Review, then apply, the two that need a schedule.
  await main().getByRole("button", { name: "Select the 2 that need a schedule" }).click();
  await main().getByText("2 selected").waitFor();
  await main().getByRole("button", { name: "Review schedule" }).click();
  await review.waitFor();
  assert.equal(await review.getByTestId("review-row").count(), 2);
  assert.match(await review.innerText(), /North Europe[\s\S]*Spread over the next 7 days/);
  assert.equal(sent("POST", "/api/cmp/v1/webscans/domains/schedule").length, 0, "a review sends nothing to OneTrust");
  await review.getByRole("button", { name: "Schedule 2 websites" }).click();
  const outcome = main().getByTestId("onetrust-outcome");
  await outcome.getByText("Scheduled 2 of 2 websites").waitFor({ timeout: 15_000 });
  assert.equal(await outcome.getByTestId("outcome-row").count(), 2);

  const calls = sent("POST", "/api/cmp/v1/webscans/domains/schedule");
  assert.equal(calls.length, 1);
  const items = calls[0].body as { domainId: string; geoLocation: string; intervalType: string; timeInterval: number; nextScanDate?: string }[];
  assert.deepEqual(items.map((x) => x.domainId).sort(), [ONE, THREE].sort());
  for (const x of items) {
    assert.equal(x.geoLocation, "northeurope");
    assert.equal(x.intervalType, "MONTH");
    assert.equal(x.timeInterval, 1);
    assert.match(x.nextScanDate ?? "", /T09:00:00$/);
  }
  // The list reloads with the new schedules, and "Just set up" finds them.
  await main().getByTestId("schedule-summary").getByText(/3 have a next scan · 0 need a monthly schedule · 2 just set up/).waitFor({ timeout: 15_000 });
  await main().getByRole("combobox", { name: /^Show/ }).selectOption("set");
  await waitRows("website-row", 2);
  await main().getByRole("button", { name: "Clear filters" }).click();
  assert.deepEqual((page as any).errors, []);
});

test("Script publishing: refresh, filters, review then publish test first", async () => {
  await page.goto(base + "/#/onetrust/scripts");
  await refresh();
  await waitRows("script-row", 3);
  assert.match(await main().getByTestId("publish-summary").innerText(), /3 websites · 2 may need a publish · 1 look current/);
  await main().getByRole("combobox", { name: /^Show/ }).selectOption("current");
  await waitRows("script-row", 1);
  assert.match(await rows("script-row").innerText(), /two\.example\.com[\s\S]*Current[\s\S]*both published/);
  assert.match(await hash(), /onetrust\/scripts\?show=current/);
  await main().getByRole("combobox", { name: /^Show/ }).selectOption("needs");
  await waitRows("script-row", 2);

  await main().getByLabel("Select one.example.com").check();
  await main().getByRole("button", { name: "Review publish" }).click();
  const review = main().getByRole("region", { name: "Publish review" });
  await review.waitFor();
  assert.match(await review.getByTestId("review-row").innerText(), /one\.example\.com\s+Test, then production/);
  await review.getByRole("button", { name: "Publish 1 websites" }).click();
  await main().getByTestId("onetrust-outcome").getByText("Started publish for 1 of 1 websites").waitFor({ timeout: 15_000 });

  const puts = sent("PUT", "/api/cmp/v1/domains/publish").map((c) => new URLSearchParams(c.query));
  assert.deepEqual(puts.map((q) => [q.get("website"), q.get("scriptType")]), [[ONE, "test"], [ONE, "production"]], "test first, then production");
  // The published website's row is loaded again and no longer needs a publish.
  await main().getByTestId("publish-summary").getByText(/1 may need a publish · 2 look current/).waitFor({ timeout: 15_000 });
  assert.deepEqual((page as any).errors, []);
});

test("Unknown cookies: the list, suggestions and filters", async () => {
  await page.goto(base + "/#/onetrust/cookies");
  await refresh();
  await waitRows("cookie-row", 3);
  assert.match(await main().getByTestId("cookies-summary").innerText(), /3 unknown cookies · \d+ with a suggested category/);
  const ga = rows("cookie-row").filter({ hasText: "_ga" });
  assert.match(await ga.innerText(), /one\.example\.com[\s\S]*Performance/);
  await main().getByRole("combobox", { name: /^Website/ }).selectOption("three.example.com");
  await waitRows("cookie-row", 1);
  assert.match(await hash(), /website=three\.example\.com/);
  await main().getByRole("button", { name: "Clear filters" }).click();
  await main().getByRole("searchbox").fill("mystery");
  await waitRows("cookie-row", 1);
  assert.match(await hash(), /q=mystery/);
  // Read-only: nothing to select or apply here.
  assert.equal(await main().getByRole("checkbox").count(), 0);
  assert.deepEqual((page as any).errors, []);
});

test("with ONETRUST_WRITES=false a change can be reviewed but not applied", async () => {
  const offBase = await startServer({ ONETRUST_WRITES: "false" });
  const before = sent("POST", "/api/cmp/v1/webscans/domains/schedule").length;
  await page.goto(offBase + "/#/onetrust/schedules");
  await refresh();
  await waitRows("website-row", 3);
  await main().getByLabel("Select one.example.com").check();
  await main().getByRole("button", { name: "Review schedule" }).click();
  const review = main().getByRole("region", { name: "Monthly schedule" });
  await review.waitFor();
  assert.match(await review.getByTestId("apply-blocked").innerText(), /switched off \(ONETRUST_WRITES=false\)/);
  assert.ok(await review.getByRole("button", { name: "Schedule 1 websites" }).isDisabled());
  assert.equal(sent("POST", "/api/cmp/v1/webscans/domains/schedule").length, before);
  assert.deepEqual((page as any).errors, []);
});

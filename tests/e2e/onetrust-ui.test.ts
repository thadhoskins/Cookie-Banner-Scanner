// The OneTrust pages in a real browser, against a fake OneTrust over HTTP (tests/fixtures/onetrust.ts):
// refresh from the page, the lists and their filters in the URL, review then apply a schedule and a
// publish (and what the fake was sent), the unknown cookies grouped and written back, onboarding a
// site to its script tag, and Apply switched off with ONETRUST_WRITES=false. Local mode: no sign-in, so this user may refresh and change OneTrust.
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
  try {
    await page.waitForFunction(([id, n]) => document.querySelectorAll(`[data-testid="${id}"]`).length === n, [id, n] as const, { timeout: 15_000 });
  } catch (e) {
    const got = await page.evaluate((id) => [...document.querySelectorAll(`[data-testid="${id}"]`)].map((el) => (el as HTMLElement).innerText.slice(0, 80)), id);
    throw new Error(`Expected ${n} ${id} rows, found ${got.length}: ${JSON.stringify(got)} at ${await hash()}` + (process.env.DEBUG_E2E ? `\n${(await main().innerText()).slice(0, 3000)}` : ""));
  }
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

test("Unknown cookies: grouped, with the evidence; confirm a category and it is written to OneTrust", async () => {
  await page.goto(base + "/#/onetrust/cookies");
  await refresh();
  await waitRows("cookie-row", 3);
  assert.match(await main().getByTestId("cookies-summary").innerText(), /3 unknown cookies on 2 websites · 3 to decide/);
  assert.equal(await main().getByLabel("Category for _ga", { exact: true }).inputValue(), "C0002", "suggested: Performance");
  await main().getByRole("combobox", { name: /^Website/ }).selectOption("three.example.com");
  await waitRows("cookie-row", 1);
  assert.match(await hash(), /website=three\.example\.com/);
  await main().getByRole("button", { name: "Clear filters" }).click();
  await main().getByRole("searchbox").fill("mystery");
  await waitRows("cookie-row", 1);
  assert.match(await hash(), /q=mystery/);
  await main().getByRole("button", { name: "Clear filters" }).click();
  await waitRows("cookie-row", 3);

  // The evidence: the same cookie is Performance on two.example.com in OneTrust.
  await main().getByRole("button", { name: "Show evidence for _ga" }).click();
  assert.match(await main().getByTestId("cookie-evidence").innerText(), /the same cookie on other OneTrust websites/);

  // Confirm _ga: reviewed, then set in OneTrust.
  await main().getByLabel("Select _ga (First party)").check();
  await main().getByRole("button", { name: "Review categories" }).click();
  const review = main().getByRole("region", { name: "Cookie categories" });
  await review.waitFor();
  await waitRows("review-row", 1);
  await review.getByRole("button", { name: "Set 1 cookie category in OneTrust" }).click();
  await main().getByTestId("onetrust-outcome").getByText("1 of 1 set in OneTrust.").waitFor({ timeout: 15_000 });
  const put = sent("PUT", "/api/cookiemanager/v1/cookies/ck-ga-1");
  assert.equal(put.length, 1);
  assert.deepEqual(put[0].body, { customCategoryName: "C0002", domainCookieCategoryList: [{ domainId: ONE, categoryId: "C0002" }] });
  await waitRows("cookie-row", 2);

  // "Ask the owner": kept in the app only.
  const before = ot.calls.length;
  await main().getByLabel("Select mystery_id (First party)").check();
  await main().getByRole("button", { name: "Ask the owner" }).click();
  await main().getByTestId("cookies-message").getByText(/ask the owner/).waitFor();
  await waitRows("cookie-row", 1);
  assert.equal(ot.calls.length, before, "nothing was sent to OneTrust");
  await main().getByRole("combobox", { name: /^Status/ }).selectOption("ask-owner");
  await waitRows("cookie-row", 1);
  assert.deepEqual((page as any).errors, []);
});

test("Coverage and onboarding: a live site not in OneTrust is onboarded to its script tag", async () => {
  // A live site the Monitor knows that OneTrust doesn't.
  const r = await fetch(base + "/api/import", { method: "POST", headers: { "content-type": "text/csv" }, body: "url,name,organization\nhttps://four.example.org/,Four,Org A\n" });
  assert.equal(r.status, 200);
  const healthFile = path.join(dirs[0], "sites", "health.json");
  const health = fs.existsSync(healthFile) ? JSON.parse(fs.readFileSync(healthFile, "utf8")) : {};
  const at = new Date().toISOString();
  health["four-example-org"] = { siteId: "four-example-org", state: "active", failures: 0, lastOkAt: at, events: [{ at, source: "check", outcome: "ok", tags: [] }] };
  fs.writeFileSync(healthFile, JSON.stringify(health));

  await page.goto(base + "/#/onetrust/coverage");
  await waitRows("coverage-row", 1);
  assert.match(await main().getByTestId("coverage-summary").innerText(), /1 online, not in OneTrust/);
  await main().getByLabel("Select Four").check();
  await main().getByRole("combobox", { name: "OneTrust organization" }).selectOption({ label: "Org A" });
  await main().getByRole("button", { name: "Review onboarding" }).click();
  const review = main().getByRole("region", { name: "Onboard to OneTrust" });
  await review.waitFor();
  assert.match(await review.innerText(), /Create the website[\s\S]*Scan now and monthly/);
  await review.getByRole("button", { name: "Onboard 1 site" }).click();
  await rows("onboarding-row").getByText("scanning").waitFor({ timeout: 15_000 });
  assert.equal(new URLSearchParams(sent("POST", "/api/cookiemanager/v2/websites")[0].query).get("externalOrgId"), "org a");
  // The scan has finished and found no cookies: published, then the tag.
  await main().getByRole("button", { name: "Move along now" }).click();
  await rows("onboarding-row").getByText("script-ready").waitFor({ timeout: 15_000 });
  assert.match(await rows("onboarding-row").innerText(), /otSDKStub\.js/);
  await waitRows("coverage-row", 0);

  // Sites (Live, the default) shows it in OneTrust; Overview counts what needs attention.
  await page.goto(base + "/#/sites");
  await main().getByRole("row", { name: /Four/ }).getByText("In OneTrust").waitFor();
  assert.equal(await main().getByRole("combobox", { name: /^Show/ }).inputValue(), "live");
  await page.goto(base + "/#/overview");
  await main().getByTestId("needs-attention").waitFor();
  assert.deepEqual((page as any).errors, []);
});

test("with ONETRUST_WRITES=false a change can be reviewed but not applied", async () => {
  const offBase = await startServer({ ONETRUST_WRITES: "false" });
  const before = sent("POST", "/api/cmp/v1/webscans/domains/schedule").length;
  await page.goto(offBase + "/#/onetrust/schedules");
  await refresh();
  await waitRows("website-row", 4); // three, plus the one onboarded above
  await main().getByLabel("Select one.example.com").check();
  await main().getByRole("button", { name: "Review schedule" }).click();
  const review = main().getByRole("region", { name: "Monthly schedule" });
  await review.waitFor();
  assert.match(await review.getByTestId("apply-blocked").innerText(), /switched off \(ONETRUST_WRITES=false\)/);
  assert.ok(await review.getByRole("button", { name: "Schedule 1 websites" }).isDisabled());
  assert.equal(sent("POST", "/api/cmp/v1/webscans/domains/schedule").length, before);
  assert.deepEqual((page as any).errors, []);
});

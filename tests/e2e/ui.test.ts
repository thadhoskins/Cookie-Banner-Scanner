// The dashboard in a real browser: the sidebar and its pages, old addresses, filters in the
// URL, the header's site search, row selection, the Start dialog, the Activity panel and
// Settings. Local mode against the fixture sites (no internet needed).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtures, type Fixture } from "../fixtures/server";

const fx: Fixture = await startFixtures();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-ui-"));
const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-ui-dist-"));
process.env.DATA_DIR = dataDir;

const { importSites } = await import("../../scanner/importer");
const csv = ["url,business_unit", `${fx.url("site-a.test")},Alpha`, `${fx.url("site-b.test")},Beta`, "http://does-not-exist.invalid/,Gamma"].join("\n");
importSites(csv, { mode: "replace", dryRun: false });

let server: ChildProcess;
let browser: Browser;
let page: Page;
let base = "";

before(async () => {
  // This build of the dashboard, so the test never sees an old dist/.
  execFileSync(process.execPath, [path.resolve("node_modules/vite/bin/vite.js"), "build", "--outDir", distDir, "--emptyOutDir", "--logLevel", "error"], { stdio: "inherit" });
  const port = await new Promise<number>((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
  server = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    env: {
      ...process.env, PORT: String(port), NODE_ENV: "production", DIST_DIR: distDir, DATA_DIR: dataDir,
      CHROMIUM_EXTRA_ARGS: "--host-resolver-rules=MAP *.test 127.0.0.1 --no-proxy-server",
      EGRESS_SERVICES: `onetrust=http://127.0.0.1:${fx.port}/egress/otgeo,ipinfo=http://127.0.0.1:${fx.port}/egress/ipinfo`,
      IP_ECHO_URL: "", SETTLE_MS: "800", MAX_PAGES: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  base = await new Promise<string>((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 30_000);
    const read = (b: Buffer) => { out += b; const m = out.match(/Cookie Compliance: (http:\/\/[^\s]+)/); if (m) { clearTimeout(t); resolve(m[1].replace("localhost", "127.0.0.1")); } };
    server.stdout!.on("data", read); server.stderr!.on("data", read);
    server.on("exit", (c) => reject(new Error(`server exited (${c}):\n${out}`)));
  });
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  (page as any).errors = errors;
});

after(async () => {
  await browser?.close();
  server?.kill();
  await fx.close();
  fs.rmSync(distDir, { recursive: true, force: true });
});

const nav = () => page.getByRole("navigation", { name: "Main" });
const current = () => nav().locator('[aria-current="page"]');
const main = () => page.getByRole("main");
const hash = () => page.evaluate(() => decodeURIComponent(location.hash));

test("the sidebar opens every page, and the footer shows the app and version", async () => {
  await page.goto(base + "/");
  await page.getByTestId("version").waitFor();
  const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  assert.match(await page.getByTestId("version").innerText(), new RegExp(`^Cookie Compliance v${version.replace(/\./g, "\\.")}`));
  assert.equal(await page.title(), "Overview · Cookie Compliance");
  for (const section of ["Monitor", "OneTrust", "Admin"]) assert.ok(await nav().getByText(section, { exact: true }).isVisible(), section);

  const pages: [string, string][] = [
    ["Sites", "Sites ("], ["Issues", "Issues by check"], ["Cookies", "No cookies yet"], ["Scans", "No runs yet."],
    ["Reachability", "Unreachable sites and list rows"], ["Scan schedules", "Scan schedules"], ["Script publishing", "Script publishing"],
    ["Unknown cookies", "Unknown cookies"], ["Site inventory", "Import sites from a CSV"], ["Scanners", "This machine is the scanner"],
    ["Activity and logs", "Server log"], ["Settings", "Which findings count"], ["Overview", "No scans yet"],
  ];
  for (const [link, text] of pages) {
    await nav().getByRole("link", { name: link, exact: true }).click();
    await page.getByRole("main").getByText(text).first().waitFor({ timeout: 10_000 });
    assert.equal(await current().innerText(), link);
  }
  // The OneTrust pages say whether the module is connected (it isn't here).
  await nav().getByRole("link", { name: "Scan schedules" }).click();
  assert.match(await page.getByTestId("onetrust-status").innerText(), /Not connected/);
  assert.deepEqual((page as any).errors, []);
});

test("old addresses still open their pages", async () => {
  await page.goto(base + "/#/unreachable");
  await page.getByText("Unreachable sites and list rows").waitFor();
  assert.equal(await current().innerText(), "Reachability");
  await page.goto(base + "/#/import");
  await page.getByText("Import sites from a CSV").waitFor();
  assert.equal(await current().innerText(), "Site inventory");
  await page.goto(base + "/#/runs");
  assert.equal(await current().innerText(), "Scans");
});

test("filters and sort live in the URL and survive a reload", async () => {
  // The fixture sites here were never scanned, so not live: show them all.
  await page.goto(base + "/#/sites?online=all");
  await main().getByRole("heading", { name: /^Sites \(/ }).waitFor();
  await page.getByRole("searchbox", { name: "Search site, organization, owner" }).fill("site-b");
  await page.waitForFunction(() => decodeURIComponent(location.hash).includes("q=site-b"));
  await main().getByText("Sites (1 of").waitFor();
  await page.getByRole("columnheader", { name: "Organization" }).click();
  assert.match(await hash(), /^#\/sites\?.*sort=bu/);
  await page.reload();
  await main().getByText("Sites (1 of").waitFor();
  assert.equal(await page.getByRole("searchbox", { name: "Search site, organization, owner" }).inputValue(), "site-b");
  assert.equal(await page.getByRole("columnheader", { name: /Organization/ }).getAttribute("aria-sort"), "ascending");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.waitForFunction(() => !location.hash.includes("q="));
  assert.equal(await page.getByRole("searchbox", { name: "Search site, organization, owner" }).inputValue(), "");

  // A link with filters opens the page filtered.
  await page.goto(base + "/#/reachability?status=dead");
  await page.getByText("Unreachable sites and list rows").waitFor();
  assert.equal(await main().getByRole("combobox", { name: /^Status/ }).inputValue(), "dead");
});

test("the header's site search opens Sites with the search, offline sites included", async () => {
  await page.goto(base + "/#/overview");
  await page.getByRole("searchbox", { name: "Find a site" }).fill("site-a");
  await page.keyboard.press("Enter");
  await main().getByText("Sites (1 of").waitFor();
  assert.match(await hash(), /^#\/sites\?/);
  assert.match(await hash(), /q=site-a/);
  assert.match(await hash(), /online=all/);
});

test("selected rows start a reachability check; Activity follows it to the end", async () => {
  await page.goto(base + "/#/sites?online=all");
  await main().getByText("Sites (3 of 3)").waitFor();
  await page.getByRole("checkbox", { name: /^Select site-b/ }).check();
  const bar = page.getByRole("region", { name: "Selected rows" });
  await bar.getByText("1 selected").waitFor();
  await bar.getByRole("button", { name: "Check reachability…" }).click();
  const dialog = page.getByRole("dialog", { name: "Start" });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole("tab", { name: "Reachability check" }).getAttribute("aria-selected"), "true");
  assert.ok(await dialog.getByRole("radio", { name: "1 selected site" }).isChecked());
  await dialog.getByRole("button", { name: "Start check" }).click();
  await dialog.waitFor({ state: "detached" });
  const activity = page.getByRole("dialog", { name: "Activity" });
  await activity.waitFor();
  const item = activity.getByTestId("activity-check");
  await item.getByText("done").waitFor({ timeout: 60_000 });
  assert.match(await item.innerText(), /1\/1/);
  assert.match(await item.innerText(), /Live: 1/);
  await page.getByTestId("activity-count").filter({ hasText: "0" }).waitFor();
  // "Select all in this view" picks every site on every page of the view.
  await page.keyboard.press("Escape");
  await activity.waitFor({ state: "detached" });
  await bar.getByRole("button", { name: "Select all 3 in this view" }).click();
  await bar.getByText("3 selected").waitFor();
  await bar.getByRole("button", { name: "Clear selection" }).click();
  await bar.waitFor({ state: "detached" });
});

test("Start › Compliance scan: the location check is in the dialog; the scan shows in Activity and stops", async () => {
  await page.goto(base + "/#/overview");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("menuitem", { name: /Compliance scan/ }).click();
  const dialog = page.getByRole("dialog", { name: "Start" });
  await dialog.getByTestId("location").getByText("Matches the").waitFor({ timeout: 20_000 });
  assert.match(await dialog.getByTestId("location").innerText(), /results will count for US/);
  assert.equal(await dialog.getByRole("radio", { name: /All sites/ }).isChecked(), true);
  // Escape closes without starting anything.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  // From a site's page: "Scan this site" opens the same dialog for that site.
  await page.goto(base + "/#/sites?online=all");
  await page.getByRole("row", { name: /site-b/ }).getByRole("cell").nth(1).click();
  await page.getByRole("button", { name: "Scan this site" }).click();
  await dialog.waitFor();
  assert.ok(await dialog.getByRole("radio", { name: /This site/ }).isChecked());
  await dialog.getByLabel("Check reachability first").uncheck();
  await dialog.getByRole("button", { name: /^Start / }).click();
  const activity = page.getByRole("dialog", { name: "Activity" });
  const run = activity.getByTestId("activity-run").first();
  await run.getByText("running").waitFor({ timeout: 20_000 });
  assert.match(await run.innerText(), /Scan us → US/);
  await run.getByRole("button", { name: /Stop/ }).click();
  await run.getByText(/cancelled|done/).waitFor({ timeout: 60_000 });
  await page.keyboard.press("Escape");

  // The Scans page lists it.
  await nav().getByRole("link", { name: "Scans" }).click();
  await page.getByText("Past runs").waitFor();
  await page.getByRole("cell", { name: "us → US" }).first().waitFor();
});

test("Settings: the Count switch changes how findings count, everywhere", async () => {
  await page.goto(base + "/#/settings");
  await page.getByRole("button", { name: "Confirmed only" }).click();
  await page.getByTestId("version").getByText("counting confirmed findings only").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("countMode")), "confirmed");
  await page.getByRole("button", { name: "All findings" }).click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="version"]')!.textContent!.includes("confirmed"));
  assert.match(await page.getByTestId("onetrust-settings").innerText(), /Connected\s+No/);
});

test("Activity and logs: the jobs, and the server's log", async () => {
  await page.goto(base + "/#/activity");
  await page.getByTestId("server-log").waitFor();
  await page.getByTestId("activity-check").waitFor();
  assert.ok((await page.getByTestId("activity-run").count()) >= 1);
  assert.match(await page.getByTestId("server-log").innerText(), /INFO/);
  assert.deepEqual((page as any).errors, []);
});

// Local API + dashboard server. Binds to 127.0.0.1 only: there is no sign-in in local mode.
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { SETTINGS } from "./scanner/config";
import { loadLatest } from "./scanner/store";
import { RULE_SET_VERSION } from "./scanner/config";
import { app } from "./app";
import { errorInfo, logger } from "./scanner/log";
import { closeBrowser } from "./scanner/browser";

// 4300 by default (3000 is often taken). If the port is busy, the next free one is used.
// Anything that escapes a handler is logged before Node reports it.
process.on("unhandledRejection", (e) => logger.error("process.unhandled", `Unhandled promise rejection: ${(e as any)?.message ?? e}`, { err: errorInfo(e) }));
process.on("uncaughtException", (e) => { logger.error("process.crash", `Uncaught exception: ${e.message}`, { err: errorInfo(e) }); console.error(e); process.exit(1); });
// Stop cleanly on Ctrl-C or a kill. Playwright's own handler closes an open browser but leaves
// the process running, so close it here (for at most 5 s) and then exit.
const stop = (signal: NodeJS.Signals) => {
  logger.info("server.stop", `Stopping (${signal})`);
  Promise.race([closeBrowser().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]).finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

const PORT = Number(process.env.PORT || 4300);
const PORT_TRIES = 20;
const HOST = process.env.HOST || "127.0.0.1";
const httpServer = http.createServer(app);

async function frontEnd() {
  if (process.env.NODE_ENV !== "production" && !process.argv.includes("--production")) {
    const { createServer } = await import("vite");
    const vite = await createServer({
      // Live reload shares the dashboard's port, so no second port is needed.
      server: { middlewareMode: true, hmr: { server: httpServer } },
      appType: "spa",
    });
    app.use(vite.middlewares);
    app.use("*", async (req, res, next) => {
      try {
        const html = await vite.transformIndexHtml(req.originalUrl, fs.readFileSync(path.resolve("index.html"), "utf8"));
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (e) { next(e); }
    });
  } else {
    // DIST_DIR: another build of the dashboard (the UI tests build into a temporary folder).
    const dist = path.resolve(process.env.DIST_DIR || "dist");
    app.use(express.static(dist));
    app.get("*", (_req, res) => res.sendFile(path.join(dist, "index.html")));
  }
}

// Stored data from older versions is migrated, and scans scored with older rules are re-scored
// at start-up (no rescanning; observations are unchanged).
{
  const { migrateData } = await import("./scanner/migrate");
  const m = migrateData();
  if (m.latest || m.scans || m.runs) console.log(`Migrated stored data to the US baseline: ${m.latest} latest, ${m.scans} scan, ${m.runs} run file(s).`);
  const stale = loadLatest().filter((s) => s.ruleSetVersion !== RULE_SET_VERSION).length;
  if (stale) {
    const { rescoreAll } = await import("./scanner/rescore");
    const r = rescoreAll();
    console.log(`Re-scored ${r.files} stored scan(s) with rules ${RULE_SET_VERSION}.`);
  }
  // Sites that already have the failures for "dead" (from before the rule changed) are dead now.
  const { reapplyRules, healthRules } = await import("./scanner/health");
  const dead = reapplyRules();
  if (dead.length) logger.info("health.rules", `Marked ${dead.length} site(s) dead: ${healthRules().failures}+ failed scans or checks in a row`, { data: { sites: dead } });
  if (process.env.DEAD_AFTER_DAYS) logger.warn("config.ignored", "DEAD_AFTER_DAYS is no longer used: a site is marked dead after DEAD_AFTER_FAILURES failures in a row, however long that took.");
}

await frontEnd();
function listen(port: number, triesLeft: number) {
  const onListening = () => {
    httpServer.off("error", onError);
    console.log(`Cookie Compliance: http://localhost:${port}  (data: ${SETTINGS.dataDir})`);
  };
  const onError = (err: NodeJS.ErrnoException) => {
    httpServer.off("listening", onListening);
    if (err.code === "EADDRINUSE" && triesLeft > 0) {
      console.warn(`Port ${port} is in use; trying ${port + 1}.`);
      listen(port + 1, triesLeft - 1);
    } else {
      console.error(err.code === "EADDRINUSE"
        ? `Ports ${PORT}-${port} are all in use. Set PORT in .env to a free port.`
        : `Could not start the server: ${err.message}`);
      process.exit(1);
    }
  };
  httpServer.once("error", onError);
  httpServer.once("listening", onListening);
  httpServer.listen(port, HOST);
}
listen(PORT, PORT_TRIES);

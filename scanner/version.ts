// The app's version, shown in the dashboard footer and recorded in logs and diagnostics.
// - APP_VERSION: semantic version from package.json (CHANGELOG.md says what each one changed).
//   Bump it with `npm version minor --no-git-tag-version` (or patch / major).
// - BUILD: the git commit the code was built from. In AWS the deployment sets it
//   (APP_BUILD on the hub, IMAGE_VERSION on scanners); locally it is read from git once.
import { execSync } from "node:child_process";
import pkg from "../package.json" with { type: "json" };

export const APP_VERSION: string = pkg.version;

let build: string | undefined | null = null;
export function buildId(): string | undefined {
  if (build !== null) return build;
  build = process.env.APP_BUILD || process.env.IMAGE_VERSION || undefined;
  if (!build) {
    try { build = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).toString().trim() || undefined; } catch { build = undefined; }
  }
  return build;
}

/** "0.4.0 (abc1234)". */
export const versionLabel = () => `${APP_VERSION}${buildId() ? ` (${buildId()})` : ""}`;

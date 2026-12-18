// CDK app: one hub stack and one stack per scanner, for the environment named by -c env=<name>
// (settings in infra/environments/<name>.json). docs/DEPLOYMENT.md has the commands.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { loadConfig } from "./config";
import { HubStack } from "./hub-stack";
import { ScannerStack } from "./scanner-stack";

const app = new App();
const envName = app.node.tryGetContext("env") ?? process.env.CCM_ENV;
if (!envName) throw new Error("Name the environment: npx cdk <command> -c env=dev (settings in infra/environments/dev.json)");
const config = loadConfig(envName);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!config.imageVersion) {
  try { config.imageVersion = execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim(); } catch { config.imageVersion = "dev"; }
}
for (const f of ["dist/index.html", "dist/lambda/api.mjs", "dist/lambda/lambdas.mjs"]) {
  if (!fs.existsSync(path.join(root, f))) throw new Error(`${f} is missing: run npm run build:cloud first (docs/DEPLOYMENT.md §5)`);
}
const stackName = (s: string) => `Ccm-${config.env}-${s}`;

new HubStack(app, stackName("Hub"), { env: { account: config.account, region: config.hubRegion }, config, root, description: "Cookie Compliance Monitor hub: dashboard, API, data" });
for (const s of config.scanners) {
  new ScannerStack(app, stackName(`Scanner-${s.id}`), { env: { account: config.account, region: s.region }, config, scanner: s, root, description: `Cookie Compliance Monitor scanner ${s.id} (${s.passId})` });
}

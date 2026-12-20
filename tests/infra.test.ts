// The CDK stacks synthesize, have the resources and permissions the protocol needs, and
// have no circular references (which CloudFormation would refuse at deploy time).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { validate, type DeployConfig } from "../infra/config";
import { HubStack } from "../infra/hub-stack";
import { ScannerStack } from "../infra/scanner-stack";

// A stand-in build output, so the test needs neither a build nor Docker.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-infra-"));
fs.mkdirSync(path.join(root, "dist", "lambda"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "index.html"), "<!doctype html>");
fs.writeFileSync(path.join(root, "dist", "lambda", "api.mjs"), "export const handler = () => {};");

const config: DeployConfig = validate({
  ...JSON.parse(fs.readFileSync("infra/environments/example.json", "utf8")),
  scannerImage: "123456789012.dkr.ecr.eu-central-1.amazonaws.com/scanner:test", imageVersion: "test",
});

function noCycles(t: Template) {
  const res = t.toJSON().Resources as Record<string, any>;
  const deps = (v: any, out: Set<string>) => {
    if (Array.isArray(v)) v.forEach((x) => deps(x, out));
    else if (v && typeof v === "object") {
      if (typeof v.Ref === "string" && res[v.Ref]) out.add(v.Ref);
      if (Array.isArray(v["Fn::GetAtt"]) && res[v["Fn::GetAtt"][0]]) out.add(v["Fn::GetAtt"][0]);
      if (typeof v["Fn::GetAtt"] === "string" && res[v["Fn::GetAtt"].split(".")[0]]) out.add(v["Fn::GetAtt"].split(".")[0]);
      Object.values(v).forEach((x) => deps(x, out));
    }
  };
  const graph = new Map<string, Set<string>>();
  for (const [id, r] of Object.entries(res)) {
    const out = new Set<string>();
    deps(r.Properties, out);
    for (const d of [r.DependsOn ?? []].flat()) out.add(d);
    graph.set(id, out);
  }
  const state = new Map<string, number>();
  const visit = (id: string, trail: string[]) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new Error(`Circular reference: ${[...trail, id].join(" → ")}`);
    state.set(id, 1);
    for (const d of graph.get(id) ?? []) visit(d, [...trail, id]);
    state.set(id, 2);
  };
  for (const id of graph.keys()) visit(id, []);
}

test("settings are checked", () => {
  assert.throws(() => validate({ ...config, account: "12" }), /12-digit/);
  assert.throws(() => validate({ ...config, scanners: [...config.scanners, { id: "us", passId: "us", region: "us-east-2" }] }), /used twice/);
  assert.throws(() => validate({ ...config, homePass: "eu", scanners: config.scanners.filter((s) => s.passId !== "eu") }), /homePass/);
  assert.throws(() => validate({ ...config, hubEnvironment: { PUBLIC_URL: "x" } }), /set by the deployment/);
  assert.throws(() => validate({ ...config, scanners: [{ ...config.scanners[0], environment: { AWS_REGION: "x" } }] }), /set by the deployment/);
  assert.throws(() => validate({ ...config, hubEnvironment: { "bad-name": "x" } }), /not an environment variable name/);
  assert.throws(() => validate({ ...config, domain: { name: "x", certificateArn: "arn:aws:acm:eu-west-1:1:certificate/x" } }), /us-east-1/);
  assert.throws(() => validate({ ...config, onetrust: { host: "onetrust.example.com", clientId: "id" } }), /onetrust\.host/);
  assert.throws(() => validate({ ...config, onetrust: { host: "app.onetrust.com", clientId: "" } }), /onetrust\.clientId/);
  assert.throws(() => validate({ ...config, onetrust: { host: "app.onetrust.com", clientId: "id", refresh: "daily" } }), /onetrust\.refresh/);
  assert.throws(() => validate({ ...config, hubEnvironment: { ONETRUST_WRITES: "true" } }), /set by the deployment/);
  assert.throws(() => validate({ ...config, hubEnvironment: { COOKIE_MODEL: "bedrock" } }), /set by the deployment/);
  assert.throws(() => validate({ ...config, schedule: { sweep: "cron(1 1 * * ? *)", timezone: "UTC", newSites: "daily" } }), /schedule\.newSites/);
  assert.throws(() => validate({ ...config, onetrust: { host: "app.onetrust.com", clientId: "id", model: { region: "nowhere" } } }), /onetrust\.model/);
});

test("hub stack with the OneTrust module", () => {
  const app = new App();
  const c = validate({ ...config, onetrust: { host: "app.onetrust.com", clientId: "client-id", adminGroups: ["onetrust-admins"], refresh: "cron(23 5 * * ? *)", model: { region: "us-east-1" } } });
  const t = Template.fromStack(new HubStack(app, "Hub", { env: { account: c.account, region: "us-east-1" }, config: c, root }));
  noCycles(t);
  t.hasResourceProperties("AWS::SecretsManager::Secret", { Name: "ccm-dev/onetrust" });
  for (const fn of ["ccm-dev-api", "ccm-dev-tasks"]) {
    t.hasResourceProperties("AWS::Lambda::Function", { FunctionName: fn, Environment: { Variables: Match.objectLike({
      ONETRUST_HOST: "app.onetrust.com", ONETRUST_CLIENT_ID: "client-id", ONETRUST_ADMIN_GROUPS: "onetrust-admins", ONETRUST_WRITES: "true", ONETRUST_SECRET_ARN: Match.anyValue(),
      COOKIE_MODEL: "bedrock", COOKIE_MODEL_REGION: "us-east-1",
    }) } });
  }
  t.hasResourceProperties("AWS::Scheduler::Schedule", { Name: "ccm-dev-onetrust-refresh", ScheduleExpression: "cron(23 5 * * ? *)", Target: Match.objectLike({ Input: JSON.stringify({ task: "onetrust-refresh" }) }) });
  t.hasResourceProperties("AWS::Scheduler::Schedule", { Name: "ccm-dev-new-sites-check", ScheduleExpression: "cron(41 6 * * ? *)", Target: Match.objectLike({ Input: JSON.stringify({ task: "check-new-sites" }) }) });
  assert.match(JSON.stringify(t.findResources("AWS::IAM::Policy")), /bedrock-mantle:\*/, "the model can be asked");
  const env = JSON.stringify(t.findResources("AWS::Lambda::Function"));
  assert.doesNotMatch(env, /ONETRUST_CLIENT_SECRET/, "the secret stays in Secrets Manager");
  assert.ok(t.findOutputs("OneTrustSecretArn"));
});

test("hub stack without the OneTrust module has no OneTrust secret or settings", () => {
  const t = Template.fromStack(new HubStack(new App(), "Hub", { env: { account: config.account, region: "us-east-1" }, config: { ...config, onetrust: undefined }, root }));
  assert.doesNotMatch(JSON.stringify(t.toJSON()), /ONETRUST_|COOKIE_MODEL|bedrock|ccm-dev\/onetrust/);
});

test("hub stack", () => {
  const app = new App();
  const hub = new HubStack(app, "Hub", { env: { account: config.account, region: "us-east-1" }, config, root });
  const t = Template.fromStack(hub);
  noCycles(t);
  t.hasResourceProperties("AWS::S3::Bucket", { BucketName: "ccm-dev-hub-123456789012" });
  t.hasResource("AWS::S3::Bucket", { DeletionPolicy: "Retain", Properties: { BucketName: "ccm-dev-hub-123456789012" } });
  t.hasResource("AWS::EFS::FileSystem", { DeletionPolicy: "Retain" });
  t.hasResourceProperties("AWS::SQS::Queue", { QueueName: "ccm-dev-scan-reports" });
  t.hasResourceProperties("AWS::Lambda::EventSourceMapping", { ScalingConfig: { MaximumConcurrency: 2 }, FunctionResponseTypes: ["ReportBatchItemFailures"] });
  t.hasResourceProperties("AWS::Lambda::Function", {
    Handler: "api.handler", Timeout: 29, Architectures: ["arm64"],
    Environment: { Variables: Match.objectLike({ SCANNER_MODE: "cloud", DATA_DIR: "/mnt/data", HOME_PASS: "us", RESOURCE_PREFIX: "ccm-dev", APP_BUILD: Match.anyValue(), ACCOUNT_ID: "123456789012",
      PREAPPROVED_SCANNERS: JSON.stringify([{ id: "us", passId: "us", region: "us-east-1" }, { id: "ca", passId: "california", region: "us-west-1" }, { id: "eu", passId: "eu", region: "eu-central-1" }]) }) },
    FileSystemConfigs: Match.anyValue(),
  });
  const policies = JSON.stringify(t.findResources("AWS::IAM::Policy"));
  // Any scanner of this deployment, in any region, by its fixed names: a new scanner needs no hub deploy.
  assert.match(policies, /arn:aws:ecs:\*:123456789012:task-definition\/ccm-dev-scanner-\*:\*/);
  assert.match(policies, /arn:aws:sqs:\*:123456789012:ccm-dev-\*-now\.fifo/);
  assert.match(policies, /arn:aws:iam::123456789012:role\/ccm-dev-\*-scanner-task/);
  assert.match(policies, /arn:aws:iam::123456789012:role\/ccm-dev-\*-dlq-forwarder/);
  assert.doesNotMatch(policies, /ssm:GetParameter|arn:aws:sqs:\*:123456789012:\*"|role\/\*"/, "no wider than the name pattern");
  const cf = JSON.stringify(t.findResources("AWS::CloudFront::Distribution"));
  for (const p of ["/api/*", "/auth/*", "/evidence/*"]) assert.ok(cf.includes(`"PathPattern":"${p}"`), p);
  t.hasResourceProperties("AWS::Scheduler::Schedule", { ScheduleExpression: "cron(17 3 ? * MON *)", ScheduleExpressionTimezone: "America/Chicago" });
  t.hasResourceProperties("AWS::SecretsManager::Secret", { Name: "ccm-dev/oidc" });
  for (const f of ["ccm-dev-api", "ccm-dev-tasks", "ccm-dev-ingest"]) t.hasResourceProperties("AWS::Lambda::Function", { FunctionName: f });
  t.resourceCountIs("AWS::Budgets::Budget", 1);
  t.resourceCountIs("AWS::EC2::NatGateway", 0);
  t.resourceCountIs("AWS::EC2::Instance", 1);
  // The NAT instance takes traffic from the VPC only: without this the functions can't reach the IdP or AWS APIs.
  const natSg = Object.entries<any>(t.findResources("AWS::EC2::SecurityGroup")).find(([, r]) => r.Properties.GroupDescription === "Security Group for NAT instances")!;
  const ingress = [...(natSg[1].Properties.SecurityGroupIngress ?? []), ...Object.values<any>(t.findResources("AWS::EC2::SecurityGroupIngress")).filter((r) => JSON.stringify(r.Properties.GroupId).includes(natSg[0])).map((r) => r.Properties)];
  assert.equal(ingress.length, 1, JSON.stringify(ingress));
  assert.deepEqual(ingress[0].CidrIp, { "Fn::GetAtt": [Object.keys(t.findResources("AWS::EC2::VPC"))[0], "CidrBlock"] });
  assert.equal(ingress[0].IpProtocol, "-1");
});

test("hub stack with a custom domain, a NAT gateway and extra settings", () => {
  const app = new App();
  const c = validate({ ...config, nat: "gateway", hubEnvironment: { STATUS_MODE: "confirmed" }, domain: { name: "monitor.example.com", certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/abc" } });
  const t = Template.fromStack(new HubStack(app, "Hub", { env: { account: c.account, region: "us-east-1" }, config: c, root }));
  noCycles(t);
  t.resourceCountIs("AWS::EC2::NatGateway", 1);
  t.hasResourceProperties("AWS::Lambda::Function", { Handler: "api.handler", Environment: { Variables: Match.objectLike({ PUBLIC_URL: "https://monitor.example.com", STATUS_MODE: "confirmed" }) } });
  t.hasResourceProperties("AWS::CloudFront::Distribution", { DistributionConfig: Match.objectLike({ Aliases: ["monitor.example.com"] }) });
});

test("scanner stack", async () => {
  const app = new App();
  const s = { ...config.scanners.find((x) => x.id === "eu")!, environment: { NAV_TIMEOUT_MS: "60000" } };
  const t = Template.fromStack(new ScannerStack(app, "ScannerEu", { env: { account: config.account, region: s.region }, config, scanner: s, root }));
  noCycles(t);
  t.hasResourceProperties("AWS::SQS::Queue", { QueueName: "ccm-dev-eu-jobs.fifo", FifoQueue: true, RedrivePolicy: Match.objectLike({ maxReceiveCount: 3 }), VisibilityTimeout: 900 });
  t.hasResourceProperties("AWS::SQS::Queue", { QueueName: "ccm-dev-eu-now.fifo", FifoQueue: true });
  t.resourceCountIs("AWS::EC2::NatGateway", 0);
  const sgs = t.findResources("AWS::EC2::SecurityGroup");
  for (const g of Object.values<any>(sgs)) assert.equal(g.Properties.SecurityGroupIngress, undefined, "no inbound rules");
  t.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "ccm-dev-scanner-eu", RuntimePlatform: { CpuArchitecture: "ARM64", OperatingSystemFamily: "LINUX" },
    ContainerDefinitions: [Match.objectLike({ Image: config.scannerImage, Environment: Match.arrayWith([{ Name: "SCANNER_PASS", Value: "eu" }, { Name: "HUB_BUCKET", Value: "ccm-dev-hub-123456789012" }, { Name: "NAV_TIMEOUT_MS", Value: "60000" }]) })],
  });
  t.hasResourceProperties("AWS::IAM::Role", { RoleName: "ccm-dev-eu-scanner-task" });
  const policies = JSON.stringify(t.findResources("AWS::IAM::Policy"));
  assert.match(policies, /ccm-dev-hub-123456789012\/results\/\*-eu\/\*/);
  assert.match(policies, /arn:aws:sqs:us-east-1:123456789012:ccm-dev-scan-reports/);
  assert.doesNotMatch(policies, /dynamodb|"s3:\*"|"sqs:\*"/, "least privilege");
  t.resourceCountIs("AWS::SSM::Parameter", 0);
  // Registration: sent to the hub's reports queue on deploy, as the forwarder role; deregistration on delete.
  const reg = Object.values<any>(t.findResources("Custom::AWS"));
  assert.equal(reg.length, 1);
  // The SDK call is a CloudFormation Fn::Join (queue URLs and subnet ids are filled in at deploy).
  const joined = (v: any) => typeof v === "string" ? v : v["Fn::Join"][1].map((x: any) => typeof x === "string" ? x : "TOKEN").join("");
  const call = (k: string) => JSON.parse(joined(reg[0].Properties[k]));
  const create = call("Create"), msg = JSON.parse(create.parameters.MessageBody);
  assert.deepEqual([create.service, create.action, create.region, create.parameters.QueueUrl], ["SQS", "sendMessage", "us-east-1", "https://sqs.us-east-1.amazonaws.com/123456789012/ccm-dev-scan-reports"]);
  assert.deepEqual([msg.type, msg.scanner, msg.passId, msg.region, msg.maxTasks, msg.jobsPerTask, msg.slots, msg.imageVersion], ["scanner.register", "eu", "eu", "eu-central-1", 4, 30, 3, "test"]);
  assert.deepEqual([msg.resources.cluster, msg.resources.taskDefinition, msg.resources.spot, msg.resources.subnets.length], ["ccm-dev-eu", "ccm-dev-scanner-eu", true, 2]);
  assert.deepEqual(call("Update").parameters.MessageBody, create.parameters.MessageBody);
  const del = call("Delete");
  assert.deepEqual([JSON.parse(del.parameters.MessageBody).type, del.ignoreErrorCodesMatching], ["scanner.deregister", ".*"]);
  // The hub would refuse a registration that doesn't parse: check it with the hub's own parser.
  const { parseReport } = await import("../scanner/cloud/protocol");
  assert.equal(parseReport(create.parameters.MessageBody.replaceAll("TOKEN", "x")).type, "scanner.register");
  const fns = t.findResources("AWS::Lambda::Function");
  const provider = Object.values<any>(fns).find((f) => f.Properties.Handler === "index.handler");
  assert.ok(JSON.stringify(provider.Properties.Role).includes("DlqRole"), "sent as the forwarder role, which the hub accepts");
  t.hasResourceProperties("AWS::ECS::ClusterCapacityProviderAssociations", { CapacityProviders: Match.arrayWith(["FARGATE_SPOT"]) });
  t.hasResourceProperties("AWS::Lambda::Function", { Handler: "lambdas.deadLetters" });
  t.hasResourceProperties("AWS::Logs::MetricFilter", { FilterPattern: "\"Location check FAILED\"" });
});

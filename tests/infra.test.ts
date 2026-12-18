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
    Environment: { Variables: Match.objectLike({ SCANNER_MODE: "cloud", DATA_DIR: "/mnt/data", HOME_PASS: "us", SCANNERS: Match.stringLikeRegexp("/ccm-dev/scanners/eu") }) },
    FileSystemConfigs: Match.anyValue(),
  });
  t.hasResourceProperties("AWS::Lambda::Function", { Handler: "lambdas.ingest", Environment: { Variables: Match.objectLike({ SCANNER_ROLES: Match.stringLikeRegexp("ccm-dev-eu-scanner-task") }) } });
  const policies = JSON.stringify(t.findResources("AWS::IAM::Policy"));
  assert.match(policies, /arn:aws:ecs:eu-central-1:123456789012:task-definition\/ccm-dev-scanner-eu:\*/);
  assert.match(policies, /arn:aws:sqs:us-west-1:123456789012:ccm-dev-ca-now\.fifo/);
  assert.match(policies, /iam:PassRole/);
  assert.match(policies, /arn:aws:ssm:eu-central-1:123456789012:parameter\/ccm-dev\/scanners\/eu/);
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

test("scanner stack", () => {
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
  t.hasResourceProperties("AWS::SSM::Parameter", { Name: "/ccm-dev/scanners/eu" });
  t.hasResourceProperties("AWS::ECS::ClusterCapacityProviderAssociations", { CapacityProviders: Match.arrayWith(["FARGATE_SPOT"]) });
  t.hasResourceProperties("AWS::Lambda::Function", { Handler: "lambdas.deadLetters" });
  t.hasResourceProperties("AWS::Logs::MetricFilter", { FilterPattern: "\"Location check FAILED\"" });
});

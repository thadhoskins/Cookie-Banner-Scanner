// The AWS side of the transport, against mocked AWS SDK clients (no account needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mockClient } from "aws-sdk-client-mock";
import { ECSClient, ListTasksCommand, RunTaskCommand } from "@aws-sdk/client-ecs";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ReceiveMessageCommand, SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import { GetRoleCommand, IAMClient } from "@aws-sdk/client-iam";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-aws-"));
process.env.AWS_ACCESS_KEY_ID = "test"; process.env.AWS_SECRET_ACCESS_KEY = "test";
const sqs = mockClient(SQSClient), s3 = mockClient(S3Client), ecs = mockClient(ECSClient), iam = mockClient(IAMClient);
const A = await import("../scanner/cloud/aws");
const { deadLetters } = await import("../scanner/cloud/lambdas");

test("queue region from its URL", () => {
  assert.equal(A.queueRegion("https://sqs.eu-central-1.amazonaws.com/123456789012/x.fifo"), "eu-central-1");
  assert.throws(() => A.queueRegion("http://elsewhere/x"));
});

test("SQS: FIFO sends carry group and dedup ids, in batches of 10; receive reads counts and sender", async () => {
  sqs.reset();
  sqs.on(SendMessageBatchCommand).resolves({ Successful: [], Failed: [] });
  const q = new A.SqsQueue("https://sqs.us-west-1.amazonaws.com/123456789012/jobs.fifo");
  await q.send(Array.from({ length: 12 }, (_, i) => ({ body: `m${i}`, groupId: "h", dedupId: `d${i}` })));
  const calls = sqs.commandCalls(SendMessageBatchCommand);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[0].input.Entries!.length, 10);
  assert.equal(calls[0].args[0].input.Entries![0].MessageGroupId, "h");
  assert.equal(calls[0].args[0].input.Entries![0].MessageDeduplicationId, "d0");
  sqs.on(SendMessageBatchCommand).resolves({ Successful: [], Failed: [{ Id: "0", Code: "X", Message: "no", SenderFault: true }] });
  await assert.rejects(q.send([{ body: "x" }]), /refused 1/);
  const std = new A.SqsQueue("https://sqs.us-east-1.amazonaws.com/123456789012/reports");
  sqs.on(SendMessageBatchCommand).resolves({ Successful: [], Failed: [] });
  await std.send([{ body: "r", groupId: "ignored" }]);
  assert.equal(sqs.commandCalls(SendMessageBatchCommand).at(-1)!.args[0].input.Entries![0].MessageGroupId, undefined, "no group id on a standard queue");
  sqs.on(ReceiveMessageCommand).resolves({ Messages: [{ MessageId: "1", Body: "b", ReceiptHandle: "rh", Attributes: { ApproximateReceiveCount: "2", SenderId: "AROAX:task" } }] });
  const [m] = await q.receive({ max: 1, waitSeconds: 0 });
  assert.deepEqual([m.receiveCount, m.senderId, m.receiptHandle], [2, "AROAX:task", "rh"]);
});

test("S3: a missing object reads as null; other errors throw", async () => {
  s3.reset();
  s3.on(GetObjectCommand, { Key: "missing" }).rejects(Object.assign(new Error("nope"), { name: "NoSuchKey" }));
  s3.on(GetObjectCommand, { Key: "denied" }).rejects(Object.assign(new Error("AccessDenied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }));
  s3.on(PutObjectCommand).resolves({});
  const b = new A.S3Blobs("bucket", "us-east-1");
  assert.equal(await b.get("missing"), null);
  await assert.rejects(b.get("denied"), /AccessDenied/);
  await b.put("k", "v", "text/plain");
  assert.equal(s3.commandCalls(PutObjectCommand)[0].args[0].input.ContentType, "text/plain");
  assert.match(await b.link!("evidence/x.jpg", 300), /X-Amz-Signature/);
});

test("ECS: Spot first, on-demand Fargate for what Spot can't place", async () => {
  ecs.reset();
  ecs.on(RunTaskCommand).callsFake((input) => input.capacityProviderStrategy?.[0].capacityProvider === "FARGATE_SPOT"
    ? { tasks: [{ taskArn: "a" }], failures: [{ reason: "Capacity is unavailable at this time" }] }
    : { tasks: Array.from({ length: input.count }, (_, i) => ({ taskArn: `o${i}` })) });
  ecs.on(ListTasksCommand).resolves({ taskArns: ["x", "y"] });
  const t = new A.EcsTasks("eu-central-1", { jobsQueueUrl: "", nowQueueUrl: "", cluster: "c", taskDefinition: "arn:aws:ecs:eu-central-1:1:task-definition/scanner-eu:7", subnets: ["s"], securityGroups: ["g"], spot: true });
  assert.equal(await t.start(3, "run x"), 3);
  const calls = ecs.commandCalls(RunTaskCommand).map((c) => c.args[0].input);
  assert.deepEqual(calls.map((c) => [c.capacityProviderStrategy?.[0].capacityProvider, c.count]), [["FARGATE_SPOT", 3], ["FARGATE", 2]]);
  assert.equal(calls[0].networkConfiguration?.awsvpcConfiguration?.assignPublicIp, "ENABLED");
  assert.equal(await t.running(), 2);
  assert.equal(ecs.commandCalls(ListTasksCommand)[0].args[0].input.family, "scanner-eu");
  ecs.on(RunTaskCommand).resolves({ tasks: [], failures: [{ reason: "RESOURCE:ENI" }] });
  await assert.rejects(t.start(1, "x"), /RESOURCE:ENI/);
});

test("the sender check: explicit roles, or the deployment's role names for any scanner", async () => {
  iam.reset();
  iam.on(GetRoleCommand, { RoleName: "eu-task" }).resolves({ Role: { RoleId: "AROAEU", RoleName: "eu-task", Arn: "a", Path: "/", CreateDate: new Date() } });
  iam.on(GetRoleCommand, { RoleName: "eu-dlq" }).rejects(new Error("NoSuchEntity"));
  const check = (await A.senderCheckFromEnv({ SCANNER_ROLES: JSON.stringify({ eu: ["eu-task", "eu-dlq"] }) }))!;
  assert.equal(await check("eu", "AROAEU:1234"), true);
  assert.equal(await check("eu", "AROAUS:1234"), false);
  assert.equal(await check("us", "AROAEU:1234"), false);
  assert.equal(await check("eu", undefined), false);

  // By name pattern: a scanner registered after the hub was deployed is checked the same way.
  iam.reset();
  iam.on(GetRoleCommand, { RoleName: "ccm-dev-uk-scanner-task" }).resolves({ Role: { RoleId: "AROAUKTASK", RoleName: "x", Arn: "a", Path: "/", CreateDate: new Date() } });
  iam.on(GetRoleCommand, { RoleName: "ccm-dev-uk-dlq-forwarder" }).resolves({ Role: { RoleId: "AROAUKFWD", RoleName: "x", Arn: "a", Path: "/", CreateDate: new Date() } });
  const byName = (await A.senderCheckFromEnv({ RESOURCE_PREFIX: "ccm-dev" }))!;
  assert.equal(await byName("uk", "AROAUKFWD:registration"), true);
  assert.equal(await byName("uk", "AROAUKTASK:task"), true);
  assert.equal(await byName("uk", "AROAEU:task"), false);
  assert.equal(await byName("../x", "AROAUKTASK:task"), false, "only scanner-shaped ids");
  assert.deepEqual(iam.commandCalls(GetRoleCommand).map((c) => c.args[0].input.RoleName).sort(), ["ccm-dev-uk-dlq-forwarder", "ccm-dev-uk-scanner-task"], "looked up once, then cached");
});

test("dead letters become failed results at the hub", async () => {
  sqs.reset();
  sqs.on(SendMessageBatchCommand).resolves({ Successful: [], Failed: [] });
  process.env.REPORTS_QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/reports";
  const job = { v: 1, type: "scan.job", jobId: "r1-eu.s1", runId: "r1-eu", scanner: "eu", site: { id: "s1" }, ruleSetVersion: "x" };
  const rec = (id: string, body: string) => ({ messageId: id, body, attributes: { ApproximateReceiveCount: "3" } }) as any;
  const out = await deadLetters({ Records: [rec("1", JSON.stringify(job)), rec("2", "garbage")] });
  assert.deepEqual(out.batchItemFailures, []);
  const sent = JSON.parse(sqs.commandCalls(SendMessageBatchCommand)[0].args[0].input.Entries![0].MessageBody!);
  assert.deepEqual([sent.type, sent.outcome, sent.siteId, sent.scanner, sent.error.code], ["job.result", "failed", "s1", "eu", "DEAD_LETTER"]);
  assert.equal(sqs.commandCalls(SendMessageBatchCommand).length, 1, "the bad message is dropped");
});

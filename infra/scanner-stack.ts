// One scanner, in the AWS region whose location it scans from: SQS FIFO job queues (sweep and
// priority) with a dead-letter queue, an ECS cluster with a Fargate task definition (Spot,
// arm64), a VPC with public subnets only and no inbound access, a dead-letter forwarder, an
// alarm, and its registration with the hub: on deploy it sends scanner.register to the hub's
// reports queue, on delete scanner.deregister. docs/SCANNERS.md §4.3.
import path from "node:path";
import { CfnOutput, Duration, RemovalPolicy, Stack, Tags, type StackProps } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecrAssets from "aws-cdk-lib/aws-ecr-assets";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as sources from "aws-cdk-lib/aws-lambda-event-sources";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as cr from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import { names, type DeployConfig, type ScannerSpec } from "./config";

export interface ScannerStackProps extends StackProps { config: DeployConfig; scanner: ScannerSpec; root: string }

/** How many times a job is tried (the worker reports a failure itself on the last). */
export const MAX_RECEIVES = 3;

export class ScannerStack extends Stack {
  constructor(scope: Construct, id: string, props: ScannerStackProps) {
    super(scope, id, props);
    const c = props.config, s = props.scanner, n = names(c);
    Tags.of(this).add("app", "cookie-compliance-monitor");
    Tags.of(this).add("env", c.env);
    Tags.of(this).add("scanner", s.id);
    const slots = s.slots ?? 3;

    // Public subnets, public IPs, no NAT: tasks only make outbound calls. Nothing can connect in.
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2, natGateways: 0, subnetConfiguration: [{ name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
      gatewayEndpoints: { s3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    });
    const sg = new ec2.SecurityGroup(this, "TaskSg", { vpc, allowAllOutbound: true, description: "Scanner tasks: outbound only, no inbound rules" });

    const fifo = (qid: string, name: string, dlq: sqs.Queue) => new sqs.Queue(this, qid, {
      queueName: name, fifo: true, contentBasedDeduplication: false, visibilityTimeout: Duration.minutes(15), retentionPeriod: Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, deadLetterQueue: { queue: dlq, maxReceiveCount: MAX_RECEIVES },
      deduplicationScope: sqs.DeduplicationScope.MESSAGE_GROUP, fifoThroughputLimit: sqs.FifoThroughputLimit.PER_MESSAGE_GROUP_ID,
    });
    const dlq = new sqs.Queue(this, "JobsDlq", { queueName: `${n.prefix}-${s.id}-jobs-dlq.fifo`, fifo: true, retentionPeriod: Duration.days(14), encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true });
    const jobs = fifo("Jobs", n.jobsQueue(s.id), dlq);
    const now = fifo("Now", n.nowQueue(s.id), dlq);

    const cluster = new ecs.Cluster(this, "Cluster", { clusterName: n.cluster(s.id), vpc, enableFargateCapacityProviders: true, containerInsightsV2: ecs.ContainerInsights.DISABLED });

    const taskRole = new iam.Role(this, "TaskRole", { roleName: n.taskRole(s.id), assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"), description: `Scanner ${s.id}: its queues, the hub's reports queue, its own prefixes in the hub bucket` });
    jobs.grantConsumeMessages(taskRole);
    now.grantConsumeMessages(taskRole);
    const reportsArn = `arn:aws:sqs:${c.hubRegion}:${c.account}:${n.reportsQueue}`;
    taskRole.addToPolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [reportsArn] }));
    // Run ids end with the pass id, so a scanner can only write its own location's results and screenshots.
    taskRole.addToPolicy(new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [`arn:aws:s3:::${n.hubBucket}/results/*-${s.passId}/*`, `arn:aws:s3:::${n.hubBucket}/evidence/*-${s.passId}/*`] }));
    taskRole.addToPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [`arn:aws:s3:::${n.hubBucket}/control/runs/*`] }));
    const execRole = new iam.Role(this, "ExecRole", { roleName: n.execRole(s.id), assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"), managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AmazonECSTaskExecutionRolePolicy")] });

    const task = new ecs.FargateTaskDefinition(this, "Task", {
      family: n.taskFamily(s.id), cpu: s.cpu ?? 2048, memoryLimitMiB: s.memoryMiB ?? 4096, taskRole, executionRole: execRole,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      ephemeralStorageGiB: 21,
    });
    const image = c.scannerImage ? ecs.ContainerImage.fromRegistry(c.scannerImage)
      : ecs.ContainerImage.fromAsset(props.root, { file: "scanner.Dockerfile", platform: ecrAssets.Platform.LINUX_ARM64, buildArgs: { IMAGE_VERSION: c.imageVersion ?? "dev" } });
    const logGroup = new logs.LogGroup(this, "Logs", { logGroupName: `/${n.prefix}/scanner/${s.id}`, retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    task.addContainer("scanner", {
      image, essential: true, stopTimeout: Duration.seconds(110),
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: "task" }),
      environment: {
        SCANNER_ID: s.id, SCANNER_PASS: s.passId, SCANNER_SLOTS: String(slots), SCANNER_MAX_RECEIVES: String(MAX_RECEIVES),
        JOBS_QUEUE_URL: jobs.queueUrl, NOW_QUEUE_URL: now.queueUrl,
        REPORTS_QUEUE_URL: `https://sqs.${c.hubRegion}.amazonaws.com/${c.account}/${n.reportsQueue}`,
        HUB_BUCKET: n.hubBucket, HUB_REGION: c.hubRegion, IMAGE_VERSION: c.imageVersion ?? "dev", SCAN_CONCURRENCY: String(slots),
        ...s.environment,
      },
    });

    // A job that crashed its task on every try lands here; the forwarder reports it as failed.
    const fwdRole = new iam.Role(this, "DlqRole", { roleName: n.dlqRole(s.id), assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"), managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")] });
    fwdRole.addToPolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [reportsArn] }));
    const fwd = new lambda.Function(this, "DlqForwarder", {
      runtime: lambda.Runtime.NODEJS_22_X, architecture: lambda.Architecture.ARM_64, code: lambda.Code.fromAsset(path.join(props.root, "dist", "lambda")),
      handler: "lambdas.deadLetters", role: fwdRole, timeout: Duration.seconds(30), memorySize: 256,
      environment: { REPORTS_QUEUE_URL: `https://sqs.${c.hubRegion}.amazonaws.com/${c.account}/${n.reportsQueue}`, SCANNER_ID: s.id, NODE_OPTIONS: "--enable-source-maps" },
      logGroup: new logs.LogGroup(this, "DlqLogs", { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY }),
      description: `Reports dead-lettered ${s.id} jobs to the hub as failed`,
    });
    fwd.addEventSource(new sources.SqsEventSource(dlq, { batchSize: 10, reportBatchItemFailures: true }));

    // Registration. The scanner's only address for the hub is its reports queue, whose URL follows
    // from the environment name, account and hub region (fixed names, infra/config.ts). The message
    // goes as the dead-letter forwarder's role, which the hub checks (scanner/cloud/registry.ts).
    // It is sent again whenever its content changes: a new image version, resources or settings.
    // `-c register=<anything new>` forces it (e.g. after restoring the hub's data).
    const reportsUrl = `https://sqs.${c.hubRegion}.amazonaws.com/${c.account}/${n.reportsQueue}`;
    const registration = Stack.of(this).toJsonString({
      v: 1, type: "scanner.register", scanner: s.id, passId: s.passId, region: s.region,
      maxTasks: s.maxTasks ?? 4, jobsPerTask: 10 * slots, slots,
      resources: {
        jobsQueueUrl: jobs.queueUrl, nowQueueUrl: now.queueUrl, cluster: n.cluster(s.id), taskDefinition: n.taskFamily(s.id),
        subnets: vpc.publicSubnets.map((x) => x.subnetId), securityGroups: [sg.securityGroupId], spot: s.spot ?? true,
      },
      stack: this.stackName, imageVersion: c.imageVersion ?? "dev", nonce: this.node.tryGetContext("register") ?? null,
    });
    const send = (body: string, ignoreErrors = false): cr.AwsSdkCall => ({
      service: "SQS", action: "sendMessage", region: c.hubRegion, parameters: { QueueUrl: reportsUrl, MessageBody: body },
      physicalResourceId: cr.PhysicalResourceId.of(`ccm-scanner-${s.id}`), ...(ignoreErrors ? { ignoreErrorCodesMatching: ".*" } : {}),
    });
    const register = new cr.AwsCustomResource(this, "Registration", {
      onCreate: send(registration), onUpdate: send(registration),
      // The hub may already be gone when a scanner is deleted; that must not block the delete.
      onDelete: send(JSON.stringify({ v: 1, type: "scanner.deregister", scanner: s.id, stack: this.stackName }), true),
      role: fwdRole, installLatestAwsSdk: false, timeout: Duration.minutes(2),
    });
    register.node.addDependency(task, jobs, now, fwdRole);

    const topic = new sns.Topic(this, "Alerts", { topicName: `${n.prefix}-${s.id}-alerts` });
    if (c.alertEmail) topic.addSubscription(new subs.EmailSubscription(c.alertEmail));
    new cloudwatch.Alarm(this, "DlqAlarm", {
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }), threshold: 1, evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: `Scanner ${s.id}: jobs that crashed their task on every try`,
    }).addAlarmAction(new cwActions.SnsAction(topic));
    // A location mismatch makes the task exit with code 2; the log line is the signal.
    const mismatch = new logs.MetricFilter(this, "MismatchFilter", { logGroup, metricNamespace: "CookieMonitor", metricName: `LocationMismatch-${s.id}`, filterPattern: logs.FilterPattern.literal("\"Location check FAILED\""), metricValue: "1" });
    new cloudwatch.Alarm(this, "MismatchAlarm", {
      metric: mismatch.metric({ period: Duration.minutes(5), statistic: "Sum" }), threshold: 1, evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: `Scanner ${s.id}: the location check failed; its runs are paused`,
    }).addAlarmAction(new cwActions.SnsAction(topic));

    new CfnOutput(this, "JobsQueueUrl", { value: jobs.queueUrl });
    new CfnOutput(this, "ClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "TaskDefinitionFamily", { value: n.taskFamily(s.id) });
    new CfnOutput(this, "LogGroup", { value: logGroup.logGroupName });
  }
}

// The hub, in us-east-1: dashboard (CloudFront + S3), API (API Gateway + Lambda), data
// (EFS for the JSON store, S3 for scans and screenshots), the scan-reports queue and ingest,
// the sweep schedule, alarms and a budget. docs/DEPLOYMENT.md walks through it.
import path from "node:path";
import { Annotations, CfnOutput, Duration, RemovalPolicy, SecretValue, Stack, Tags, type StackProps } from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as efs from "aws-cdk-lib/aws-efs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as sources from "aws-cdk-lib/aws-lambda-event-sources";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as secrets from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { names, type DeployConfig } from "./config";

export interface HubStackProps extends StackProps { config: DeployConfig; root: string }

export class HubStack extends Stack {
  constructor(scope: Construct, id: string, props: HubStackProps) {
    super(scope, id, props);
    const c = props.config;
    const n = names(c);
    Tags.of(this).add("app", "cookie-compliance-monitor");
    Tags.of(this).add("env", c.env);

    // ------------------------------------------------------------ network (for EFS)
    // Lambdas that mount EFS run in a VPC. They reach AWS APIs, the IdP and sites (the
    // reachability check) through one NAT: an instance by default (a few dollars a month).
    const natInstance = c.nat === "gateway" ? undefined
      : ec2.NatProvider.instanceV2({ instanceType: new ec2.InstanceType("t4g.nano"), machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }), defaultAllowedTraffic: ec2.NatTrafficDirection.OUTBOUND_ONLY });
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2, natGateways: 1,
      natGatewayProvider: natInstance ?? ec2.NatProvider.gateway(),
      subnetConfiguration: [{ name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }, { name: "app", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 }],
      gatewayEndpoints: { s3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    });
    // OUTBOUND_ONLY keeps the internet out; traffic from inside the VPC still has to be let in.
    natInstance?.connections.allowFrom(ec2.Peer.ipv4(vpc.vpcCidrBlock), ec2.Port.allTraffic(), "From the hub's subnets");

    // ------------------------------------------------------------ data
    const fs = new efs.FileSystem(this, "Data", {
      vpc, encrypted: true, performanceMode: efs.PerformanceMode.GENERAL_PURPOSE, throughputMode: efs.ThroughputMode.ELASTIC,
      lifecyclePolicy: efs.LifecyclePolicy.AFTER_30_DAYS, enableAutomaticBackups: true, removalPolicy: RemovalPolicy.RETAIN,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    });
    const ap = fs.addAccessPoint("App", { path: "/data", createAcl: { ownerUid: "1000", ownerGid: "1000", permissions: "750" }, posixUser: { uid: "1000", gid: "1000" } });

    const bucket = new s3.Bucket(this, "HubBucket", {
      bucketName: n.hubBucket, blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true, versioned: false, removalPolicy: RemovalPolicy.RETAIN, objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [
        // Results are kept indefinitely (design decision); older ones move to cheaper storage.
        { id: "results-ia", prefix: "results/", transitions: [{ storageClass: s3.StorageClass.INFREQUENT_ACCESS, transitionAfter: Duration.days(90) }] },
        { id: "evidence-ia", prefix: "evidence/", transitions: [{ storageClass: s3.StorageClass.INFREQUENT_ACCESS, transitionAfter: Duration.days(90) }] },
        { id: "control-expire", prefix: "control/", expiration: Duration.days(30) },
      ],
    });

    const reportsDlq = new sqs.Queue(this, "ReportsDlq", { queueName: `${n.reportsQueue}-dlq`, retentionPeriod: Duration.days(14), encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true });
    const reports = new sqs.Queue(this, "Reports", {
      queueName: n.reportsQueue, visibilityTimeout: Duration.minutes(6), retentionPeriod: Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, deadLetterQueue: { queue: reportsDlq, maxReceiveCount: 5 },
    });

    // The OIDC client secret (set by hand after deploy) and the session-signing key (generated).
    const oidcSecret = new secrets.Secret(this, "OidcSecret", {
      secretName: n.oidcSecret, description: "Cookie Compliance Monitor sign-in: clientSecret (from the IdP) and sessionSecret (generated)",
      generateSecretString: { secretStringTemplate: JSON.stringify({ clientSecret: "SET-ME" }), generateStringKey: "sessionSecret", passwordLength: 48, excludePunctuation: true },
    });

    // The OneTrust client secret (set by hand after deploy), only when the OneTrust module is set up.
    const oneTrustSecret = c.onetrust ? new secrets.Secret(this, "OneTrustSecret", {
      secretName: n.oneTrustSecret, description: "Cookie Compliance OneTrust module: clientSecret of the OneTrust client credential",
      secretObjectValue: { clientSecret: SecretValue.unsafePlainText("SET-ME") },
    }) : undefined;

    // ------------------------------------------------------------ functions
    const code = lambda.Code.fromAsset(path.join(props.root, "dist", "lambda"));
    const sg = new ec2.SecurityGroup(this, "FnSg", { vpc, allowAllOutbound: true, description: "Hub functions" });
    fs.connections.allowDefaultPortFrom(sg);
    // The functions may already reach anything outbound; the EFS egress rule CDK adds is redundant.
    Annotations.of(sg).acknowledgeWarning("@aws-cdk/aws-ec2:ipv4IgnoreEgressRule");
    const publicUrl = c.domain ? `https://${c.domain.name}` : undefined;
    // Scanners in this settings file are approved as soon as they register (scanner/cloud/registry.ts).
    const preapproved = JSON.stringify(c.scanners.map((s) => ({ id: s.id, passId: s.passId, region: s.region })));
    const common: Partial<lambda.FunctionProps> = {
      runtime: lambda.Runtime.NODEJS_22_X, architecture: lambda.Architecture.ARM_64, code,
      vpc, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }, securityGroups: [sg],
      filesystem: lambda.FileSystem.fromEfsAccessPoint(ap, "/mnt/data"),
    };
    const logGroup = (id: string) => new logs.LogGroup(this, `${id}Logs`, { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY });
    const env: Record<string, string> = {
      SCANNER_MODE: "cloud", DATA_DIR: "/mnt/data", HUB_BUCKET: bucket.bucketName, PREAPPROVED_SCANNERS: preapproved, RESOURCE_PREFIX: n.prefix, ACCOUNT_ID: c.account, HOME_PASS: c.homePass ?? "us",
      APP_BUILD: c.imageVersion ?? "dev",
      OIDC_ISSUER: c.oidc.issuer, OIDC_CLIENT_ID: c.oidc.clientId, ...(c.oidc.scopes ? { OIDC_SCOPES: c.oidc.scopes } : {}), // default: chosen by issuer (scanner/cloud/auth.ts)
      OIDC_GROUPS_CLAIM: c.oidc.groupsClaim ?? "groups", VIEWER_GROUPS: (c.oidc.viewerGroups ?? []).join(","), ADMIN_GROUPS: (c.oidc.adminGroups ?? []).join(","),
      OIDC_SECRET_ARN: oidcSecret.secretArn, NODE_OPTIONS: "--enable-source-maps",
      ...(c.onetrust ? {
        ONETRUST_HOST: c.onetrust.host, ONETRUST_CLIENT_ID: c.onetrust.clientId, ONETRUST_SECRET_ARN: oneTrustSecret!.secretArn,
        ONETRUST_ADMIN_GROUPS: (c.onetrust.adminGroups ?? []).join(","), ONETRUST_WRITES: c.onetrust.writes === false ? "false" : "true",
        ...(c.onetrust.model ? { COOKIE_MODEL: "bedrock", ...(c.onetrust.model.id ? { COOKIE_MODEL_ID: c.onetrust.model.id } : {}), ...(c.onetrust.model.region ? { COOKIE_MODEL_REGION: c.onetrust.model.region } : {}) } : {}),
      } : {}),
      ...c.hubEnvironment,
    };

    // Long work (sweeps, the reachability check): up to 15 minutes, no web timeout.
    const tasksFn = new lambda.Function(this, "Tasks", { ...common, functionName: n.tasksFunction, handler: "api.handler", memorySize: 1024, timeout: Duration.minutes(15), environment: env, logGroup: logGroup("Tasks"), description: "Scheduled sweeps and background checks" } as lambda.FunctionProps);
    const apiFn = new lambda.Function(this, "Api", { ...common, functionName: n.apiFunction, handler: "api.handler", memorySize: 1769, timeout: Duration.seconds(29), logGroup: logGroup("Api"), environment: { ...env, TASKS_FUNCTION_NAME: tasksFn.functionName }, description: "Dashboard API" } as lambda.FunctionProps);
    const ingestFn = new lambda.Function(this, "Ingest", {
      ...common, functionName: n.ingestFunction, handler: "lambdas.ingest", memorySize: 1024, timeout: Duration.minutes(1), logGroup: logGroup("Ingest"), description: "Applies scanner reports",
      environment: env,
    } as lambda.FunctionProps);
    // Two at a time at most: writes are locked per run and for site health (scanner/lock.ts).
    ingestFn.addEventSource(new sources.SqsEventSource(reports, { batchSize: 10, maxBatchingWindow: Duration.seconds(5), reportBatchItemFailures: true, maxConcurrency: 2 }));
    tasksFn.grantInvoke(apiFn);

    for (const fn of [apiFn, tasksFn, ingestFn]) {
      bucket.grantReadWrite(fn);
      oidcSecret.grantRead(fn);
      oneTrustSecret?.grantRead(fn);
      fs.grant(fn, "elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite");
    }
    // Dispatch: send jobs to any scanner of this deployment and start its tasks. Scoped by the fixed
    // name pattern (infra/config.ts), in any region, so a scanner that registers later needs no
    // hub deploy. Which scanners are used is decided by the registry (approval in the dashboard).
    const acct = c.account, p = n.prefix;
    const dispatch = new iam.PolicyStatement({ actions: ["sqs:SendMessage", "sqs:GetQueueAttributes"], resources: [`arn:aws:sqs:*:${acct}:${p}-*-jobs.fifo`, `arn:aws:sqs:*:${acct}:${p}-*-now.fifo`] });
    const runTask = new iam.PolicyStatement({ actions: ["ecs:RunTask"], resources: [`arn:aws:ecs:*:${acct}:task-definition/${p}-scanner-*:*`] });
    const listTasks = new iam.PolicyStatement({ actions: ["ecs:ListTasks"], resources: ["*"], conditions: { ArnLike: { "ecs:cluster": `arn:aws:ecs:*:${acct}:cluster/${p}-*` } } });
    const tagTasks = new iam.PolicyStatement({ actions: ["ecs:TagResource"], resources: [`arn:aws:ecs:*:${acct}:task/${p}-*/*`] });
    const passRole = new iam.PolicyStatement({ actions: ["iam:PassRole"], resources: [`arn:aws:iam::${acct}:role/${p}-*-scanner-task`, `arn:aws:iam::${acct}:role/${p}-*-scanner-exec`], conditions: { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } } });
    for (const fn of [apiFn, tasksFn, ingestFn]) for (const st of [dispatch, runTask, listTasks, tagTasks, passRole]) fn.addToRolePolicy(st);
    // Model suggestions for unknown cookies: Claude on Bedrock, through the Messages API endpoint
    // (bedrock-mantle) or plain InvokeModel. Only the API and tasks functions ask.
    if (c.onetrust?.model) {
      const model = new iam.PolicyStatement({ actions: ["bedrock-mantle:*", "bedrock:InvokeModel"], resources: ["*"] });
      for (const fn of [apiFn, tasksFn]) fn.addToRolePolicy(model);
    }
    // Checking who sent a report: the scanner roles' ids.
    ingestFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["iam:GetRole"], resources: [`arn:aws:iam::${acct}:role/${p}-*-scanner-task`, `arn:aws:iam::${acct}:role/${p}-*-dlq-forwarder`] }));

    // ------------------------------------------------------------ web
    const httpApi = new apigw.HttpApi(this, "HttpApi", {
      apiName: `${n.prefix}-api`, defaultIntegration: new integrations.HttpLambdaIntegration("ApiIntegration", apiFn),
      description: "Cookie Compliance Monitor API (sign-in is enforced by the function)",
    });
    const site = new s3.Bucket(this, "SiteBucket", { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED, enforceSSL: true, removalPolicy: RemovalPolicy.DESTROY, autoDeleteObjects: true });
    const apiOrigin = new origins.HttpOrigin(`${httpApi.httpApiId}.execute-api.${this.region}.amazonaws.com`, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY });
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin, viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS, allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED, originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    };
    const headers = new cloudfront.ResponseHeadersPolicy(this, "Headers", {
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true }, frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.SAME_ORIGIN, override: true },
      },
    });
    const dist = new cloudfront.Distribution(this, "Web", {
      comment: `${n.prefix} dashboard`, defaultRootObject: "index.html", priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: { origin: origins.S3BucketOrigin.withOriginAccessControl(site), viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS, responseHeadersPolicy: headers },
      additionalBehaviors: { "/api/*": apiBehavior, "/auth/*": apiBehavior, "/evidence/*": apiBehavior },
      ...(c.domain ? { domainNames: [c.domain.name], certificate: acm.Certificate.fromCertificateArn(this, "Cert", c.domain.certificateArn) } : {}),
    });
    const url = publicUrl ?? `https://${dist.distributionDomainName}`;
    for (const fn of [apiFn, tasksFn, ingestFn]) fn.addEnvironment("PUBLIC_URL", url);
    new s3deploy.BucketDeployment(this, "SiteFiles", {
      destinationBucket: site, distribution: dist, distributionPaths: ["/index.html"],
      sources: [s3deploy.Source.asset(path.join(props.root, "dist"), { exclude: ["server/**", "lambda/**", "scanner/**", "*.map"] })],
    });

    // ------------------------------------------------------------ schedule
    if (c.schedule) {
      const role = new iam.Role(this, "SchedulerRole", { assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com") });
      tasksFn.grantInvoke(role);
      new scheduler.CfnSchedule(this, "Sweep", {
        name: `${n.prefix}-sweep`, description: "Full sweep: every active site from every scanner",
        scheduleExpression: c.schedule.sweep, scheduleExpressionTimezone: c.schedule.timezone, flexibleTimeWindow: { mode: "FLEXIBLE", maximumWindowInMinutes: 30 },
        target: { arn: tasksFn.functionArn, roleArn: role.roleArn, input: JSON.stringify({ task: "sweep" }), retryPolicy: { maximumRetryAttempts: 2 } },
      });
    }

    if (c.schedule?.newSites) {
      const role = new iam.Role(this, "NewSitesCheckRole", { assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com") });
      tasksFn.grantInvoke(role);
      new scheduler.CfnSchedule(this, "NewSitesCheck", {
        name: `${n.prefix}-new-sites-check`, description: "Check new sites (added from OneTrust) every other day until online, or dead after 3 failures",
        scheduleExpression: c.schedule.newSites, scheduleExpressionTimezone: c.schedule.timezone, flexibleTimeWindow: { mode: "FLEXIBLE", maximumWindowInMinutes: 30 },
        target: { arn: tasksFn.functionArn, roleArn: role.roleArn, input: JSON.stringify({ task: "check-new-sites" }), retryPolicy: { maximumRetryAttempts: 1 } },
      });
    }

    if (c.onetrust?.refresh) {
      const role = new iam.Role(this, "OneTrustRefreshRole", { assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com") });
      tasksFn.grantInvoke(role);
      new scheduler.CfnSchedule(this, "OneTrustRefresh", {
        name: `${n.prefix}-onetrust-refresh`, description: "Reload websites, script status and unknown cookies from OneTrust",
        scheduleExpression: c.onetrust.refresh, scheduleExpressionTimezone: c.schedule?.timezone ?? "UTC", flexibleTimeWindow: { mode: "FLEXIBLE", maximumWindowInMinutes: 30 },
        target: { arn: tasksFn.functionArn, roleArn: role.roleArn, input: JSON.stringify({ task: "onetrust-refresh" }), retryPolicy: { maximumRetryAttempts: 1 } },
      });
    }

    // ------------------------------------------------------------ alarms and budget
    const topic = new sns.Topic(this, "Alerts", { topicName: `${n.prefix}-alerts` });
    if (c.alertEmail) topic.addSubscription(new subs.EmailSubscription(c.alertEmail));
    const alarm = (id: string, metric: cloudwatch.IMetric, desc: string, threshold = 1) =>
      new cloudwatch.Alarm(this, id, { metric, threshold, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, alarmDescription: desc })
        .addAlarmAction(new cwActions.SnsAction(topic));
    alarm("ReportsDlqAlarm", reportsDlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }), "Scanner reports the hub could not apply (see the Ingest log)");
    alarm("IngestErrors", ingestFn.metricErrors({ period: Duration.minutes(15) }), "Ingest function errors", 3);
    alarm("ApiErrors", apiFn.metricErrors({ period: Duration.minutes(15) }), "API function errors", 5);
    alarm("TasksErrors", tasksFn.metricErrors({ period: Duration.hours(1) }), "Sweep, background check or OneTrust job failed");
    alarm("ReportsBacklog", reports.metricApproximateAgeOfOldestMessage({ period: Duration.minutes(5) }), "Scanner reports waiting more than 15 minutes", 900);
    if (c.budgetUsd && c.alertEmail) {
      new budgets.CfnBudget(this, "Budget", {
        budget: { budgetName: `${n.prefix}-monthly`, budgetType: "COST", timeUnit: "MONTHLY", budgetLimit: { amount: c.budgetUsd, unit: "USD" } },
        notificationsWithSubscribers: [80, 100].map((p) => ({ notification: { comparisonOperator: "GREATER_THAN", notificationType: p === 100 ? "FORECASTED" : "ACTUAL", threshold: p, thresholdType: "PERCENTAGE" }, subscribers: [{ subscriptionType: "EMAIL", address: c.alertEmail! }] })),
      });
    }

    new CfnOutput(this, "Url", { value: url, description: "Dashboard address (register <Url>/auth/callback as the sign-in redirect)" });
    new CfnOutput(this, "CloudFrontDomain", { value: dist.distributionDomainName, description: "Point the custom domain's DNS (CNAME or alias) here" });
    new CfnOutput(this, "HubBucketName", { value: bucket.bucketName });
    new CfnOutput(this, "ReportsQueueUrl", { value: reports.queueUrl });
    new CfnOutput(this, "OidcSecretArn", { value: oidcSecret.secretArn, description: "Put the IdP client secret in clientSecret" });
    if (oneTrustSecret) new CfnOutput(this, "OneTrustSecretArn", { value: oneTrustSecret.secretArn, description: "Put the OneTrust client credential's secret in clientSecret" });
    new CfnOutput(this, "TasksFunction", { value: tasksFn.functionName });
    new CfnOutput(this, "IngestFunction", { value: ingestFn.functionName });
    new CfnOutput(this, "ApiFunction", { value: apiFn.functionName });
  }
}

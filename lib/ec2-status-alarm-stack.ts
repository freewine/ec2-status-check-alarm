import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as path from 'path';

export interface Ec2StatusAlarmStackProps extends cdk.StackProps {
  /** 已有 SNS Topic ARN。不指定则新建。 */
  snsTopicArn?: string;
  /** 仅在新建 Topic 时有效：邮件订阅地址。 */
  alarmEmail?: string;
  /** 仅处理带此标签的实例（可选）。tagValue 不填表示只要求标签键存在。 */
  tagKey?: string;
  tagValue?: string;
}

export class Ec2StatusAlarmStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: Ec2StatusAlarmStackProps) {
    super(scope, id, props);

    if (props.tagValue && !props.tagKey) throw new Error('指定 tagValue 时必须同时指定 tagKey');
    if (props.snsTopicArn && props.alarmEmail) {
      cdk.Annotations.of(this).addWarning('已指定 snsTopicArn，alarmEmail 将被忽略');
    }

    // ---------- SNS ----------
    let topicArn: string;
    if (props.snsTopicArn) {
      topicArn = props.snsTopicArn;
    } else {
      const topic = new sns.Topic(this, 'AlarmTopic', {
        topicName: 'ec2-status-check-alarm-notify',
        displayName: 'EC2 status check alarm',
      });
      topic.addToResourcePolicy(new iam.PolicyStatement({
        sid: 'AllowCloudWatchPublish',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }));
      if (props.alarmEmail) topic.addSubscription(new subs.EmailSubscription(props.alarmEmail));
      topicArn = topic.topicArn;
      new cdk.CfnOutput(this, 'TopicArn', { value: topicArn });
    }

    // ---------- Lambda ----------
    const dlq = new sqs.Queue(this, 'Dlq', { retentionPeriod: cdk.Duration.days(14), enforceSSL: true });

    const fn = new nodejs.NodejsFunction(this, 'AlarmManager', {
      entry: path.join(__dirname, '../lambda/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(5),
      memorySize: 256,
      // 显式 LogGroup，避免 logRetention 引入自定义资源 Lambda（中国区运行时可用性不确定）
      logGroup: new logs.LogGroup(this, 'LogGroup', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY }),
      deadLetterQueue: dlq,
      retryAttempts: 2,
      environment: {
        SNS_ARN: topicArn,
        PARTITION: this.partition,
        TAG_KEY: props.tagKey ?? '',
        TAG_VALUE: props.tagValue ?? '',
      },
      bundling: { minify: true, target: 'node22' }, // aws-sdk v3 由运行时提供，默认不打包
    });

    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cloudwatch:PutMetricAlarm', 'cloudwatch:DeleteAlarms'],
      resources: [this.formatArn({ service: 'cloudwatch', resource: 'alarm', resourceName: 'EC2-i-*-StatusCheckFailed-*', arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME })],
    }));
    // Describe* 不支持资源级授权
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cloudwatch:DescribeAlarms', 'ec2:DescribeInstances'],
      resources: ['*'],
    }));
    // 创建带 EC2 动作的告警时，CloudWatch 会校验调用者具备相应 EC2 权限
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:RebootInstances', 'ec2:RecoverInstances', 'ec2:DescribeInstanceRecoveryAttribute'],
      resources: ['*'],
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['iam:CreateServiceLinkedRole'],
      resources: [`arn:${this.partition}:iam::*:role/aws-service-role/events.amazonaws.com/AWSServiceRoleForCloudWatchEvents*`],
      conditions: { StringLike: { 'iam:AWSServiceName': 'events.amazonaws.com' } },
    }));

    // ---------- EventBridge ----------
    new events.Rule(this, 'InstanceStateRule', {
      description: 'EC2 running -> 创建状态检查告警；terminated -> 删除告警',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        detail: { state: ['running', 'terminated'] },
      },
      targets: [new targets.LambdaFunction(fn, { retryAttempts: 2 })],
    });

    // ---------- Outputs ----------
    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'BackfillCommand', {
      description: '为现有实例补建告警（已存在的会跳过）',
      value: `aws lambda invoke --region ${this.region} --function-name ${fn.functionName} --cli-binary-format raw-in-base64-out --payload '{"action":"backfill"}' /dev/stdout`,
    });
  }
}

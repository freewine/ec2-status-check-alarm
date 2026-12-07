import * as cdk from 'aws-cdk-lib';
import { Ec2StatusAlarmStack } from '../lib/ec2-status-alarm-stack';

const app = new cdk.App();
const ctx = (k: string): string | undefined => {
  const v = app.node.tryGetContext(k);
  return v === undefined || v === '' ? undefined : String(v);
};

new Ec2StatusAlarmStack(app, 'Ec2StatusAlarmStack', {
  // 账号/区域取自当前 AWS 凭证与 profile（或 AWS_REGION / CDK_DEFAULT_REGION）
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
  snsTopicArn: ctx('snsTopicArn'),
  alarmEmail: ctx('alarmEmail'),
  tagKey: ctx('tagKey'),
  tagValue: ctx('tagValue'),
});

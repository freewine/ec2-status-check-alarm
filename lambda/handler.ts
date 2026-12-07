import {
  CloudWatchClient, PutMetricAlarmCommand, DeleteAlarmsCommand, DescribeAlarmsCommand,
} from '@aws-sdk/client-cloudwatch';
import { EC2Client, DescribeInstancesCommand, Filter } from '@aws-sdk/client-ec2';

const cw = new CloudWatchClient({});
const ec2 = new EC2Client({});

const REGION = process.env.AWS_REGION!;
const PARTITION = process.env.PARTITION || 'aws';
const SNS_ARN = process.env.SNS_ARN!;
const TAG_KEY = process.env.TAG_KEY || '';
const TAG_VALUE = process.env.TAG_VALUE || '';

const alarmNames = (id: string) => ({
  reboot: `EC2-${id}-StatusCheckFailed-Instance-Reboot`,
  recover: `EC2-${id}-StatusCheckFailed-System-Recover`,
});

interface Event {
  action?: 'backfill';
  detail?: { 'instance-id'?: string; state?: string };
}

async function putAlarms(id: string): Promise<void> {
  const n = alarmNames(id);
  const common = {
    Namespace: 'AWS/EC2',
    Dimensions: [{ Name: 'InstanceId', Value: id }],
    Statistic: 'Average' as const,
    Period: 60,
    Threshold: 1,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold' as const,
    TreatMissingData: 'missing',
    OKActions: [SNS_ARN],
  };

  // 两个告警相互独立：recover 不支持的实例类型失败时不影响 reboot 告警
  const results = await Promise.allSettled([
    cw.send(new PutMetricAlarmCommand({
      ...common,
      AlarmName: n.reboot,
      AlarmDescription: 'Instance status check failed: reboot instance and notify',
      MetricName: 'StatusCheckFailed_Instance',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      AlarmActions: [`arn:${PARTITION}:automate:${REGION}:ec2:reboot`, SNS_ARN],
    })),
    cw.send(new PutMetricAlarmCommand({
      ...common,
      AlarmName: n.recover,
      AlarmDescription: 'System status check failed: recover instance and notify',
      MetricName: 'StatusCheckFailed_System',
      EvaluationPeriods: 2,
      DatapointsToAlarm: 2,
      AlarmActions: [`arn:${PARTITION}:automate:${REGION}:ec2:recover`, SNS_ARN],
    })),
  ]);
  const names = [n.reboot, n.recover];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') console.log(`created ${names[i]}`);
    else console.error(`FAILED ${names[i]}:`, r.reason);
  });
  // reboot 告警失败视为错误（触发重试/DLQ）；recover 失败（多为实例类型不支持）仅记录
  if (results[0].status === 'rejected') throw results[0].reason;
}

async function deleteAlarms(id: string): Promise<void> {
  const n = alarmNames(id);
  await cw.send(new DeleteAlarmsCommand({ AlarmNames: [n.reboot, n.recover] })); // 不存在的名称会被忽略
  console.log(`deleted alarms of ${id}`);
}

async function matchesTag(id: string): Promise<boolean> {
  if (!TAG_KEY) return true;
  const r = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [id] }));
  const tags = r.Reservations?.[0]?.Instances?.[0]?.Tags ?? [];
  return tags.some((t) => t.Key === TAG_KEY && (!TAG_VALUE || t.Value === TAG_VALUE));
}

async function existingAlarms(names: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < names.length; i += 100) {
    let token: string | undefined;
    do {
      const r = await cw.send(new DescribeAlarmsCommand({
        AlarmNames: names.slice(i, i + 100), AlarmTypes: ['MetricAlarm'], NextToken: token,
      }));
      r.MetricAlarms?.forEach((a) => a.AlarmName && found.add(a.AlarmName));
      token = r.NextToken;
    } while (token);
  }
  return found;
}

async function backfill() {
  const filters: Filter[] = [{ Name: 'instance-state-name', Values: ['running', 'stopped'] }];
  if (TAG_KEY && TAG_VALUE) filters.push({ Name: `tag:${TAG_KEY}`, Values: [TAG_VALUE] });
  else if (TAG_KEY) filters.push({ Name: 'tag-key', Values: [TAG_KEY] });

  const ids: string[] = [];
  let token: string | undefined;
  do {
    const r = await ec2.send(new DescribeInstancesCommand({ Filters: filters, NextToken: token }));
    r.Reservations?.forEach((x) => x.Instances?.forEach((i) => i.InstanceId && ids.push(i.InstanceId)));
    token = r.NextToken;
  } while (token);

  const existing = await existingAlarms(ids.flatMap((id) => Object.values(alarmNames(id))));
  const summary = { total: ids.length, created: [] as string[], skipped: [] as string[], failed: [] as string[] };
  for (const id of ids) {
    const n = alarmNames(id);
    if (existing.has(n.reboot) && existing.has(n.recover)) { summary.skipped.push(id); continue; }
    try { await putAlarms(id); summary.created.push(id); }
    catch (e) { console.error(`backfill ${id} failed`, e); summary.failed.push(id); }
  }
  console.log('backfill summary', JSON.stringify(summary));
  return summary;
}

export const handler = async (event: Event) => {
  console.log('event', JSON.stringify(event));
  if (event.action === 'backfill') return backfill();

  const id = event.detail?.['instance-id'];
  const state = event.detail?.state;
  if (!id || !state) { console.warn('ignored event'); return; }

  if (state === 'running') {
    if (await matchesTag(id)) await putAlarms(id);
    else console.log(`skip ${id}: tag filter not matched`);
  } else if (state === 'terminated') {
    await deleteAlarms(id); // 终止后标签可能已不可查，直接删除（对没有告警的实例无副作用）
  }
};

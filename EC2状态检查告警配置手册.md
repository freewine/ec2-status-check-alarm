# EC2 状态检查失败告警配置手册（AWS 中国 · 宁夏区）

| 项目 | 值 |
|---|---|
| 区域 | 中国（宁夏）`cn-northwest-1` |
| SNS Topic | `arn:aws-cn:sns:cn-northwest-1:287386280462:Restart_email` |
| 实例状态检查失败 | `StatusCheckFailed_Instance` → 告警通知 + **重启（reboot）** |
| 系统状态检查失败 | `StatusCheckFailed_System` → 告警通知 + **恢复（recover）** |
| 告警恢复（OK） | 两个告警都发送恢复通知 |

参考：[Create alarms that stop, terminate, reboot, or recover an instance](https://docs.amazonaws.cn/en_us/AWSEC2/latest/UserGuide/UsingAlarmActions.html)

> 官方建议：reboot 用于实例状态检查失败，recover 只能用于系统状态检查失败；两类告警评估周期数不能相同以免冲突，建议 reboot 为 3×1 分钟、recover 为 2×1 分钟。状态检查告警可能因数据缺失短暂进入 INSUFFICIENT_DATA，建议按"缺失数据"处理而非视为违规。

---

## 1. 安装 AWS CLI v2

### Linux（x86_64）
```bash
curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip"
unzip awscliv2.zip
sudo ./aws/install
aws --version
```
ARM（Graviton）机器把文件名换成 `awscli-exe-linux-aarch64.zip`。

### macOS
```bash
curl "https://awscli.amazonaws.com/AWSCLIV2.pkg" -o "AWSCLIV2.pkg"
sudo installer -pkg AWSCLIV2.pkg -target /
aws --version
```

### Windows
下载并运行 `https://awscli.amazonaws.com/AWSCLIV2.msi`，安装完成后在新开的命令行里执行 `aws --version`。

---

## 2. 获取 AK/SK（Access Key ID / Secret Access Key）

> 安全建议：不要使用 root 账号的 AK/SK；

1. 登录中国区控制台 https://console.amazonaws.cn/iam/ 。
2. **用户（Users）** → 选择 IAM 用户。用户至少要具有如下的最小权限。
4. 进入用户 → **安全凭证（Security credentials）** → **访问密钥（Access keys）** → **创建访问密钥**，用例选 **Command Line Interface (CLI)**。
5. 记录 Access Key ID 和 Secret Access Key（Secret 仅显示一次，可下载 .csv 保存）。

### 最小权限策略示例
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "cloudwatch:PutMetricAlarm",
        "cloudwatch:DescribeAlarms",
        "cloudwatch:DeleteAlarms",
        "cloudwatch:SetAlarmState",
        "ec2:DescribeInstances",
        "ec2:DescribeInstanceStatus",
        "sns:ListTopics",
        "sns:ListSubscriptionsByTopic"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "iam:CreateServiceLinkedRole",
      "Resource": "arn:aws-cn:iam::*:role/aws-service-role/events.amazonaws.com/AWSServiceRoleForCloudWatchEvents*",
      "Condition": { "StringLike": { "iam:AWSServiceName": "events.amazonaws.com" } }
    }
  ]
}
```
说明：创建带 EC2 动作（reboot/recover）的告警需要 `iam:CreateServiceLinkedRole`，首次创建时 CloudWatch 会自动创建服务关联角色 `AWSServiceRoleForCloudWatchEvents`。

---

## 3. 配置 AWS CLI

```bash
aws configure
```
按提示输入：
```
AWS Access Key ID [None]: <你的AK>
AWS Secret Access Key [None]: <你的SK>
Default region name [None]: cn-northwest-1
Default output format [None]: json
```
验证：
```bash
aws sts get-caller-identity
# 返回的 Arn 应以 arn:aws-cn: 开头
```

---

## 4. 前置检查

### 4.1 确认 SNS 订阅已确认
```bash
aws sns list-subscriptions-by-topic \
  --topic-arn arn:aws-cn:sns:cn-northwest-1:287386280462:Restart_email \
  --region cn-northwest-1
```
`SubscriptionArn` 若为 `PendingConfirmation`，需收件人点击确认邮件中的链接，否则收不到通知。

### 4.2 设置变量（支持多个实例）
```bash
export REGION=cn-northwest-1
export SNS_ARN=arn:aws-cn:sns:cn-northwest-1:287386280462:Restart_email
# 多个实例 ID 以空格分隔
export INSTANCE_IDS="i-aaaaaaaaaaaaaaaaa i-bbbbbbbbbbbbbbbbb i-ccccccccccccccccc"
```
也可以按标签自动获取实例 ID（示例：所有 `Env=prod` 且运行中的实例）：
```bash
export INSTANCE_IDS=$(aws ec2 describe-instances --region $REGION \
  --filters "Name=tag:Env,Values=prod" "Name=instance-state-name,Values=running" \
  --query "Reservations[].Instances[].InstanceId" --output text)
echo $INSTANCE_IDS
```
确认实例状态：
```bash
aws ec2 describe-instance-status --region $REGION --instance-ids $INSTANCE_IDS \
  --query "InstanceStatuses[].{Id:InstanceId,Instance:InstanceStatus.Status,System:SystemStatus.Status}" --output table
```

## 5. 批量创建告警

### 5.1 批量创建脚本 `create_status_alarms.sh`
```bash
#!/usr/bin/env bash
# 用法：./create_status_alarms.sh i-aaa i-bbb ...   （不带参数时使用环境变量 INSTANCE_IDS）
set -uo pipefail

REGION=${REGION:-cn-northwest-1}
SNS_ARN=${SNS_ARN:-arn:aws-cn:sns:cn-northwest-1:287386280462:Restart_email}
if [ $# -gt 0 ]; then IDS="$*"; else IDS="${INSTANCE_IDS:-}"; fi
[ -z "$IDS" ] && { echo "请提供实例 ID"; exit 1; }

OK=(); FAIL=()
for ID in $IDS; do
  echo "==> 处理 $ID"

  # 1) 实例状态检查失败 -> reboot + 通知；恢复时通知（3 x 1 分钟）
  if aws cloudwatch put-metric-alarm --region "$REGION" \
      --alarm-name "EC2-${ID}-StatusCheckFailed-Instance-Reboot" \
      --alarm-description "Instance status check failed: reboot instance and notify" \
      --namespace AWS/EC2 --metric-name StatusCheckFailed_Instance \
      --dimensions Name=InstanceId,Value="$ID" \
      --statistic Average --period 60 \
      --evaluation-periods 3 --datapoints-to-alarm 3 \
      --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold \
      --treat-missing-data missing \
      --alarm-actions "arn:aws-cn:automate:${REGION}:ec2:reboot" "$SNS_ARN" \
      --ok-actions "$SNS_ARN"; then
    OK+=("$ID/Instance-Reboot")
  else
    FAIL+=("$ID/Instance-Reboot")
  fi

  # 2) 系统状态检查失败 -> recover + 通知；恢复时通知（2 x 1 分钟）
  if aws cloudwatch put-metric-alarm --region "$REGION" \
      --alarm-name "EC2-${ID}-StatusCheckFailed-System-Recover" \
      --alarm-description "System status check failed: recover instance and notify" \
      --namespace AWS/EC2 --metric-name StatusCheckFailed_System \
      --dimensions Name=InstanceId,Value="$ID" \
      --statistic Average --period 60 \
      --evaluation-periods 2 --datapoints-to-alarm 2 \
      --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold \
      --treat-missing-data missing \
      --alarm-actions "arn:aws-cn:automate:${REGION}:ec2:recover" "$SNS_ARN" \
      --ok-actions "$SNS_ARN"; then
    OK+=("$ID/System-Recover")
  else
    FAIL+=("$ID/System-Recover")
  fi
done

echo; echo "成功: ${#OK[@]}"; printf '  %s\n' "${OK[@]}"
echo "失败: ${#FAIL[@]}"; [ ${#FAIL[@]} -gt 0 ] && printf '  %s\n' "${FAIL[@]}"
```
执行：
```bash
chmod +x create_status_alarms.sh
./create_status_alarms.sh                       # 使用 INSTANCE_IDS 变量
./create_status_alarms.sh i-aaa... i-bbb...     # 或直接传参
```

参数说明：
- `--alarm-actions`：进入 ALARM 时执行 EC2 动作并发 SNS 通知。
- `--ok-actions`：告警恢复为 OK 时发送 SNS 通知（满足"恢复也通知"需求）。
- 中国区 EC2 动作 ARN 使用 `aws-cn` 分区：`arn:aws-cn:automate:cn-northwest-1:ec2:reboot|recover`。
- 评估周期 reboot=3、recover=2，按官方建议错开，避免两个动作冲突。
- `put-metric-alarm` 对同名告警会覆盖更新，脚本可重复执行。
- recover 仅支持部分实例类型，不支持的实例该条会失败，脚本会在"失败"列表中列出，不影响其他实例。
- 告警名创建后不可修改，仅支持 ASCII 字符。

---

## 6. 验证

### 6.1 查看告警（批量）
```bash
aws cloudwatch describe-alarms --region $REGION \
  --alarm-name-prefix "EC2-i-" \
  --query "MetricAlarms[?contains(AlarmName,'StatusCheckFailed')].{Name:AlarmName,State:StateValue,Period:Period,Eval:EvaluationPeriods}" \
  --output table
```

### 6.2 测试通知（⚠️ 建议在测试实例上进行）
`set-alarm-state` 会触发该状态下配置的动作（SNS 通知；**可能同时触发 reboot**）。请在非生产实例上测试，或先临时创建只含 SNS 动作的测试告警。

```bash
TEST_ID=i-xxxxxxxxxxxxxxxxx   # 测试用实例
# 模拟告警
aws cloudwatch set-alarm-state --region $REGION \
  --alarm-name "EC2-${TEST_ID}-StatusCheckFailed-Instance-Reboot" \
  --state-value ALARM --state-reason "Manual test"

# 模拟恢复
aws cloudwatch set-alarm-state --region $REGION \
  --alarm-name "EC2-${TEST_ID}-StatusCheckFailed-Instance-Reboot" \
  --state-value OK --state-reason "Manual test recovery"
```
> 告警会在下一个评估周期按真实指标回到实际状态。

### 6.3 查看历史
```bash
TEST_ID=i-xxxxxxxxxxxxxxxxx
aws cloudwatch describe-alarm-history --region $REGION \
  --alarm-name "EC2-${TEST_ID}-StatusCheckFailed-System-Recover" \
  --max-records 10
```

---

## 7. 批量删除告警（如需）

**方式一：按实例 ID 删除**（每台实例 2 个告警）

```bash
aws cloudwatch delete-alarms --region $REGION --alarm-names \
  EC2-i-aaaaaaaaaaaaaaaaa-StatusCheckFailed-Instance-Reboot \
  EC2-i-aaaaaaaaaaaaaaaaa-StatusCheckFailed-System-Recover \
  EC2-i-bbbbbbbbbbbbbbbbb-StatusCheckFailed-Instance-Reboot \
  EC2-i-bbbbbbbbbbbbbbbbb-StatusCheckFailed-System-Recover
```

**方式二：一条命令删除本手册创建的所有状态检查告警**

```bash
# 先预览将被删除的告警
aws cloudwatch describe-alarms --region $REGION --alarm-name-prefix "EC2-i-" \
  --query "MetricAlarms[?contains(AlarmName,'StatusCheckFailed')].AlarmName" --output text

# 确认无误后删除
aws cloudwatch delete-alarms --region $REGION --alarm-names $(
  aws cloudwatch describe-alarms --region $REGION --alarm-name-prefix "EC2-i-" \
    --query "MetricAlarms[?contains(AlarmName,'StatusCheckFailed')].AlarmName" --output text)
```

说明：`delete-alarms` 单次最多 100 个告警名，超过 50 台实例请用 8.2 的脚本。

## 8. 注意事项

1. **reboot**：相当于操作系统重启，通常几分钟完成。
2. **recover**：将实例迁移到另一台主机，对实例而言表现为一次计划外重启。
3. 两个告警的评估周期数不同（3 vs 2），避免 reboot 与 recover 冲突。可以根据需要进行调整。

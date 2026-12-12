# EC2 状态检查告警自动化（CDK）

在 EC2 实例创建（`running`）时自动创建状态检查告警，在实例终止（`terminated`）时自动删除。支持 AWS 中国区（`cn-north-1`、`cn-northwest-1`）和国际区，可指定已有 SNS Topic，也可自动新建。告警规格与 [EC2状态检查告警配置手册.md](./EC2状态检查告警配置手册.md) 一致。

## 1. 工作原理

```
EC2 Instance State-change Notification
   ├─ state = running     → Lambda → put-metric-alarm ×2
   └─ state = terminated  → Lambda → delete-alarms ×2
```

| 告警名称 | 指标 | 评估 | 进入 ALARM | 进入 OK |
|---|---|---|---|---|
| `EC2-<id>-StatusCheckFailed-Instance-Reboot` | `StatusCheckFailed_Instance` | 3×60s，平均值 ≥ 1 | reboot + SNS | SNS |
| `EC2-<id>-StatusCheckFailed-System-Recover` | `StatusCheckFailed_System` | 2×60s，平均值 ≥ 1 | recover + SNS | SNS |

- `TreatMissingData=missing`。
- EC2 动作 ARN 按分区生成：`arn:${partition}:automate:${region}:ec2:reboot|recover`。
- 实例 stopped 时不处理，告警保留。
- 创建告警是幂等的（同名覆盖）。reboot 和 recover 相互独立：recover 不支持的实例类型只记日志，不影响 reboot 告警。reboot 告警创建失败会重试 2 次，仍失败则进入 SQS 死信队列。
- 终止实例时直接删除告警，不判断标签（终止后标签可能已不可查，对没有告警的实例无副作用）。

## 2. 创建的资源

| 资源 | 说明 |
|---|---|
| EventBridge Rule | 监听 `aws.ec2` 的 `running` / `terminated` 事件 |
| Lambda `AlarmManager` | Node.js 22（TypeScript，esbuild 打包），异步重试 2 次 |
| IAM Role | 告警创建和删除权限限定为 `EC2-i-*-StatusCheckFailed-*`；`DescribeAlarms`、`DescribeInstances`、EC2 reboot/recover 相关权限；`iam:CreateServiceLinkedRole`（CloudWatch 服务关联角色） |
| CloudWatch LogGroup | Lambda 日志，保留 1 个月 |
| SQS Dead Letter Queue | 保留 14 天，强制 TLS |
| SNS Topic（可选） | 仅在未指定 `snsTopicArn` 时新建，名称 `ec2-status-check-alarm-notify` |

## 3. 前置条件

- Node.js ≥ 18、npm。
- 已配置 AWS 凭证（见 3.2）。
- 部署所用身份需要有创建 CloudFormation、S3、ECR、IAM、Lambda、EventBridge、SNS、SQS、CloudWatch Logs 资源的权限。

### 3.1 安装依赖
```bash
npm install
```

### 3.2 配置凭证和区域
中国区使用中国区账号的 AK/SK（控制台 https://console.amazonaws.cn/iam/）。

```bash
# 方式一：profile
aws configure --profile cn
export AWS_PROFILE=cn

# 方式二：环境变量
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
```

指定目标区域，并验证身份（返回的 Arn 在中国区应以 `arn:aws-cn:` 开头）：
```bash
export CDK_DEFAULT_REGION=cn-northwest-1
export AWS_REGION=cn-northwest-1
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
aws sts get-caller-identity
```

> 要部署到哪个账号，就必须使用那个账号的凭证。使用已有 SNS 时，Topic 最好与部署账号、区域一致（见 4.2）。

## 4. 部署步骤

### 4.1 首次使用：bootstrap
每个“账号 + 区域”只需执行一次，会创建 CDKToolkit 栈（S3、ECR、IAM 角色）：
```bash
npx cdk bootstrap aws://$CDK_DEFAULT_ACCOUNT/$CDK_DEFAULT_REGION
```

### 4.2 选择 SNS 方式

**方式 A：新建 Topic（不指定 `snsTopicArn`）**
```bash
npx cdk deploy                                   # 不订阅
npx cdk deploy -c alarmEmail=you@example.com     # 同时订阅邮件
```
新建的 Topic 已授权本账号的 `cloudwatch.amazonaws.com` 发布消息。邮件订阅需要点击确认邮件中的链接。

**方式 B：使用已有 Topic**
```bash
npx cdk deploy -c snsTopicArn=arn:aws-cn:sns:cn-northwest-1:<account>:<topic>
```
注意：
- CDK 不会修改已有 Topic 的访问策略。必须允许 `cloudwatch.amazonaws.com` 对该 Topic 执行 `sns:Publish`。
- 如果 Topic 位于其他账号，需要在该 Topic 的策略里允许部署账号发布，否则通知会静默失败。
- 告警在哪个区域，Topic 就应当在同一区域。
- 同时指定 `alarmEmail` 时，`alarmEmail` 会被忽略（并给出警告）。

### 4.3 可选：只处理带指定标签的实例
```bash
-c tagKey=Env -c tagValue=prod     # 标签 Env=prod
-c tagKey=AlarmEnabled             # 只要求有该标签键
```
- 指定 `tagValue` 时必须同时指定 `tagKey`。
- 实例启动时标签需要已经存在（例如在 RunInstances 时指定），否则会被跳过。
- 标签过滤只影响创建，终止时始终删除。

### 4.4 部署前预览和部署
```bash
npx cdk synth  <上面选定的 -c 参数>     # 生成模板，检查语法
npx cdk diff   <上面选定的 -c 参数>     # 查看将创建的资源
npx cdk deploy <上面选定的 -c 参数>     # 部署
```
完整示例（cn-northwest-1，新建 SNS，不订阅）：
```bash
export AWS_PROFILE=cn CDK_DEFAULT_REGION=cn-northwest-1 AWS_REGION=cn-northwest-1
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
npx cdk bootstrap aws://$CDK_DEFAULT_ACCOUNT/$CDK_DEFAULT_REGION
npx cdk diff
npx cdk deploy
```

部署完成后的输出：
- `TopicArn`：新建的 Topic（仅方式 A）。
- `FunctionName`：Lambda 名称。
- `BackfillCommand`：补建现有实例告警的命令。

### 4.5 多区域
每个区域独立部署一次（切换 `CDK_DEFAULT_REGION` / `AWS_REGION` 后重复 4.1 到 4.4）。

## 5. 给现有实例补建告警（可选）

事件只覆盖部署之后的实例变更。对已存在的实例，手动调用一次 Lambda：
```bash
aws lambda invoke --region cn-northwest-1 \
  --function-name <FunctionName> \
  --cli-binary-format raw-in-base64-out \
  --payload '{"action":"backfill"}' /dev/stdout
```
- 处理 `running` 和 `stopped` 的实例，遵循标签过滤。
- 两个告警都已存在的实例会跳过，不覆盖。
- 返回 `{total, created[], skipped[], failed[]}`。执行时间较长时建议确认 Lambda 超时（当前 5 分钟）足够，实例数量很大时请分批或联系维护者调整。

## 6. 验证

1. **新建实例**：启动一台测试实例，等待其进入 running（约一分钟），然后查询：
   ```bash
   aws cloudwatch describe-alarms --region cn-northwest-1 \
     --alarm-name-prefix "EC2-<instance-id>-" \
     --query "MetricAlarms[].{Name:AlarmName,State:StateValue}" --output table
   ```
   应看到 Reboot 和 Recover 两个告警。
2. **终止实例**：终止该实例后再次查询，两个告警应已被删除。
3. **查看日志**：栈显式创建了日志组，名称由 CloudFormation 生成，不是默认的 `/aws/lambda/<FunctionName>`。先从函数配置取出实际日志组名再查看：
   ```bash
   LOG_GROUP=$(aws lambda get-function-configuration --region cn-northwest-1 \
     --function-name <FunctionName> --query LoggingConfig.LogGroup --output text)
   aws logs tail "$LOG_GROUP" --region cn-northwest-1 --since 30m
   ```
4. **测试通知**：参见手册第 6.2 节。`set-alarm-state` 会触发已配置的动作，可能包括 reboot，请只在测试实例上进行。

## 7. 排错

| 现象 | 排查 |
|---|---|
| 没有创建告警 | 查看 Lambda 日志。检查是否设置了标签过滤，实例启动时标签是否存在。事件规则在目标区域是否启用 |
| 只有 Reboot 告警，没有 Recover | 实例类型不支持 recover，日志中会有 `FAILED ...Recover` |
| 创建告警报权限错误 | Lambda 角色缺少权限，或者账号首次使用时服务关联角色创建受限。检查日志里的具体错误 |
| 收不到通知 | 新建 Topic 的订阅是否已确认（`PendingConfirmation`）。已有 Topic 的策略是否允许 `cloudwatch.amazonaws.com` 发布 |
| 异步调用失败 | 查看 SQS 死信队列（栈中的 `Dlq`）里的消息 |
| 状态检查进入 INSUFFICIENT_DATA | 手册中已说明，设置了 `TreatMissingData=missing`，一般为短暂现象 |

## 8. 修改配置

- **修改 SNS 或标签参数**：用新的 `-c` 参数重新 `cdk deploy`。此变更只对之后创建的告警生效。要刷新已有告警，需要先删除旧告警，再运行补建（补建会跳过已存在的告警）。
- **修改告警规格**（阈值、周期等）：修改 `lambda/handler.ts` 中的 `putAlarms`，再重新部署。同样只对新建的告警生效，已有告警可以用 CLI 删除后补建。

## 9. 删除（卸载）

完整删除分三步：先删除栈，停止自动化；再清理 Lambda 已创建的告警；最后按需清理其他残留。顺序不能反：如果先删告警、后删栈，中间新启动的实例仍会被自动建告警。

以下命令都需要使用部署时的账号凭证和区域（见 3.2），多区域部署时每个区域执行一遍。

### 9.1 删除栈

```bash
export AWS_REGION=cn-northwest-1 CDK_DEFAULT_REGION=cn-northwest-1
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
npx cdk destroy            # 会要求输入 y 确认；加 --force 可跳过确认
```

`cdk destroy` 删除的资源：

| 资源 | 删除情况 |
|---|---|
| EventBridge Rule、Lambda、IAM Role | 删除 |
| CloudWatch LogGroup（Lambda 日志） | 删除，日志随之丢失。需要保留日志请先导出 |
| SQS 死信队列 | 删除，队列中的消息随之丢失。需要排查失败事件请先查看 |
| SNS Topic 及其邮件订阅（方式 A 新建的） | 删除 |
| 已有 SNS Topic（方式 B） | **不删除，也不修改**。如果当初为本方案手动给 Topic 策略加过 `cloudwatch.amazonaws.com` 的发布权限，不再需要时请自行移除 |

如果没有本地代码，也可以直接删除 CloudFormation 栈，效果相同：
```bash
aws cloudformation delete-stack --region $AWS_REGION --stack-name Ec2StatusAlarmStack
aws cloudformation wait stack-delete-complete --region $AWS_REGION --stack-name Ec2StatusAlarmStack
```

### 9.2 删除 Lambda 已创建的告警

告警是 Lambda 通过 API 创建的，不属于栈资源，`cdk destroy` **不会删除**。栈删除后这些告警仍在计费（见 [price.md](./price.md)），仍会执行 reboot / recover；如果新建的 SNS Topic 已随栈删除，告警的通知会失败。

> 注意：下面的命令按名称匹配 `EC2-i-*StatusCheckFailed*`。如果账号里还有按[手册](./EC2状态检查告警配置手册.md)手动创建的同名告警，也会被一并匹配，请先预览确认。

**删除全部告警**

```bash
# 1. 预览，并统计数量
aws cloudwatch describe-alarms --region $AWS_REGION --alarm-name-prefix "EC2-i-" \
  --query "MetricAlarms[?contains(AlarmName,'StatusCheckFailed')].AlarmName" --output text \
  | tr '\t' '\n' | tee /tmp/ec2-status-alarms.txt
wc -l < /tmp/ec2-status-alarms.txt

# 2. 确认无误后删除（delete-alarms 单次最多 100 个，用 xargs 分批）
xargs -r -n 100 aws cloudwatch delete-alarms --region $AWS_REGION --alarm-names < /tmp/ec2-status-alarms.txt
```

**只删除某台实例的告警**

```bash
ID=i-xxxxxxxxxxxxxxxxx
aws cloudwatch delete-alarms --region $AWS_REGION --alarm-names \
  "EC2-$ID-StatusCheckFailed-Instance-Reboot" "EC2-$ID-StatusCheckFailed-System-Recover"
```

不存在的告警名会被忽略，重复执行没有副作用。

### 9.3 确认删除结果

```bash
# 栈应不存在（报 "does not exist"）
aws cloudformation describe-stacks --region $AWS_REGION --stack-name Ec2StatusAlarmStack

# 告警应为空
aws cloudwatch describe-alarms --region $AWS_REGION --alarm-name-prefix "EC2-i-" \
  --query "MetricAlarms[?contains(AlarmName,'StatusCheckFailed')].AlarmName" --output text
```

### 9.4 其他残留（一般无需处理）

- **CloudWatch 服务关联角色** `AWSServiceRoleForCloudWatchEvents`：首次创建带 EC2 动作的告警时自动生成，不收费，其他带 EC2 动作的告警也会用到，通常保留。
- **CDKToolkit 栈**（bootstrap 创建）：同一账号和区域的其他 CDK 应用也会使用，通常保留。确认没有其他 CDK 应用后才可删除。它的资产 S3 桶设置了保留策略，删除栈后桶仍在，需要清空（含所有对象版本）后手动删除：
  ```bash
  aws cloudformation delete-stack --region $AWS_REGION --stack-name CDKToolkit
  ```

## 10. 项目结构

```
bin/app.ts                          # 入口，读取 -c 参数
lib/ec2-status-alarm-stack.ts       # Stack 定义
lambda/handler.ts                   # Lambda 代码（事件处理 + 补建）
cdk.json  package.json  tsconfig.json
price.md                            # 宁夏区成本评估
```

## 11. 参数汇总

| 参数（`-c`） | 说明 | 默认 |
|---|---|---|
| `snsTopicArn` | 使用已有 SNS Topic | 不指定则新建 |
| `alarmEmail` | 新建 Topic 时的邮件订阅 | 不订阅 |
| `tagKey` / `tagValue` | 只处理带该标签的实例 | 处理全部实例 |

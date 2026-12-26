# GitLab 聊天集成-后端

> 状态：生效 | 权威范围：GitLab 共享集成底座、Webhook 收敛、频道订阅、项目仓库纳管、成员身份映射、Issue 双向同步与双评论区契约 | 代码入口：`server/integrations/gitlab/`、`server/integrations/gitlab-orf-chat/`、`server/routes/gitLabOrfChatRoutes.ts`、`server/integrations/git-push-chat-message.ts` | 最后核验：2026-12-26

## 目标

GitLab 工程动态进入 ORF 原生频道消息流。普通公开或私有频道、以及 `integration_provider = 'gitlab'` 的 GitLab 专属频道可以订阅 GitLab group 或某个 project 的消息；`integration_provider = 'github'` 的 GitHub 专属频道不能绑定 GitLab 订阅。GitLab webhook 只负责事件入口，不负责创建频道。

状态链：

1. GitLab group、project 和 webhook payload 是外部事实源。
2. `chat_channels.integration_provider` 是频道专属集成归属事实源；`NULL` 表示普通频道，`github` 和 `gitlab` 表示专属集成频道。
3. `gitlab_orf_channel_subscriptions` 是 GitLab 事件到 ORF 频道的唯一订阅事实源。
4. `gitlab_orf_event_deliveries` 是每个频道的 GitLab 事件投递和去重事实源。
5. 投递结果是普通 `chat_messages`，由现有聊天系统负责频道可见性、未读、实时事件和推送副作用。

绑定状态链：

1. 频道创建或集成启动时写入 `chat_channels.integration_provider`；频道名、显示名和图标只是展示派生，不定义业务归属。
2. GitLab 订阅创建前，后端读取目标频道并校验 `integration_provider IS NULL OR integration_provider = 'gitlab'`。
3. 订阅创建、启用和事件类型更新只允许频道管理员执行；普通可读用户只能读取已有订阅。
4. GitLab webhook 匹配订阅后，再次校验目标频道仍允许 GitLab 投递；旧数据中若存在指向 GitHub 专属频道的 GitLab 订阅，该订阅不会产生聊天消息。
5. 删除订阅和停用旧订阅只要求频道管理权限，允许管理员清理历史错误配置。

必须保持的不变量：

1. 专属集成频道只能接收自身 provider 的自动投递；GitHub 专属频道不接收 GitLab 事件，GitLab 专属频道不接收 GitHub 事件。
2. 普通频道可以作为人工选择的集成汇聚频道，但绑定事实仍只来自订阅表。
3. `chat_messages` 不是集成绑定事实源，不能通过历史消息反推频道订阅或 provider 归属。
4. GitLab webhook、GitHub 同步和聊天投递账本互不拥有对方的事件语义；它们只通过明确的频道绑定结果组合。

Push 展示契约：

1. GitLab webhook 的 commits 在适配边界归一为“最新提交在前”，聊天格式化层只消费归一后的顺序。
2. 正文先展示推送人、提交总数、项目和分支或标签，再展示最新 5 条提交；截断必须发生在顺序归一之后。
3. 推送人、可定位的提交作者、项目名和短 SHA 都是可点击链接，并使用聊天统一的高识别度链接色；每条提交其余部分只保留单行标题，其余提交由数量提示和 compare 链接承接。
4. GitLab 与 GitHub push 共用 `git-push-chat-message.ts` 的展示规则，机器人名称和时间仍由普通聊天消息头负责。

## 边界

GitLab push、tag、merge request、issue、pipeline 是频道消息，不写入 `notification_events` / `notification_receipts`。

订阅读取要求用户能看到目标频道。订阅创建、启用、停用、删除和事件类型更新要求用户具备频道管理能力：全局频道管理权限、全局成员管理权限，或当前频道成员角色为 `owner` / `admin`。

直接消息和系统频道不参与 GitLab 订阅。GitHub 专属频道也不参与 GitLab 订阅；后端在创建、启用和投递匹配阶段都必须拒绝或忽略跨 provider 绑定。

## 数据模型

| 表 | 职责 |
| --- | --- |
| `gitlab_orf_channel_subscriptions` | 频道订阅事实源；一条记录表示某个频道订阅整个 group 或单个 project 的一组事件类型。 |
| `gitlab_orf_event_deliveries` | 记录 GitLab 事件在某个频道内的 reserve、delivered、failed、ignored 状态。唯一去重边界是 `(team_id, chat_channel_id, external_event_key)`。 |
| `chat_channels` | ORF 原生聊天频道事实源；`integration_provider` 表示专属集成频道归属。 |
| `chat_messages` | ORF 原生聊天消息事实源。 |

事件 key 优先使用 GitLab `X-Gitlab-Event-UUID`。没有该 header 时，由 project id、事件类型、ref、对象属性和 SHA 生成稳定摘要。

## 配置

| 变量 | 说明 |
| --- | --- |
| `GITLAB_ORF_CHAT_ENABLED` | 是否启用 GitLab -> ORF 聊天集成。 |
| `GITLAB_URL` | GitLab 站点地址。 |
| `GITLAB_ORF_CHAT_GROUP` | 要覆盖的 GitLab group，默认 `develop`。 |
| `GITLAB_ORF_CHAT_HOOK_MODE` | Hook 收敛模式：`group`、`project`、`both`，默认 `group`。Group hooks 需要 GitLab Premium/Ultimate，并要求调用者是管理员或 group Owner。 |
| `GITLAB_ORF_CHAT_RECONCILE_INTERVAL_SECONDS` | hook 收敛间隔，默认 60 秒。 |
| `GITLAB_ORF_CHAT_ACCESS_TOKEN` | GitLab API token，用于列出 group projects 并维护 group/project webhooks。 |
| `GITLAB_ORF_CHAT_WEBHOOK_URL` | ORF 入站 webhook URL，例如 `https://<PUBLIC_DOMAIN>/webhooks/gitlab/orf-chat`。 |
| `GITLAB_ORF_CHAT_WEBHOOK_SECRET` | 兼容旧 GitLab token 校验，ORF 校验 `X-Gitlab-Token`。 |
| `GITLAB_ORF_CHAT_SIGNING_TOKEN` | GitLab Standard Webhooks signing token，ORF 校验 `webhook-id`、`webhook-timestamp`、`webhook-signature`。 |
| `GITLAB_ORF_CHAT_WEBHOOK_MAX_BODY_BYTES` | 入站 webhook 最大 body，默认 1 MiB。 |
| `GITLAB_ORF_CHAT_BOT_NAME` | ORF 聊天消息作者名称，默认 `GitLab`。 |
| `GITLAB_ORF_CHAT_BOT_EMAIL` | ORF 内部 bot 用户 email，默认 `gitlab@orf.local`。 |

## 运行方式与收敛规则

后端启动时随 optional integrations 注册：

- 只要配置了 webhook secret 或 signing token，即注册共享入口 `/webhooks/gitlab/orf-chat`（同时服务项目仓库 Issue 双向同步、代码关联及聊天推送）；`GITLAB_ORF_CHAT_ENABLED` 仅控制是否向 ORF 聊天频道投递消息。
- 只要配置了 `GITLAB_URL`、`GITLAB_ORF_CHAT_ACCESS_TOKEN`、`GITLAB_ORF_CHAT_WEBHOOK_URL` 和任一 webhook 验证 token，启动后即自动收敛一次 GitLab Hook，并按间隔继续收敛。
- 手动执行一次收敛：`npm run gitlab:orf-chat:reconcile`。

收敛只维护 GitLab webhook，不创建 ORF 频道，不写订阅。订阅事实只来自 ORF 频道订阅 API。

## 管理接口

| 接口 | 职责 |
| --- | --- |
| `GET /api/settings/gitlab-orf-chat` | 返回配置状态、GitLab project 列表、当前订阅和可订阅频道。 |
| `POST /api/settings/gitlab-orf-chat/reconcile` | 管理员手动触发一次 GitLab hook 收敛。 |
| `GET /api/chat/channels/:channelId/gitlab-subscriptions` | 可读用户返回当前频道的 GitLab 订阅数据和可选 project。 |
| `POST /api/chat/channels/:channelId/gitlab-subscriptions` | 频道管理员为当前频道新增 group 或 project 订阅；跨 provider 目标返回 409。 |
| `PATCH /api/chat/channels/:channelId/gitlab-subscriptions/:subscriptionId` | 频道管理员启用、停用或更新事件类型；跨 provider 目标只允许停用。 |
| `DELETE /api/chat/channels/:channelId/gitlab-subscriptions/:subscriptionId` | 频道管理员删除订阅；允许删除历史错误绑定。 |

## 失败和重试

事件按匹配到的订阅逐个进入 `gitlab_orf_event_deliveries` 的 `reserved` 状态，再调用现有聊天发送路径：

- 发送成功后状态变为 `delivered`，并记录 `chat_message_id`；失败变为 `failed` 允许重试。
- `reserved` 超过 10 分钟允许重新 reserve，避免进程中断留下永久占用。
- 同一 GitLab 事件可投递到多个频道，去重只在频道内生效；跨 provider 的历史错误订阅在匹配阶段过滤。

## 模块结构

```mermaid
flowchart LR
    C["chat_channels（integration_provider 事实源）"] --> B["GitLab 订阅绑定（创建/更新/删除）"]
    B -->|"合法 GitLab 目标"| S["gitlab_orf_channel_subscriptions（订阅事实源）"]
    B -->|"无管理权限"| F403["403"]
    B -->|"GitHub 专属频道"| F409["409 provider conflict"]
    W["GitLab webhook（解析外部事件）"] --> M["订阅匹配"]
    S --> M
    C --> M
    M -->|"合法目标"| D["gitlab_orf_event_deliveries（投递幂等）"]
    M -->|"目标 provider 冲突"| X["忽略旧错误绑定"]
    D --> CH["chat_messages（普通聊天消息结果）"]
```

## 项目仓库纳管与问题双向同步

通过校验的 Webhook 分别进入频道订阅、代码关联与 Issue 双向同步流程。共享 GitLab API、Webhook 签名校验、Hook 自动收敛（包含 `issues_events` 与 `note_events`）与成员身份映射归属 `server/integrations/gitlab/`，聊天频道订阅与消息投递归属 `server/integrations/gitlab-orf-chat/`。

- **仓库纳管唯一事实源（`project_gitlab_repositories`）**：同团队内一个 ORF 项目可纳管 `0..N` 个 GitLab 仓库，单个 GitLab 仓库 `(team_id, instance_key, gitlab_project_id)` 最多归属一个 ORF 项目。纳管关系同时生效 **GitLab Issue 双向同步** 与 **MR/Commit 代码关联**；未纳管的新发现仓库在项目管理与设置页提示按需确认纳管。仓库绑定仅决定新同步问题的默认项目归属，不覆盖人工修改后的 `feedback.project_id`。
- **成员身份映射（`gitlab_user_mappings`）**：同团队内按「手动绑定 → 已有映射 → 唯一邮箱 → 唯一姓名」解析 GitLab 用户与 ORF 成员，支持反向定位以回写负责人。未匹配的作者/关闭人由共享 GitLab Bot 代理身份满足外键并展示原始作者名；多负责人取首位匹配成员作为 ORF 主负责人，改派回写时保留其余协作者。
- **Issue 双向同步（双向更新、单向创建）**：
  - GitLab 新建或批量导入（默认导入当前 `opened` 历史问题）生成 ORF 原生问题，绑定 `feedback_gitlab_issues`（1:1 唯一），`selfCloseEligible = false`。有匹配负责人直接进入 `open`（`teamAdopted = true`），立即出现在「我负责的」；无负责人或未匹配进入 `triage`。
  - ORF 侧修改标题、正文、负责人、关闭/重开在同事务记录 `dirty_fields` 与 `local_revision`，由后台同步器执行三方比对（Base / Local / Remote）异步写回 GitLab；同字段并发冲突进入 `conflict` 状态并支持一键选择保留 ORF 版本或采用 GitLab 版本。ORF 手建本地问题不反向创建 GitLab Issue。
  - 状态仅交换 `opened` / `closed`：GitLab 关闭直接将未关闭 ORF 问题转为 `closed + resolved`；GitLab 重开恢复 `open`（未采纳且无负责人回 `triage`）；GitLab `opened` 编辑不回退 ORF 的 `in_progress` / `pending_verification`；ORF 侧关闭回声不覆盖 ORF 原有 `resolution`（如 `duplicate`）。
- **双评论区隔离（`feedback_gitlab_notes`）**：详情页独立展示「GitLab 同步评论」（走统一 Token 回写并附作者署名及隐藏请求标记防重复，转义首行 `/` 快捷指令）与「ORF 内部跟进」（复用评论模块，永不回写 GitLab）。
- **代码关联（`feedback_external_links`）**：已纳管仓库的 MR 标题/描述、分支和提交按问题编号词边界解析并挂接至对应 ORF 问题，不触发阶段变化；历史 `gitlab_issue_sync_rules` 与 `minimal/full` 脱敏链路已退出运行时（数据库旧表与列在 Expand 阶段物理保留以保证回滚兼容）。

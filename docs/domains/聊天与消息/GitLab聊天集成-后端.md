# GitLab 聊天集成-后端

> 状态：生效 | 权威范围：GitLab 共享集成底座、Webhook 收敛、频道订阅、项目仓库纳管、成员身份映射、Issue 双向同步与评论渠道契约 | 代码入口：`server/integrations/gitlab/`、`server/integrations/gitlab-orf-chat/`、`server/routes/gitLabOrfChatRoutes.ts`、`server/routes/gitlabSyncRoutes.ts`、`server/integrations/git-push-chat-message.ts` | 最后核验：2026-12-28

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

频道订阅把 push、tag、merge request、issue、pipeline 投递成聊天消息。投递本身不写个人通知表。问题同步产生的活动和通知由反馈模块独立处理。

订阅读取要求用户能看到目标频道。订阅创建、启用、停用、删除和事件类型更新要求用户具备频道管理能力：全局频道管理权限、全局成员管理权限，或当前频道成员角色为 `owner` / `admin`。

直接消息和系统频道不参与 GitLab 订阅。GitHub 专属频道也不参与 GitLab 订阅；后端在创建、启用和投递匹配阶段都必须拒绝或忽略跨 provider 绑定。

## 数据模型

| 表 | 职责 |
| --- | --- |
| `gitlab_orf_channel_subscriptions` | 频道订阅事实源；一条记录表示某个频道订阅整个 group 或单个 project 的一组事件类型。 |
| `gitlab_webhook_deliveries` | 保存 Webhook 请求体和允许保留的事件头。优先按 `webhook-id` 去重，其次按 `X-Gitlab-Event-UUID`，两者都缺失时独立入队。 |
| `gitlab_orf_event_deliveries` | 记录 GitLab 事件在某个频道内的 `reserved`、`delivered`、`failed` 状态。唯一去重边界是 `(team_id, chat_channel_id, external_event_key)`。 |
| `chat_channels` | ORF 原生聊天频道事实源；`integration_provider` 表示专属集成频道归属。 |
| `chat_messages` | ORF 原生聊天消息事实源。 |

频道投递的事件 key 优先使用 GitLab `X-Gitlab-Event-UUID`。没有该 header 时，由 project id、事件类型、ref、对象属性和 SHA 生成稳定摘要。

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
    W["GitLab Webhook 验签及机密性检查"] --> Q["gitlab_webhook_deliveries"]
    Q -->|"启用聊天投递"| M["订阅匹配"]
    Q -->|"校验来源与仓库纳管关系"| F["反馈模块"]
    F --> L["代码关联与 MR 阶段流转"]
    F --> I["Issue 与评论同步"]
    S --> M
    C --> M
    M -->|"合法目标"| D["gitlab_orf_event_deliveries（投递幂等）"]
    M -->|"目标 provider 冲突"| X["忽略旧错误绑定"]
    D --> CH["chat_messages（普通聊天消息结果）"]
```

## 项目仓库纳管与问题双向同步

`gitlab-orf-chat` 负责入口验签、频道订阅和消息投递。机密事件返回 `202` 并跳过入队。普通事件持久化后返回 `202`，重复请求不新增任务。`gitlab` 负责队列、共享 API、Hook 配置、成员映射和问题同步。消费者并行处理聊天与问题，租约到期后可以重新领取，最多尝试 10 次。只有当前领取者能回写结果。

### 仓库纳管与解绑

`project_gitlab_repositories` 记录绑定。一个项目可纳管多个仓库，同团队、同实例的一个仓库最多绑定一个项目。绑定决定新同步问题的默认项目，后续同步保留人工调整的归属。接口与计数见[仓库管理](../项目管理/项目里程碑-规范.md#仓库管理)和[仓库同步健康](../项目管理/项目里程碑-规范.md#仓库同步健康)。

- 单个绑定和批量纳管接口均默认 `importOpenIssues=false`。只有显式传 `true` 才在纳管时批量导入历史 `opened` Issue。此选项不影响后续事件同步。
- 项目页与系统设置页共用解绑预览和确认流程。GET 返回绑定创建时间 `bindingCreatedAt`、可清理数 `cleanableIssueCount` 和跳过数 `skippedIssueCount`。确认时弹窗通过 DELETE 的可选参数 `expectedBindingCreatedAt` 原样回传该创建时间。与当前绑定不符时返回 409，弹窗清除预览并提示刷新。默认只解绑，传 `cleanupUneditedIssues=true` 才清理。两项参数均可放在查询串或请求体，同一参数两处取值冲突返回 400。
- 解绑与清理分两个短事务。先校验并提交解绑，再按需清理。清理与同团队、同实例、同仓库的绑定操作互斥。若复查发现已重绑，则跳过清理。否则反馈模块锁定截至解绑提交时的候选镜像，复核保护条件后只删除 ORF 记录。清理失败不回滚解绑。
- DELETE 返回仓库列表 `repositories`、实际清理数 `cleanedIssueCount` 和跳过数 `skippedIssueCount`。未启用清理或已重绑时两项计数均为 0。已清理的 Issue 在同仓库重绑后重新导入时，按新绑定的创建时间生成新的 ORF 问题 ID。

预览和清理只考虑 `item_kind=feedback` 且 `local_revision=0` 的纯镜像。以下任一情况均保留问题。

- 有本地编辑、开始日期、截止日、子问题或由 ORF 发起的同步评论。无 `source` 的元数据、阶段变更或关系增删活动均受保护，元数据活动不要求有 `changedFields`。
- 位于关联、重复或阻塞关系（`feedback_relations`）任一端，或有人工解除的外部关联（`dismissed_at` 非空）。
- 宿主查到内部评论、积分记录或工作日志引用。

### 问题同步与评论

- [成员身份映射](../系统与个人设置/设置页面-后端.md#gitlab-集成)由 `gitlab_user_mappings` 记录。按手动选择、已有有效映射、唯一邮箱、唯一姓名的顺序匹配，反向查询用于回写负责人。未匹配的作者/关闭人由共享 GitLab Bot 代理身份满足外键并展示原始作者名；多负责人取首位匹配成员作为 ORF 主负责人，改派回写时保留其余协作者。
- **Issue 双向同步（双向更新、单向创建）**：
  - **机密问题严格隔离**：GitLab 机密 Issue（`confidential_issue` 或 `confidential = true`）及机密评论（`confidential_note` 或所属问题机密）在 Webhook 解析与拉取边界直接拒绝，严禁进入 ORF 团队可见问题流。
  - GitLab 新建或导入的 Issue 与 ORF 问题一一对应。首次同步开放 Issue 时，有匹配负责人则进入 `open`，否则进入 `triage`。首次同步已关闭 Issue 时记为 `closed`、`resolved`。
  - ORF 侧修改标题、正文、负责人、关闭/重开在同事务记录 `dirty_fields` 与 `local_revision`，由后台同步器执行三方比对（Base / Local / Remote）异步写回 GitLab；同字段并发冲突进入 `conflict` 状态并支持一键选择保留 ORF 版本或采用 GitLab 版本。ORF 手建本地问题不反向创建 GitLab Issue。
  - 状态仅交换 `opened` / `closed`：GitLab 关闭直接将未关闭 ORF 问题转为 `closed + resolved`；GitLab 重开恢复 `open`（未采纳且无负责人回 `triage`）；GitLab `opened` 编辑不回退 ORF 的 `in_progress` / `pending_verification`；ORF 侧关闭回声不覆盖 ORF 原有 `resolution`（如 `duplicate`）。
  - **私有附件代理**：`GET /api/issues/:feedbackId/gitlab-uploads?path=/uploads/...` 校验活跃团队成员与当前团队的 GitLab Issue 关联后，使用服务端 Token 代取 GitLab 私有附件，只跟随同源跳转。可预览媒体与 PDF 流式展示，其余作为文件下载。出站附件按团队、实例、仓库和附件 ID 缓存。正文同步和回流比对共用已上传的 Markdown。
- 详情时间线合并活动、内部评论与 GitLab 评论。草稿按团队、用户、问题和渠道隔离，内部评论永不回写 GitLab。公开回复存入 `feedback_gitlab_notes`，使用统一 Token、作者署名和隐藏请求标记投递，并转义首行 `/` 快捷指令。新入站评论记录问题活动并通知相关成员，历史导入不补发通知。

### 代码关联与流水线顺序

已纳管仓库的 MR 标题、描述、分支和提交按词边界匹配 `ORF-123` 及同仓库已同步 Issue 的 `#iid` 或 `<iid>-slug` 分支。MR 后续编辑即使省略编号也保留已有目标。每条 `feedback_external_links` 由团队、问题、提供方、实例、仓库、对象类型和外部编号唯一确定。MR 用 IID，提交用完整 SHA。

- **人工解除**通过[反馈中心写入接口](../反馈中心/反馈中心-规范.md#72-写入跟进与导入)在同一事务标记 `dismissed_at`、更新 `updated_at` 并写一条 `feedback.metadata.changed` 活动（`externalLink / unlinked`）。活动失败时整笔回滚。后续 MR、Push 和 Pipeline 事件跳过该关联，也不会借它更新其他目标或触发阶段变化。同一 MR 的其他问题、同一问题的其他 MR 或新提交各自独立。
- **流水线状态**与 MR 标题、审批、可合并状态独立计时。Pipeline Hook 只匹配同团队、实例、仓库和源分支下仍打开的有效 MR。时间依次取 `finished_at`、`updated_at`、`created_at`，均无效时跳过。MR 携带 CI 状态时优先取对应 `head_pipeline` 的时间，缺省用 MR 的 `updated_at`。不带状态时保留原有 CI 信息。
- **写入条件**为 `pipeline_updated_at` 为空，或传入时间不早于已存时间。状态和时间一起写入。同状态的新事件推进时间，时间和状态均相同的重放不重复写。旧 CI 不阻止更新有效的 MR 属性。
- **自动流转**只由有效 MR 触发。打开时把 `triage` 或 `open` 推进至 `in_progress`。合并到默认分支时，已关闭问题保持原状。对其余问题，逐项匹配 `Closes`、`Fixes`、`Resolves`、`Implements` 等关闭关键词。未命中则进入 `pending_verification`。命中时，若同一问题仍有其他带关闭关键词的有效 MR 处于打开状态，阶段不变。否则以 `resolved` 关闭并为已同步问题安排状态回写。提交、仅更新 CI 和未合并直接关闭 MR 均不改变问题阶段。

`0113` 仅新增 `pipeline_updated_at` 和 `dismissed_at` 两个可空时间列，存量行初值为空。回滚到 `v0.1.53` 时保留两列。旧程序不识别解除标记，会重新展示这些关联。

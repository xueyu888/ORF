# ORF 架构总览

> 状态：生效 | 权威范围：ORF 系统分层、核心状态链、唯一事实源不变量与工作区包结构入口 | 最后核验：2026-12-24

ORF（Objective–Results–Feedback）是面向团队目标执行与协作的**函数式纵向切片模块化单体（Modular Monolith）**，以同一套服务端业务事实源支撑 Web（React 19 + Vite 8）、Windows 11 桌面端（Electron）和 Android 移动端（Capacitor）。

## 1. 系统分层

```text
Web / Win11 Electron / Android Capacitor
  └─ 同源 /api 与 /api/events (SSE)  ──▶  public-gateway (Nginx :8443) / Vite Dev (:5173)
       └─ Fastify 5 应用组合根 (server/app.ts)
            ├─ 宿主业务路由与读模型   server/routes/*  ·  server/readModels/*  ·  server/repositories/*
            ├─ 独立工作区业务模块     @orf/feedback-module (modules/feedback/)
            ├─ 跨模块中立协议         @orf/module-protocol (packages/module-protocol/)
            ├─ 消息与实时通知层       server/messageSystem/*  ·  server/notifications/*  ·  server/chat/*  ·  server/push/*
            └─ 基础设施与外部依赖
                 ├─ PostgreSQL (Drizzle ORM + SQL migrations + schemaGuard)
                 ├─ Ory Kratos (认证与 7 天会话)
                 ├─ MinIO / S3 (私有对象存储，后端鉴权代理 + Range 分段)
                 ├─ 本地私有设置目录 (ORF_SETTINGS_DATA_DIR，权限 700)
                 ├─ 共享匿名互评私有服务 (ORF_LOCAL_SETTLEMENT_SERVICE_URL，同源代理)
                 └─ 可选外部集成 (GitHub / GitLab / TestD Webhook / Firebase FCM)
```

详细分层与模块边界见 [模块化与事实源架构.md](./docs/architecture/模块化与事实源架构.md)，同源接口与认证语义见 [接口与认证约定.md](./docs/architecture/接口与认证约定.md)。

## 2. 三条核心业务状态链

### 2.1 悬赏与挑战生命周期链（Objective-Centric）

```text
candidate -> open / applying / recruiting -> reestimating -> frozen
  -> submitted [-> revisionRequired -> submitted]* -> accepted -> settled / closed
```

- **唯一生命周期事实源**：`Objective.flowStatus`（代码策略唯一定义在 `src/domain/orfLifecycle/`）；`Objective.stage` 仅由数据库触发器派生兼容投影。
- **唯一参与者身份**：`Objective.challengerUserIds`、`assignedChallengerUserIds`、`challengeApplications[].applicantUserId` 均绑定不可变 `users.id` UUID；姓名与头像仅作展示投影。
- **职责解耦**：`Result` 定义验收口径（`Result.executionCompleted` 在 `reestimating/frozen/submitted/revisionRequired` 可写），`Task` 挂在 `Objective` 下协作拆解且不推导 `Objective.progress`；目标基础分由 `Objective.objectiveBasePoints` 唯一保存，结算写入 `objective_settlement_events`（含显式 `achievementPeriod`）与追加式公开 `point_ledger`。
- 详见 [悬赏目标流程-规则.md](./docs/domains/悬赏与挑战/悬赏目标流程-规则.md) 与 [积分结算规则.md](./docs/domains/积分与统计/积分结算规则.md)。

### 2.2 反馈闭环状态链（`@orf/feedback-module`）

```text
open -> in_progress -> pending_verification (+ resolution)
  ├─ 发起人确认 / 管理员受审计接管 -> closed (+ resolution)
  └─ 发起人退回 / 管理员受审计接管 -> in_progress
```

- **唯一生命周期事实源**：正交字段 `(stage, resolution)` + 乐观并发 `version` + 全局单调活动序列 `feedback_activity_events`。
- **所有权隔离**：原始报告（`feedback.description`）与报告附件（`feedback_report_attachments`）归属反馈模块；后续讨论归属评论模块，通过中立 `CommentTargetAdapter` 与不透明 `OrfUnitOfWorkToken` 同事务联动。
- **可靠通知交接**：业务事务同步写入 `feedback_event_dispatches` outbox，由 worker 经幂等键交接至收件人个人系统通知会话，绝不广播至普通项目群聊。
- 详见 [反馈中心-规范.md](./docs/domains/反馈中心/反馈中心-规范.md) 与 [ADR-0002-反馈中心模块化重建.md](./docs/decisions/ADR-0002-反馈中心模块化重建.md)。

### 2.3 消息、通知与注意力派生链

```text
业务事务提交 -> (反馈 outbox) -> notification_events / receipts / deliveries
  -> chat_messages (source='system') + chat_sync_events + chat_push_deliveries
  -> SSE 轻量唤醒 / Android FCM Push
  -> 前端 buildAttentionState (none / badge / toast / flash / urgent)
  -> AppShell 待我处理 & Win11 托盘/任务栏/系统 Toast
```

- **“已读”与“已处理”严格分离**：普通聊天已读归 `chat_channel_members` / `chat_thread_follows`，系统通知已读归 `notification_receipts.read_at`，反馈内容未读归 `feedback_user_views.last_seen_sequence`。
- **纯派生展示层**：注意力系统与自适应材质系统均为纯前端/桌面壳派生层，绝不写库或反向修改业务状态。
- 详见 [消息系统-架构与事件.md](./docs/domains/聊天与消息/消息系统-架构与事件.md) 与 [注意力系统方案.md](./docs/architecture/注意力系统方案.md)。

## 3. 核心唯一事实源（SSOT）不变量

1. **单作用域 fail-closed**：ORF 无多团队业务切换；`team_id` 仅作底层存储隔离，缺失成员绑定必须明确拒绝（403/404），禁止回退默认团队或演示数据。
2. **匿名互评物理隔离**：原始匿名评分、草稿、弃权说明与提交历史仅保存于共享私有结算服务；ORF 主库只保存指挥官确认后的公开比例与追加式 `point_ledger`。
3. **显式 RBAC 纯读**：`role_permissions` 在团队创建时初始化，所有 GET 与鉴权链路严格只读（缺行返回 `503`）；前端显隐配置（`src/config/frontendVisibility.config.json`）仅为体验层，非安全边界。
4. **轻量正交边界**：`Project` 仅为可选聚合分组与频道上下文，不承载权限/成员/结算（见 [ADR-0001-项目归属可选分组.md](./docs/decisions/ADR-0001-项目归属可选分组.md)）；`Settings` 严格分离个人（`/settings`）与系统（`/system/settings`），运行时配置限于 `ORF_SETTINGS_DATA_DIR`。
5. **移动端一等适配**：移动端、桌面端与 Web 共用同一业务事实源、接口契约与权限模型，移动端状态只能是展示/导航/临时 UI 状态。

## 4. 存储与状态归属边界

| 存储介质 | 唯一负责的数据 | 明确禁止 |
| --- | --- | --- |
| PostgreSQL（`server/db/` + `modules/feedback/.../schema.ts`） | 目标、指标、任务、战利品、结算与账本、反馈、聊天、通知、云盘索引、工作日志、用户与角色权限 | 保存匿名互评原始明细、二进制文件本体或前端临时 UI 状态 |
| S3 / MinIO 私有桶（[对象存储.md](./docs/architecture/对象存储.md)） | 聊天附件、评论附件、反馈报告附件、云盘原件与派生预览、用户头像 | 开放 public bucket 或将 `object_key` 暴露给浏览器 |
| `ORF_SETTINGS_DATA_DIR`（默认 `.orf/settings`） | 个人偏好、系统设置、个人/系统/社区背景文件 | 放入 `public/`、`dist/`、`.artifacts/` 或 Android 静态资源 |
| 共享匿名互评服务（`ORF_LOCAL_SETTLEMENT_SERVICE_URL`） | 匿名互评草稿、追加式提交历史、原始分配与汇总 | 由浏览器直接访问或绕过 ORF 同源代理鉴权 |
| 浏览器 `localStorage` / `sessionStorage` / 内存缓存 | 界面外观缓存、本机导航栈、工作日志未提交草稿、会话级读模型投影 | 持久化已提交业务事实、密码或跨用户复用缓存 |

## 5. 共享领域模型与核心代码入口

| 共享能力 | 唯一代码事实源 | 消费边界 |
| --- | --- | --- |
| 悬赏目标 11 态生命周期与能力矩阵 | `src/domain/orfLifecycle/` | 前后端路由、仓储、页面能力与排序唯一消费该模型，禁止另写状态枚举 |
| 目标参与者身份与结算分配目标 | `src/domain/orfObjectiveParticipants/` | 权限、评论、工作日志、战利品与匿名互评代理统一按 `users.id` UUID 解析 |
| 成果归属区间与排行榜完成率 | `src/domain/achievementPeriod.ts` · `src/domain/reportsLeaderboard/` | 结算入账、区间更正审计与 `/reports` 排行榜复用同一套包含/跨界判定 |
| ORF Markdown 富文本与业务 token | `src/features/rich-text/` | 评论、反馈原始报告与聊天共用 token 编解码、Draft 编辑模型与 viewer |
| 前端显隐与角色权限配置 | `src/config/frontendVisibility.config.json` · `src/config/permissions.ts` | 显隐仅控入口体验，真实权限由 `role_permissions` 与服务端路由强校验 |
| 会话级读模型缓存与工作台导航栈 | `src/state/readModelCache.ts` · `src/features/workbench-navigation/` | 均为可丢弃本机投影/导航状态，身份切换清空缓存且不反向定义业务事实 |

## 6. 工作区包与自动化门禁

| 路径 / 命令 | 职责与边界 |
| --- | --- |
| `modules/feedback/` | 自我完备纵向工作区包 `@orf/feedback-module`，仅公开 `contracts` / `server` / `web` / `testing` 四个子路径（见 [modules/feedback/README.md](./modules/feedback/README.md)） |
| `packages/module-protocol/` | 无业务语义的基础协议包 `@orf/module-protocol`，定义宿主与纵向模块间的中立注册与事务令牌接口 |
| `src/` · `server/` | Web 前端、共享领域纯模型（`src/domain/`）、功能切片（`src/features/`）与 Fastify 服务端（见 [src/README.md](./src/README.md)） |
| `clients/desktop/` · `android/` | Windows 11 Electron 桌面壳与 Android Capacitor 移动壳 |
| `deploy/` | 不可变编译 release 运行时（`current-host`）与本机数据库迁移工具（`local-wsl-postgres`） |
| `docs/` | 六大支柱文档体系（`architecture` / `domains` / `design` / `decisions` / `operations` / `archive`） |
| `npm run check:docs` | 校验断链、未转义伪链接、孤儿文档、`.artifacts/` 链接、活跃文档误引用归档与无空格命名 |
| `npm run check:feedback-boundaries` | 校验 `@orf/feedback-module` 公开出口、宿主适配器边界、Drizzle 组合与零遗留深层导入 |

## 7. 文档导航入口

- **产品方法论**：[ORF.md](./ORF.md) · [产品设计原则.md](./docs/design/产品设计原则.md)
- **协作与治理规则**：[AGENTS.md](./AGENTS.md) · [代码规范.md](./docs/architecture/代码规范.md)
- **完整文档索引与所有权矩阵**：[docs/README.md](./docs/README.md)
- **开发、测试与生产发布**：[开发环境说明.md](./docs/operations/开发环境说明.md) · [测试策略与入口.md](./docs/operations/测试策略与入口.md) · [生产发布执行手册.md](./docs/operations/生产发布执行手册.md)

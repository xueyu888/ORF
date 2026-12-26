# ORF 架构总览

> 状态：生效 | 权威范围：ORF 系统分层、核心状态链、唯一事实源不变量与工作区包结构入口 | 最后核验：2026-12-26

ORF（Objective–Results–Feedback）是以问题（Issue）为协作单元的**函数式纵向切片模块化单体（Modular Monolith）**，以同一套服务端业务事实源支撑 Web（React 19 + Vite 8）、Windows 11 桌面端（Electron）和 Android 移动端（Capacitor）。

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
                 └─ 可选外部集成 (GitHub / GitLab / TestD Webhook / Firebase FCM)
```

详细分层与模块边界见 [模块化与事实源架构.md](./docs/architecture/模块化与事实源架构.md)，同源接口与认证语义见 [接口与认证约定.md](./docs/architecture/接口与认证约定.md)。

## 2. 问题处理与通知

### 2.1 从提报到验收

```text
聊天中确认创建 / 直接新建 / 导入
         ↓
@orf/feedback-module  →  问题与活动  →  我的工作、待分诊、问题列表、项目统计
         ↓
    同事务写入通知 outbox  →  个人系统通知  →  收件箱
```

- 问题模块负责分诊、指派、处理、提验、退回和关闭，按 `version` 拒绝过期修改。自办直关资格、独立验收和重开路径见[问题规范](./docs/domains/反馈中心/反馈中心-规范.md)。
- 原始报告和报告附件归问题模块，后续讨论归评论模块。两者通过 `CommentTargetAdapter` 和事务令牌组合，跟进时一并提交或回滚。
- 问题可以关联项目、聊天来源和工作日志。读取原消息、日志和文件时分别由所属模块核验权限。

### 2.2 消息、通知与注意力派生链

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
2. [旧目标与结算归档](./docs/domains/旧目标与结算归档.md)只提供历史核对和离线导出，接续工作由问题模块处理。
3. **显式 RBAC 纯读**：`role_permissions` 在团队创建时初始化，所有 GET 与鉴权链路严格只读（缺行返回 `503`）；前端显隐配置（`src/config/frontendVisibility.config.json`）仅为体验层，非安全边界。
4. [项目归属](./docs/decisions/ADR-0001-项目归属可选分组.md)提供可选分组与频道上下文，不另设成员权限。个人设置（`/settings`）和系统设置（`/system/settings`）分开管理。
5. **移动端一等适配**：移动端、桌面端与 Web 共用同一业务事实源、接口契约与权限模型，移动端状态只能是展示/导航/临时 UI 状态。

## 4. 存储与状态归属边界

| 存储介质 | 唯一负责的数据 | 明确禁止 |
| --- | --- | --- |
| PostgreSQL（`server/db/` + `modules/feedback/.../schema.ts`） | 问题、项目、评论、聊天、通知、云盘索引、工作日志、用户与角色权限，以及封存的历史数据 | 保存匿名互评原始明细、二进制文件本体或前端临时 UI 状态 |
| S3 / MinIO 私有桶（[对象存储.md](./docs/architecture/对象存储.md)） | 聊天附件、评论附件、反馈报告附件、云盘原件与派生预览、用户头像 | 开放 public bucket 或将 `object_key` 暴露给浏览器 |
| `ORF_SETTINGS_DATA_DIR`（默认 `.orf/settings`） | 个人偏好、系统设置、个人/系统/社区背景文件 | 放入 `public/`、`dist/`、`.artifacts/` 或 Android 静态资源 |
| 浏览器 `localStorage` / `sessionStorage` / 内存缓存 | 界面外观缓存、本机导航栈、工作日志未提交草稿、会话级读模型投影 | 持久化已提交业务事实、密码或跨用户复用缓存 |

## 5. 共享领域模型与核心代码入口

| 共享能力 | 唯一代码事实源 | 消费边界 |
| --- | --- | --- |
| 问题状态和用户可用操作 | `modules/feedback/` | 宿主通过公开协议装配引用、评论与通知 |
| 独立项目目录及进展 | `server/modules/projects/` | 项目统计由问题模块提供，项目状态由项目模块维护 |
| 日志数据与可见范围 | `server/repositories/workLogRepository.ts` · `server/workLogs/workLogAccess.ts` | 团队动态、报表、附件及问题关联查询复用日志访问规则 |
| ORF Markdown 富文本与业务 token | `packages/rich-text/` · `src/features/rich-text/` | 评论、反馈原始报告与聊天共用 token 编解码、Draft 编辑模型与 viewer |
| 前端显隐与角色权限配置 | `src/config/frontendVisibility.config.json` · `packages/contracts/src/config/permissions.ts` | 显隐仅控入口体验，真实权限由 `role_permissions` 与服务端路由强校验 |
| 会话级读模型缓存与工作台导航栈 | `src/state/readModelCache.ts` · `src/features/workbench-navigation/` | 均为可丢弃本机投影/导航状态，身份切换清空缓存且不反向定义业务事实 |

## 6. 工作区包与自动化门禁

| 路径 / 命令 | 职责与边界 |
| --- | --- |
| `modules/feedback/` | 自我完备纵向工作区包 `@orf/feedback-module`，仅公开 `contracts` / `server` / `web` / `testing` 四个子路径（见 [modules/feedback/README.md](./modules/feedback/README.md)） |
| `packages/module-protocol/` | 无业务语义的基础协议包 `@orf/module-protocol`，定义宿主与纵向模块间的中立注册与事务令牌接口 |
| `packages/contracts/` | 前后端共享类型、权限和领域规则，按公开子路径使用 |
| `src/` · `server/` | Web 前端、功能切片（`src/features/`）与 Fastify 服务端（见 [src/README.md](./src/README.md)） |
| `clients/desktop/` · `android/` | Windows 11 Electron 桌面壳与 Android Capacitor 移动壳 |
| `deploy/` | 不可变编译 release 运行时（`current-host`）与本机数据库迁移工具（`local-wsl-postgres`） |
| `docs/` | 六大支柱文档体系（`architecture` / `domains` / `design` / `decisions` / `operations` / `archive`） |
| `npm run check:docs` | 校验断链、未转义伪链接、孤儿文档、`.artifacts/` 链接、活动文档误引用归档、归档状态与无空格命名 |
| `npm run check:boundaries` | 校验工作区导出、路径别名、包依赖方向与宿主依赖 |
| `npm run check:feedback-boundaries` | 校验 `@orf/feedback-module` 公开出口、宿主适配器边界、Drizzle 组合与零遗留深层导入 |

## 7. 文档导航入口

- **产品方法论**：[ORF.md](./ORF.md) · [产品设计原则.md](./docs/design/产品设计原则.md)
- **协作与治理规则**：[AGENTS.md](./AGENTS.md) · [代码规范.md](./docs/architecture/代码规范.md)
- **完整文档索引与所有权矩阵**：[docs/README.md](./docs/README.md)
- **开发、测试与生产发布**：[开发环境说明.md](./docs/operations/开发环境说明.md) · [测试策略与入口.md](./docs/operations/测试策略与入口.md) · [生产发布执行手册.md](./docs/operations/生产发布执行手册.md)
